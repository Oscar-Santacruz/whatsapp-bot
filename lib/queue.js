import { db, now, getOrgSettings } from './db.js'
import { saveMessage, updateStoredText } from './store.js'
import { resolveQuoted } from './quoted.js'
import { contentToForward, getActionMessage } from './message-actions.js'
import { recordSent, recordFailed } from './batch.js'

const enqueueStmt = db.prepare(`
    INSERT INTO outgoing_queue
        (org_id, batch_id, phone, kind, message,
         document_base64, document_filename, document_mimetype,
         metadata_json, quoted_message_id, quoted_job_id, created_at)
    VALUES
        (@orgId, @batchId, @phone, @kind, @message,
         @documentBase64, @documentFilename, @documentMimetype,
         @metadataJson, @quotedMessageId, @quotedJobId, @createdAt)
`)

// Statement propio para estados: incluye status_options (jidList + estilo de texto)
// y no cita ningún mensaje. Mantiene intacto el enqueueStmt compartido.
const enqueueStatusStmt = db.prepare(`
    INSERT INTO outgoing_queue
        (org_id, batch_id, phone, kind, message,
         document_base64, document_filename, document_mimetype,
         status_options, metadata_json, created_at)
    VALUES
        (@orgId, @batchId, @phone, @kind, @message,
         @documentBase64, @documentFilename, @documentMimetype,
         @statusOptions, @metadataJson, @createdAt)
`)

const nextPendingStmt = db.prepare(`
    SELECT * FROM outgoing_queue
    WHERE org_id = ? AND status = 'pending'
    ORDER BY id ASC LIMIT 1
`)

// Existencia sin traer la fila: `SELECT *` mete el document_base64 entero (decenas de MB) en el heap.
const hasPendingStmt = db.prepare(`SELECT 1 FROM outgoing_queue WHERE org_id = ? AND status = 'pending' LIMIT 1`)

const markSendingStmt = db.prepare(`UPDATE outgoing_queue SET status = 'sending', attempts = attempts + 1 WHERE id = ?`)
const markPendingStmt = db.prepare(`UPDATE outgoing_queue SET status = 'pending' WHERE id = ?`)
const markSentStmt    =db.prepare(`UPDATE outgoing_queue SET status = 'sent',    sent_at = ?, sent_message_id = ? WHERE id = ?`)
const markFailedStmt  = db.prepare(`UPDATE outgoing_queue SET status = 'failed',  error = ?         WHERE id = ?`)

// El id de WhatsApp con el que salió un envío de la misma sesión (null si falló o todavía no salió).
const sentMessageIdStmt = db.prepare(`SELECT sent_message_id FROM outgoing_queue WHERE id = ? AND org_id = ?`)

const jobStatusStmt = db.prepare(`SELECT status, error, sent_message_id FROM outgoing_queue WHERE id = ? AND org_id = ?`)

/**
 * Estado de un envío encolado, para que quien lo encoló sepa si salió de verdad.
 * El 202 de /send solo dice "quedó en la cola": un número sin WhatsApp falla
 * después, y sin esto el caller lo daba por enviado.
 * `status`: pending | sending | sent | failed. null si el job no es de esa org.
 */
export function getJobStatus(orgId, jobId) {
    const row = jobStatusStmt.get(jobId, orgId)
    if (!row) return null
    return { status: row.status, error: row.error ?? null, messageId: row.sent_message_id ?? null }
}

// On startup: reset any jobs stuck in 'sending' (process crashed mid-flight).
// Status jobs are NOT re-queued: a duplicated story is visible spam, so we fail
// them instead of risking a re-publish (we can't know if it went out or not).
db.prepare(`UPDATE outgoing_queue SET status = 'failed', error = 'interrupted: status not retried to avoid duplicate' WHERE status = 'sending' AND kind = 'status'`).run()
db.prepare(`UPDATE outgoing_queue SET status = 'pending' WHERE status = 'sending'`).run()
console.log(`[boot] cola recuperada en ${process.uptime().toFixed(1)}s`)

const workers = new Map()

// Sesiones soltadas (POST /api/session/release): su cola no sale de este bot. El worker termina sin tocar
// filas y los `pending` pasan a `released`, que nadie lee; quedan para GET /api/session/export.
// Sin esto, el worker los quemaba: sin socket, 4 reintentos y `failed` (con el callback de batch a flota).
const pausedOrgs = new Set()
const pendingIdsStmt = db.prepare(`SELECT id FROM outgoing_queue WHERE org_id = ? AND status = 'pending'`)
const releaseByIdStmt = db.prepare(`UPDATE outgoing_queue SET status = 'released' WHERE id = ? AND status = 'pending'`)
const unreleaseByIdStmt = db.prepare(`UPDATE outgoing_queue SET status = 'pending' WHERE id = ? AND org_id = ? AND status = 'released'`)
/** Cuánto espera un release a que termine el envío en curso antes de cancelarse. */
const RELEASE_QUEUE_TIMEOUT_MS = parseDelayMs(process.env.RELEASE_QUEUE_TIMEOUT_MS, 60_000)

let socketProvider = null

// ── Anti-ban delay config (ms) ────────────────────────────────────────────────
// Delay aleatorio entre mensajes consecutivos de una misma org/sesión.
// Bajar estos valores aumenta el riesgo de ban por parte de WhatsApp.
const DEFAULT_SEND_DELAY_MIN_MS = 5000
const DEFAULT_SEND_DELAY_MAX_MS = 10000

function parseDelayMs(raw, fallback) {
    if (raw === undefined || raw === null || raw === '') return fallback
    if (!/^-?\d+$/.test(String(raw).trim())) return fallback
    const n = Number(raw)
    if (!Number.isFinite(n) || n < 0) return fallback
    return n
}

let SEND_DELAY_MIN_MS = parseDelayMs(process.env.SEND_DELAY_MIN_MS, DEFAULT_SEND_DELAY_MIN_MS)
let SEND_DELAY_MAX_MS = parseDelayMs(process.env.SEND_DELAY_MAX_MS, DEFAULT_SEND_DELAY_MAX_MS)

if (SEND_DELAY_MIN_MS > SEND_DELAY_MAX_MS) {
    console.warn(
        `[queue] SEND_DELAY_MIN_MS (${SEND_DELAY_MIN_MS}) > SEND_DELAY_MAX_MS (${SEND_DELAY_MAX_MS}); ` +
        `falling back to defaults ${DEFAULT_SEND_DELAY_MIN_MS}-${DEFAULT_SEND_DELAY_MAX_MS}ms`
    )
    SEND_DELAY_MIN_MS = DEFAULT_SEND_DELAY_MIN_MS
    SEND_DELAY_MAX_MS = DEFAULT_SEND_DELAY_MAX_MS
}

console.log(`[queue] send delay range: ${SEND_DELAY_MIN_MS}-${SEND_DELAY_MAX_MS}ms`)

// ── Public API ────────────────────────────────────────────────────────────────

export function setSocketProvider(fn) {
    socketProvider = fn
}

export function enqueueText({ orgId, phone, message, batchId = null, metadata = null, quotedMessageId = null, quotedJobId = null }) {
    const result = enqueueStmt.run({
        orgId, batchId, phone, kind: 'text', message,
        documentBase64: null, documentFilename: null, documentMimetype: null,
        metadataJson: metadata ? JSON.stringify(metadata) : null,
        quotedMessageId,
        quotedJobId,
        createdAt: now(),
    })
    ensureWorker(orgId)
    return result.lastInsertRowid
}

/**
 * Borrar para todos un mensaje propio ya enviado. Pasa por la cola de la sesión, con la misma pausa entre
 * operaciones que un envío. `jid` es el chat tal cual (grupo `@g.us` o privado), `messageId` el id de
 * WhatsApp del mensaje. WhatsApp solo deja borrar para todos dentro de su ventana (unos 2 días): fuera de
 * ella el borrado sale igual pero no tiene efecto en los otros celulares.
 */
export function enqueueDelete({ orgId, jid, messageId, metadata = null }) {
    const result = enqueueStmt.run({
        orgId, batchId: null, phone: jid, kind: 'delete', message: messageId,
        documentBase64: null, documentFilename: null, documentMimetype: null,
        metadataJson: metadata ? JSON.stringify(metadata) : null,
        quotedMessageId: null,
        quotedJobId: null,
        createdAt: now(),
    })
    ensureWorker(orgId)
    return result.lastInsertRowid
}

/**
 * Reaccionar, editar o reenviar un mensaje que ya existe (POST /message-action). `key` es la del store, tal
 * como la entregó Baileys: con otro jid WhatsApp no encuentra el mensaje. Viaja como JSON en `message`.
 * Reaccionar y editar van al chat del mensaje; reenviar, a `phone`. Borrar usa `enqueueDelete`.
 */
export function enqueueMessageAction({ orgId, kind, phone, key, value = null }) {
    const result = enqueueStmt.run({
        orgId, batchId: null, phone, kind, message: JSON.stringify({ key, value }),
        documentBase64: null, documentFilename: null, documentMimetype: null,
        metadataJson: null,
        quotedMessageId: null,
        quotedJobId: null,
        createdAt: now(),
    })
    ensureWorker(orgId)
    return result.lastInsertRowid
}

const listQueueStmt = db.prepare(`
    SELECT id, phone, kind, substr(message, 1, 300) AS message, status, attempts, error, created_at, batch_id
    FROM outgoing_queue
    WHERE org_id = ? AND status IN ('pending', 'sending')
    ORDER BY id ASC LIMIT ?
`)
const queueSummaryStmt = db.prepare(`
    SELECT org_id, SUM(status = 'pending') AS pending, SUM(status = 'sending') AS sending, MIN(created_at) AS oldest
    FROM outgoing_queue WHERE status IN ('pending', 'sending') GROUP BY org_id ORDER BY org_id
`)
const cancelJobStmt = db.prepare(`
    UPDATE outgoing_queue SET status = 'failed', error = ? WHERE id = ? AND org_id = ? AND status = 'pending'
`)

/** Lo que espera en la cola de una sesión (sin el archivo): para verlo y cancelarlo desde el admin de flota. */
export function listQueue(orgId, limit = 500) {
    return listQueueStmt.all(orgId, limit).map((r) => ({
        jobId: r.id,
        phone: r.phone,
        kind: r.kind,
        message: r.message,
        status: r.status,
        attempts: r.attempts,
        error: r.error,
        createdAt: r.created_at,
        batchId: r.batch_id,
    }))
}

/** Cuántos envíos esperan por sesión. */
export function queueSummary() {
    return queueSummaryStmt.all().map((r) => ({ orgId: r.org_id, pending: r.pending ?? 0, sending: r.sending ?? 0, oldest: r.oldest }))
}

/** Cancela un envío pendiente. false si no existe, es de otra sesión o ya salió. */
export function cancelJob({ orgId, jobId, reason = 'cancelado a mano' }) {
    return cancelJobStmt.run(reason, jobId, orgId).changes > 0
}

const cancelPendingStmt = db.prepare(`
    UPDATE outgoing_queue SET status = 'failed', error = ?
    WHERE org_id = ? AND status = 'pending' AND created_at < ?
`)

/**
 * Vacía la cola de una sesión: lo `pending` encolado antes de `beforeMs` queda `failed` con el motivo y no
 * sale. Para frenar envíos que no tienen que salir (por ejemplo antes de volver a vincular una sesión que
 * tenía reenvíos viejos encolados). Lo que está `sending` en ese momento no se toca.
 */
export function cancelPending({ orgId, beforeMs = now() + 1, reason = 'cancelado a mano' }) {
    return cancelPendingStmt.run(reason, orgId, beforeMs).changes
}

export function enqueueDocument({ orgId, phone, file, fileName, mimetype, caption = null, batchId = null, metadata = null }) {
    const result = enqueueStmt.run({
        orgId, batchId, phone, kind: 'document',
        message: caption,
        documentBase64: file,
        documentFilename: fileName,
        documentMimetype: mimetype || 'application/pdf',
        metadataJson: metadata ? JSON.stringify(metadata) : null,
        quotedMessageId: null,
        quotedJobId: null,
        createdAt: now(),
    })
    ensureWorker(orgId)
    return result.lastInsertRowid
}

/**
 * Compound message: text + document sent as one atomic unit.
 * If text send fails → document is skipped.
 * Both count as a single slot in the batch.
 */
export function enqueueCompound({ orgId, phone, message, file, fileName, mimetype, batchId = null, metadata = null }) {
    const result = enqueueStmt.run({
        orgId, batchId, phone, kind: 'compound',
        message,
        documentBase64: file,
        documentFilename: fileName,
        documentMimetype: mimetype || 'application/pdf',
        metadataJson: metadata ? JSON.stringify(metadata) : null,
        quotedMessageId: null,
        quotedJobId: null,
        createdAt: now(),
    })
    ensureWorker(orgId)
    return result.lastInsertRowid
}

// Comprobación estructural sin decodificar píxeles en el worker. Recorre los
// segmentos JPEG hasta el primer escaneo, incluido el de un JPEG progresivo.
function hasPreviewFrame(bytes) {
    if (bytes.length < 4 || bytes.readUInt16BE(0) !== 0xffd8 ||
        bytes.readUInt16BE(bytes.length - 2) !== 0xffd9) return false
    let hasFrame = false
    for (let i = 2; i + 4 <= bytes.length - 2;) {
        if (bytes[i] !== 0xff) return false
        const marker = bytes[i + 1]
        const size = bytes.readUInt16BE(i + 2)
        const next = i + 2 + size
        if (size < 2 || next >= bytes.length - 2) return false
        if (marker === 0xda) return hasFrame && size >= 8
        if (marker === 0xc0 || marker === 0xc2) {
            if (size < 11) return false
            const h = bytes.readUInt16BE(i + 5)
            const w = bytes.readUInt16BE(i + 7)
            if (!w || !h || w > 1024 || h > 1024) return false
            hasFrame = true
        }
        i = next
    }
    return false
}

// Baileys genera una miniatura de 32 px. Para tarjetas de texto, /send-image puede
// traer un JPEG chico y las medidas del original. Una vista inválida no frena el envío.
function imagePreview(preview) {
    const { width, height, jpegThumbnail } = preview ?? {}
    if (![width, height].every(n => Number.isInteger(n) && n > 0 && n <= 16384)) return null
    const maxBytes = 32 * 1024
    if (typeof jpegThumbnail !== 'string' || jpegThumbnail.length > 4 * Math.ceil(maxBytes / 3)) return null
    const bytes = Buffer.from(jpegThumbnail, 'base64')
    if (bytes.length > maxBytes || bytes.toString('base64') !== jpegThumbnail) return null
    if (!hasPreviewFrame(bytes)) return null
    return { width, height, jpegThumbnail }
}

function previewForSend(job) {
    // Los lotes llevan metadatos opacos de quien los creó.
    if (job.batch_id != null || !job.metadata_json?.includes('"imagePreview"')) return {}
    try {
        const preview = imagePreview(JSON.parse(job.metadata_json)?.imagePreview)
        if (preview) return { ...preview, jpegThumbnail: Buffer.from(preview.jpegThumbnail, 'base64') }
    } catch {
        // Metadatos viejos o dañados: se conserva la imagen original.
    }
    return {}
}

export function enqueueImage({ orgId, phone, file, mimetype, caption = null, batchId = null, metadata = null, quotedMessageId = null, quotedJobId = null, preview = null }) {
    const thumbnail = batchId == null && imagePreview(preview)
    if (thumbnail) metadata = { ...metadata, imagePreview: thumbnail }
    const result = enqueueStmt.run({
        orgId, batchId, phone, kind: 'image',
        message: caption,
        documentBase64: file,
        documentFilename: null,
        documentMimetype: mimetype || 'image/jpeg',
        metadataJson: metadata ? JSON.stringify(metadata) : null,
        quotedMessageId,
        quotedJobId,
        createdAt: now(),
    })
    ensureWorker(orgId)
    return result.lastInsertRowid
}

export function enqueueVideo({ orgId, phone, file, mimetype, caption = null, gifPlayback = false, batchId = null, metadata = null }) {
    const result = enqueueStmt.run({
        orgId, batchId, phone, kind: gifPlayback ? 'gif' : 'video',
        message: caption,
        documentBase64: file,
        documentFilename: null,
        documentMimetype: mimetype || 'video/mp4',
        metadataJson: metadata ? JSON.stringify(metadata) : null,
        quotedMessageId: null,
        quotedJobId: null,
        createdAt: now(),
    })
    ensureWorker(orgId)
    return result.lastInsertRowid
}

export function enqueueAudio({ orgId, phone, file, mimetype, batchId = null, metadata = null }) {
    const result = enqueueStmt.run({
        orgId, batchId, phone, kind: 'audio',
        message: null,
        documentBase64: file,
        documentFilename: null,
        documentMimetype: mimetype || 'audio/ogg; codecs=opus',
        metadataJson: metadata ? JSON.stringify(metadata) : null,
        quotedMessageId: null,
        quotedJobId: null,
        createdAt: now(),
    })
    ensureWorker(orgId)
    return result.lastInsertRowid
}

/**
 * Encola un archivo de `enviar_archivo` del MCP (lib/mcp-envio.js) por el enqueue de su tipo, igual que
 * /send-image, /send-video, /send-audio y /send-document. `file` en base64. El audio no lleva texto.
 */
export function enqueueArchivoMcp({ orgId, phone, tipo, file, mimetype, fileName, caption = null }) {
    if (tipo === 'imagen') return enqueueImage({ orgId, phone, file, mimetype, caption })
    if (tipo === 'video') return enqueueVideo({ orgId, phone, file, mimetype, caption })
    // WhatsApp reproduce el ogg como nota de audio solo si dice el códec (el default de enqueueAudio).
    if (tipo === 'audio') return enqueueAudio({ orgId, phone, file, mimetype: mimetype === 'audio/ogg' ? 'audio/ogg; codecs=opus' : mimetype })
    if (tipo === 'documento') return enqueueDocument({ orgId, phone, file, fileName, mimetype, caption })
    throw new Error(`Tipo de archivo desconocido: ${tipo}`)
}

export function enqueueSticker({ orgId, phone, file, mimetype, batchId = null, metadata = null }) {
    const result = enqueueStmt.run({
        orgId, batchId, phone, kind: 'sticker',
        message: null,
        documentBase64: file,
        documentFilename: null,
        documentMimetype: mimetype || 'image/webp',
        metadataJson: metadata ? JSON.stringify(metadata) : null,
        quotedMessageId: null,
        quotedJobId: null,
        createdAt: now(),
    })
    ensureWorker(orgId)
    return result.lastInsertRowid
}

/**
 * Ubicación con pin (la tarjeta de mapa de WhatsApp, no un link). La cola no
 * tiene columnas de coordenadas: el punto viaja como JSON en `message`, que en
 * este kind no tiene otro uso.
 */
export function enqueueLocation({ orgId, phone, latitude, longitude, name = null, address = null, batchId = null, metadata = null }) {
    const result = enqueueStmt.run({
        orgId, batchId, phone, kind: 'location',
        message: JSON.stringify({ latitude, longitude, name, address }),
        documentBase64: null,
        documentFilename: null,
        documentMimetype: null,
        metadataJson: metadata ? JSON.stringify(metadata) : null,
        quotedMessageId: null,
        quotedJobId: null,
        createdAt: now(),
    })
    ensureWorker(orgId)
    return result.lastInsertRowid
}

/** Tarjeta de contacto. Como la ubicación, los datos viajan en JSON en `message`. */
export function enqueueContact({ orgId, phone, name, contactPhone }) {
    const result = enqueueStmt.run({
        orgId, batchId: null, phone, kind: 'contact',
        message: JSON.stringify({ name, phone: contactPhone }),
        documentBase64: null,
        documentFilename: null,
        documentMimetype: null,
        metadataJson: null,
        quotedMessageId: null,
        quotedJobId: null,
        createdAt: now(),
    })
    ensureWorker(orgId)
    return result.lastInsertRowid
}

/** vCard de un contacto. `name` es texto libre: sin escapar, un salto de línea agregaría campos. */
export function vcardDe({ name, phone }) {
    const nombre = name.replace(/\s+/g, ' ').trim().replace(/[\\;,]/g, (c) => `\\${c}`)
    const digitos = phone.replace(/\D/g, '')
    return ['BEGIN:VCARD', 'VERSION:3.0', `N:;${nombre};;;`, `FN:${nombre}`,
        `TEL;type=CELL;type=VOICE;waid=${digitos}:+${digitos}`, 'END:VCARD'].join('\n')
}

/**
 * Publica un estado (status@broadcast). A diferencia de un mensaje, requiere
 * `recipients`: los JIDs que verán el estado. Sin esa lista, el estado se
 * publica pero no lo ve nadie. `backgroundColor`/`font` solo aplican a estados
 * de texto; el tipo de media se deriva del mimetype en processOne.
 */
export function enqueueStatus({ orgId, recipients, message = null, file = null, mimetype = null, backgroundColor = null, font = null, metadata = null }) {
    const statusOptions = JSON.stringify({
        jidList: recipients,
        ...(backgroundColor ? { backgroundColor } : {}),
        ...(font !== null && font !== undefined ? { font } : {}),
    })
    const result = enqueueStatusStmt.run({
        orgId,
        batchId: null,
        phone: 'status@broadcast',
        kind: 'status',
        message,
        documentBase64: file,
        documentFilename: null,
        documentMimetype: file ? (mimetype || 'image/jpeg') : null,
        statusOptions,
        metadataJson: metadata ? JSON.stringify(metadata) : null,
        createdAt: now(),
    })
    ensureWorker(orgId)
    return result.lastInsertRowid
}

export function resumeAllWorkers() {
    const orgs = db.prepare(`SELECT DISTINCT org_id FROM outgoing_queue WHERE status = 'pending'`).all()
    for (const { org_id } of orgs) {
        ensureWorker(org_id)
    }
}

// ── Rate-limit de estados (anti-ban) ──────────────────────────────────────────
// Publicar estados automatizados es sensible para WhatsApp. El uso humano es
// esporádico, así que limitamos cuántos estados se encolan por ventana de tiempo.
const STATUS_MAX_PER_HOUR = parseInt(process.env.WA_STATUS_MAX_PER_HOUR || '5', 10)
const STATUS_MAX_PER_DAY  = parseInt(process.env.WA_STATUS_MAX_PER_DAY  || '20', 10)

const countStatusSinceStmt = db.prepare(`
    SELECT COUNT(*) AS n FROM outgoing_queue
    WHERE org_id = ? AND kind = 'status' AND created_at > ?
`)

/**
 * Devuelve { ok: true } o { ok: false, scope, limit, count } si la org superó
 * el cupo de estados por hora o por día. Se mide por created_at (intentos).
 */
export function checkStatusRateLimit(orgId) {
    const nowMs = now()
    const lastHour = countStatusSinceStmt.get(orgId, nowMs - 3_600_000).n
    if (lastHour >= STATUS_MAX_PER_HOUR) {
        return { ok: false, scope: 'hour', limit: STATUS_MAX_PER_HOUR, count: lastHour }
    }
    const lastDay = countStatusSinceStmt.get(orgId, nowMs - 86_400_000).n
    if (lastDay >= STATUS_MAX_PER_DAY) {
        return { ok: false, scope: 'day', limit: STATUS_MAX_PER_DAY, count: lastDay }
    }
    return { ok: true }
}

// ── Worker ────────────────────────────────────────────────────────────────────

function randomBetween(min, max) {
    return Math.floor(Math.random() * (max - min + 1)) + min
}

function delay(ms) {
    return new Promise(resolve => setTimeout(resolve, ms))
}

function cleanPhoneToJid(phone) {
    if (phone.includes('@')) return phone
    return `${phone.replace(/[\+\-\s\(\)]/g, '')}@s.whatsapp.net`
}

async function resolveTarget(sock, jid) {
    try {
        const onWa = await sock.onWhatsApp(jid)
        const result = Array.isArray(onWa) ? onWa[0] : null
        if (!result?.exists) throw new Error('Phone not registered on WhatsApp')
        return result.jid || jid
    } catch (e) {
        if (e.message.includes('not registered')) throw e
        return jid // fallback on network errors
    }
}

async function humanLikeSend(sock, jid, content, options = {}) {
    // status@broadcast no es un chat: no hay presencia que simular. Conservamos
    // solo el delay anti-ban antes de publicar.
    if (jid === 'status@broadcast') {
        await delay(randomBetween(1500, 3500))
        return await sock.sendMessage(jid, content, options)
    }
    try { await sock.presenceSubscribe(jid) } catch {}
    await delay(randomBetween(400, 1200))
    try { await sock.sendPresenceUpdate('composing', jid) } catch {}
    await delay(randomBetween(1500, 3500))
    try { await sock.sendPresenceUpdate('paused', jid) } catch {}
    return await sock.sendMessage(jid, content, options)
}

/**
 * La cita de un envío, como la pide Baileys: `options.quoted` (key + message). Puesta dentro del contenido
 * se ignora y la respuesta sale como un mensaje suelto.
 *
 * Se responde a un mensaje por su id de WhatsApp (`quoted_message_id`) o a lo que mandó un envío anterior
 * de la cola (`quoted_job_id`): quien encola dos mensajes seguidos no conoce el id del primero, que recién
 * existe cuando sale, pero sí su número de envío. La cola de una sesión sale en orden, así que el envío
 * citado ya se procesó. Si falló, si el mensaje no es de este chat o si ya se limpió del store, sale sin cita.
 */
async function quoteOptions(sock, orgId, target, job) {
    const messageId = job.quoted_message_id
        ?? (job.quoted_job_id ? sentMessageIdStmt.get(job.quoted_job_id, orgId)?.sent_message_id : null)

    const sinCita = (motivo) => {
        // Los lotes llevan metadatos opacos de quien los creó.
        if (job.batch_id == null && job.metadata_json?.includes('"quoteRequired":true')) throw new Error('el mensaje citado ya no está guardado')
        console.warn(motivo)
        return {}
    }
    if (!messageId) {
        if (job.quoted_job_id) return sinCita(`[queue] ${orgId}: el envío #${job.quoted_job_id} no salió por esta sesión, #${job.id} va sin cita`)
        return {}
    }

    const quoted = await resolveQuoted(sock, orgId, target, messageId)
    if (quoted) return { quoted }

    return sinCita(`[queue] ${orgId}: no tengo el mensaje ${messageId} para citarlo, sale sin cita`)
}

/** Manda el envío y devuelve el id de WhatsApp con el que salió (null si Baileys no lo informó). */
async function processOne(orgId, job) {
    if (!socketProvider) throw new Error('socketProvider not configured')
    const session = socketProvider(orgId)
    if (!session?.isConnected || !session?.sock) throw new Error('WhatsApp not connected')

    const sock = session.sock

    if (job.kind === 'delete') {
        // Sin presencia ni resolución del número: se borra en el chat exacto donde salió el mensaje.
        const sent = await sock.sendMessage(job.phone, { delete: { remoteJid: job.phone, fromMe: true, id: job.message } })
        return sent?.key?.id ?? null
    }

    if (job.kind === 'react' || job.kind === 'edit') {
        const { key, value } = JSON.parse(job.message)
        const content = job.kind === 'react' ? { react: { text: value, key } } : { text: value, edit: key }
        const sent = await sock.sendMessage(key.remoteJid, content)
        if (job.kind === 'edit') updateStoredText(orgId, key, value)
        return sent?.key?.id ?? null
    }

    const isGroup = job.phone.endsWith('@g.us')
    const isStatus = job.phone === 'status@broadcast'
    const target = (isGroup || isStatus)
        ? job.phone
        : await resolveTarget(sock, cleanPhoneToJid(job.phone))

    const send = async (content, options = {}) => {
        const sent = await humanLikeSend(sock, target, content, options)
        if (sent) saveMessage(orgId, sent)
        return sent?.key?.id ?? null
    }

    if (job.kind === 'text') {
        return send({ text: job.message }, await quoteOptions(sock, orgId, target, job))

    } else if (job.kind === 'document') {
        return send({
            document: Buffer.from(job.document_base64, 'base64'),
            fileName: job.document_filename,
            mimetype: job.document_mimetype,
            caption: job.message || undefined,
        })

    } else if (job.kind === 'image') {
        return send({
            image: Buffer.from(job.document_base64, 'base64'),
            caption: job.message || undefined,
            mimetype: job.document_mimetype,
            ...previewForSend(job),
        }, await quoteOptions(sock, orgId, target, job))

    } else if (job.kind === 'video') {
        return send({
            video: Buffer.from(job.document_base64, 'base64'),
            caption: job.message || undefined,
            mimetype: job.document_mimetype,
        })

    } else if (job.kind === 'gif') {
        return send({
            video: Buffer.from(job.document_base64, 'base64'),
            gifPlayback: true,
            caption: job.message || undefined,
            mimetype: job.document_mimetype,
        })

    } else if (job.kind === 'audio') {
        return send({
            audio: Buffer.from(job.document_base64, 'base64'),
            mimetype: job.document_mimetype,
            ptt: false,
        })

    } else if (job.kind === 'sticker') {
        return send({
            sticker: Buffer.from(job.document_base64, 'base64'),
            mimetype: job.document_mimetype,
        })

    } else if (job.kind === 'location') {
        const punto = JSON.parse(job.message)
        return send({
            location: {
                degreesLatitude: punto.latitude,
                degreesLongitude: punto.longitude,
                name: punto.name || undefined,
                address: punto.address || undefined,
            },
        })

    } else if (job.kind === 'contact') {
        const datos = JSON.parse(job.message)
        const ficha = { displayName: datos.name, vcard: vcardDe(datos) }
        return send({ contacts: { displayName: datos.name, contacts: [ficha] } })

    } else if (job.kind === 'forward') {
        const { key } = JSON.parse(job.message)
        const message = contentToForward(getActionMessage(orgId, key))
        if (!message) throw new Error('el mensaje a reenviar ya no está guardado')
        return send({ forward: { key, message } })

    } else if (job.kind === 'compound') {
        // Text first — if it fails the whole job fails (media skipped)
        const textId = await send({ text: job.message })

        // Media second — failure here is logged but doesn't fail the job
        if (job.document_base64) {
            try {
                await delay(randomBetween(1000, 2500))
                await send({
                    document: Buffer.from(job.document_base64, 'base64'),
                    fileName: job.document_filename,
                    mimetype: job.document_mimetype,
                })
            } catch (mediaErr) {
                console.error(`[queue:${orgId}] compound media failed for ${job.phone}: ${mediaErr.message}`)
            }
        }
        return textId

    } else if (job.kind === 'status') {
        const opts = job.status_options ? JSON.parse(job.status_options) : {}
        const statusJidList = (opts.jidList || []).map(cleanPhoneToJid)

        const sendOpts = { statusJidList }
        let content
        if (job.document_base64) {
            const buf = Buffer.from(job.document_base64, 'base64')
            const isVideo = (job.document_mimetype || '').startsWith('video/')
            content = isVideo
                ? { video: buf, caption: job.message || undefined }
                : { image: buf, caption: job.message || undefined }
        } else {
            content = { text: job.message }
            // backgroundColor/font solo aplican a estados de texto
            if (opts.backgroundColor) sendOpts.backgroundColor = opts.backgroundColor
            if (opts.font !== undefined && opts.font !== null) sendOpts.font = opts.font
        }

        return send(content, sendOpts)

    } else {
        throw new Error(`Unknown kind: ${job.kind}`)
    }
}

// Una caída de conexión suele durar segundos (Baileys reconecta solo): el mensaje se reintenta
// en vez de darlo por perdido. Los estados quedan afuera: un estado duplicado es spam visible.
const MAX_CONNECTION_ATTEMPTS = 4
const CONNECTION_RETRY_DELAY_MS = parseDelayMs(process.env.QUEUE_CONNECTION_RETRY_MS, 20_000)

export function shouldRetryConnectionError(job, error) {
    if (job.kind === 'status') return false
    if (job.attempts >= MAX_CONNECTION_ATTEMPTS) return false
    return error?.message === 'WhatsApp not connected' || error?.message === 'Connection Closed'
}

/**
 * Envíos que se vuelven a mirar justo antes de salir: pueden pasar minutos en la cola, o quedar de antes de un reinicio.
 * `metadata.controlDelBot` dice cuál función mirar; devuelve el motivo para no mandarlo, o null. Si no está, no sale.
 */
const controles = new Map()
export const controlarAntesDeMandar = (control, motivoParaNoMandar) => controles.set(control, motivoParaNoMandar)

function controlar(job) {
    if (!job.metadata_json?.includes('"controlDelBot"')) return
    const control = JSON.parse(job.metadata_json)?.controlDelBot
    if (!control) return
    const motivo = controles.has(control) ? controles.get(control)(job) : `sin control "${control}"`
    if (motivo) throw new Error(`no se manda: ${motivo}`)
}

async function workerLoop(orgId) {
    while (true) {
        if (pausedOrgs.has(orgId)) {
            workers.delete(orgId)
            return
        }
        const job = nextPendingStmt.get(orgId)
        if (!job) {
            workers.delete(orgId)
            return
        }

        markSendingStmt.run(job.id)
        // `job` se leyó antes de contar este intento.
        job.attempts += 1

        try {
            controlar(job)
            const sentMessageId = await processOne(orgId, job)
            markSentStmt.run(now(), sentMessageId, job.id)
            console.log(`[queue:${orgId}] ✅ sent #${job.id} → ${job.phone} (${job.kind})`)
            await recordSent(job.batch_id)
        } catch (e) {
            const errorDeConexion = e?.message === 'WhatsApp not connected' || e?.message === 'Connection Closed'
            if (pausedOrgs.has(orgId) && errorDeConexion && job.kind !== 'status') {
                // La sesión se cayó con la cola pausada por un release: vuelve a `pending` sin reintentar acá, y
                // el release lo pasa a `released` (o, si se cancela, sale por acá). Un estado no: pudo haber
                // salido, y uno duplicado es spam visible (mismo criterio que el reintento).
                markPendingStmt.run(job.id)
                workers.delete(orgId)
                return
            }
            if (shouldRetryConnectionError(job, e)) {
                // Vuelve a pendiente y espera acá mismo: la cola de la sesión sale en orden, así que
                // no se pasa a los que siguen mientras la conexión está caída.
                console.warn(`[queue:${orgId}] ⏳ #${job.id} → ${job.phone}: ${e.message}, reintento ${job.attempts}/${MAX_CONNECTION_ATTEMPTS} en ${CONNECTION_RETRY_DELAY_MS}ms`)
                markPendingStmt.run(job.id)
                await delay(CONNECTION_RETRY_DELAY_MS)
                continue
            }
            console.error(`[queue:${orgId}] ❌ failed #${job.id} → ${job.phone}: ${e.message}`)
            markFailedStmt.run(e.message, job.id)
            await recordFailed(job.batch_id)
        }

        // Delay before next message only if there's more work
        if (!hasPendingStmt.get(orgId)) {
            workers.delete(orgId)
            return
        }
        await delay(randomBetween(SEND_DELAY_MIN_MS, SEND_DELAY_MAX_MS))
    }
}

// ── Rechazo del servidor ──────────────────────────────────────────────────────
//
// `sendMessage` vuelve en cuanto el mensaje sale del socket, no cuando WhatsApp lo acepta: el envío queda
// `sent` y Baileys lo emite como propio (el eco que ve el panel). Si el servidor lo rechaza, el aviso llega
// después, como un `messages.update` con status ERROR y el código en `messageStubParameters` (479 es el más
// común en grupos: sesión o sender key vieja de algún dispositivo). Nadie del chat lo recibe, ni siquiera
// como "Esperando este mensaje".
//
// En un grupo se reenvía una vez, después de olvidar a qué dispositivos ya se les dio la sender key: así
// Baileys la vuelve a repartir a todos. Como el original no le llegó a nadie, el reenvío no duplica.
const MAX_REJECTED_RESENDS = 1
// El reenvío es opt-in por sesión (`org_settings.reenviar_rechazos`, desde el admin de flota): apagado, un
// rechazo deja el envío fallido y no sale nada más.
// Solo se reenvía si el rechazo llega poco después del envío. WhatsApp rechaza a los pocos segundos; un aviso
// de ERROR que llega días después (al reconectar, el servidor vuelve a mandar estados viejos) es de un mensaje
// que ya se dio por terminado. Reencolarlo manda de nuevo un texto viejo a todo el grupo: el 03/11/2026, en
// ROWILL, 85 mensajes del 27/10 salieron otra vez a 49 grupos de choferes.
export const REJECTION_RESEND_WINDOW_MS = 5 * 60_000
// Los kinds cuyo contenido es el archivo de `document_base64`; un `compound` lo necesita si lleva documento.
const KINDS_CON_ARCHIVO = new Set(['document', 'image', 'video', 'gif', 'audio', 'sticker'])
const necesitaArchivo = (job) => KINDS_CON_ARCHIVO.has(job.kind) || (job.kind === 'compound' && job.document_filename != null)

const jobBySentIdStmt = db.prepare(`
    SELECT * FROM outgoing_queue WHERE org_id = ? AND sent_message_id = ? ORDER BY id DESC LIMIT 1
`)
// El reencolado exige que el archivo siga ahí: la purga puede correr mientras handleServerRejection espera
// (el `await` de las sender keys) y un `pending` sin archivo reventaría en Buffer.from(null). Un `compound`
// con documento (document_filename) también lo necesita, o saldría el texto sin el PDF. La garantía la da
// este UPDATE (atómico); el chequeo previo del JS solo evita olvidar sender keys para nada.
const requeueRejectedStmt = db.prepare(`
    UPDATE outgoing_queue
    SET status = 'pending', error = ?, sent_message_id = NULL, rejected_resends = rejected_resends + 1
    WHERE id = ?
      AND (document_base64 IS NOT NULL
           OR (kind NOT IN ('document', 'image', 'video', 'gif', 'audio', 'sticker', 'compound'))
           OR (kind = 'compound' AND document_filename IS NULL))
`)

export async function handleServerRejection(orgId, sock, { remoteJid, id, code }) {
    const job = id ? jobBySentIdStmt.get(orgId, id) : null
    const motivo = `rechazado por WhatsApp (${code ?? 'sin código'})`
    if (!job) {
        console.error(`[queue:${orgId}] ❌ ${remoteJid} rechazó el mensaje ${id}: ${motivo} (no salió por la cola)`)
        return { action: 'ignored' }
    }

    // Solo cuenta el rechazo de un envío que figura como salido y hace poco. Uno que ya está pendiente,
    // enviándose o fallido no se toca, y uno viejo se loguea sin reenviar ni cambiar su estado.
    if (job.status !== 'sent') {
        console.warn(`[queue:${orgId}] rechazo de ${id} para #${job.id} en estado ${job.status}: no se toca`)
        return { action: 'ignored' }
    }
    const edadMs = now() - (job.sent_at ?? job.created_at)
    if (!(edadMs >= 0 && edadMs <= REJECTION_RESEND_WINDOW_MS)) {
        console.warn(`[queue:${orgId}] rechazo tardío de #${job.id} → ${job.phone} (${motivo}, salió hace ${Math.round(edadMs / 60_000)} min): no se reenvía`)
        return { action: 'ignored' }
    }

    const isGroup = job.phone.endsWith('@g.us')
    // Una edición o una reacción reenviada tarde pisaría a una más nueva del mismo mensaje.
    const puedeReenviar = isGroup && !['status', 'edit', 'react'].includes(job.kind) && (job.rejected_resends ?? 0) < MAX_REJECTED_RESENDS
        && getOrgSettings(orgId).reenviarRechazos
    const fallarSinArchivo = () => {
        // El archivo ya se purgó (ver más abajo): reencolarlo reventaría en Buffer.from(null).
        markFailedStmt.run(`${motivo}; el archivo ya se purgó, no se reenvía`, job.id)
        console.error(`[queue:${orgId}] ❌ #${job.id} → ${job.phone}: ${motivo}, sin archivo para reenviar`)
        return { action: 'failed' }
    }
    if (puedeReenviar && necesitaArchivo(job) && !job.document_base64) return fallarSinArchivo()
    if (puedeReenviar) {
        try {
            await sock?.authState?.keys?.set({ 'sender-key-memory': { [job.phone]: null } })
        } catch (e) {
            console.warn(`[queue:${orgId}] no pude olvidar las sender keys de ${job.phone}: ${e.message}`)
        }
        // La purga pudo correr durante el await de arriba: si ya no hay archivo, el UPDATE no reencola.
        if (requeueRejectedStmt.run(`${motivo}; reenviado`, job.id).changes === 0) return fallarSinArchivo()
        console.error(`[queue:${orgId}] ❌ #${job.id} → ${job.phone}: ${motivo}, se reenvía con sender keys nuevas`)
        ensureWorker(orgId)
        return { action: 'resent' }
    }

    markFailedStmt.run(motivo, job.id)
    console.error(`[queue:${orgId}] ❌ #${job.id} → ${job.phone}: ${motivo}`)
    return { action: 'failed' }
}

// ── Purga del payload de los envíos terminados ────────────────────────────────
//
// `document_base64` guarda el archivo entero de cada envío (PDF, imagen, video) y nada lo borraba: la tabla
// pesa GBs y cada arranque la recorría. Terminado el envío, nadie vuelve a leer el archivo:
//   - el worker lee solo `pending`; un `sending` colgado por una caída vuelve a `pending` al arrancar;
//   - el único que reencola un `sent` es handleServerRejection, y WhatsApp rechaza a los pocos segundos de
//     salir el mensaje, no a las 24 h (y si llegara tarde, o la purga corriera en medio, el UPDATE de
//     reencolado no prospera y el envío queda fallido);
//   - nada reintenta un `failed`, y batch.js lee phone, status, error y metadata_json.
// Las ventanas cuentan desde el envío (`sent_at`), no desde que se encoló: un mensaje que esperó horas en la
// cola no pierde el archivo recién salido. Un `failed` no tiene `sent_at` y cuenta desde `created_at`.
// La fila queda (estado, error, ids de cita); solo se anula el archivo. Sin VACUUM: las páginas liberadas
// se reusan y el archivo deja de crecer.
const PAYLOAD_SENT_TTL_MS = 24 * 3_600_000
const PAYLOAD_FAILED_TTL_MS = 7 * 86_400_000
// Tandas chicas: cada una libera cadenas de páginas de overflow de archivos de hasta decenas de MB y
// better-sqlite3 es sincrónico, así que ese tiempo es event loop trabado (sockets de Baileys, HTTP).
export const PURGE_BATCH_SIZE = 10
const PURGE_YIELD_MS = 20
// La primera pasada espera a que terminen los handshakes de loadExistingSessions.
const PURGE_FIRST_DELAY_MS = 3 * 60_000
const PURGE_INTERVAL_MS = 3_600_000

const purgePayloadStmt = db.prepare(`
    UPDATE outgoing_queue SET document_base64 = NULL,
        metadata_json = CASE
            WHEN kind = 'image' AND batch_id IS NULL AND json_valid(metadata_json)
                AND instr(metadata_json, '"imagePreview"') > 0
            THEN nullif(json_remove(metadata_json, '$.imagePreview'), '{}')
            ELSE metadata_json
        END
    WHERE id IN (
        SELECT id FROM outgoing_queue
        WHERE status = @status AND COALESCE(sent_at, created_at) < @cutoff AND document_base64 IS NOT NULL
        LIMIT @limit
    )
`)

let purging = false

/**
 * Anula el archivo de los `sent` enviados hace más de 24 h y de los `failed` de más de 7 días. Va por tandas
 * y cede el event loop entre una y otra: better-sqlite3 es sincrónico y la primera pasada sobre una base de
 * GBs no puede congelar el proceso. La pausa es al menos lo que tardó la tanda, así el proceso no pasa de
 * ~50 % ocupado en esto. Devuelve cuántos envíos limpió. `nowMs` es inyectable para los tests.
 */
export async function purgeFinishedPayloads(nowMs = now()) {
    if (purging) return 0
    purging = true
    let total = 0
    try {
        for (const [status, ttl] of [['sent', PAYLOAD_SENT_TTL_MS], ['failed', PAYLOAD_FAILED_TTL_MS]]) {
            const cutoff = nowMs - ttl
            while (true) {
                const t0 = performance.now()
                const { changes } = purgePayloadStmt.run({ status, cutoff, limit: PURGE_BATCH_SIZE })
                total += changes
                if (changes < PURGE_BATCH_SIZE) break
                await new Promise(resolve => setTimeout(resolve, Math.max(PURGE_YIELD_MS, performance.now() - t0)))
            }
        }
    } catch (e) {
        console.error(`[queue] purga de payload: ${e.message}`)
    } finally {
        purging = false
    }
    if (total > 0) console.log(`[queue] payload purgado de ${total} envíos`)
    return total
}

/** La primera pasada 3 min después del listen y otra cada hora. Se llama desde el callback de `app.listen`. */
export function startPayloadPurge() {
    setTimeout(() => { purgeFinishedPayloads() }, PURGE_FIRST_DELAY_MS).unref()
    setInterval(() => { purgeFinishedPayloads() }, PURGE_INTERVAL_MS).unref()
}

function ensureWorker(orgId) {
    if (pausedOrgs.has(orgId) || workers.has(orgId)) return
    const promise = workerLoop(orgId).catch(e => {
        console.error(`[queue:${orgId}] worker crashed:`, e.message)
        workers.delete(orgId)
    })
    workers.set(orgId, promise)
}

/**
 * Frena la cola de una sesión que se va a otro bot y espera al envío en curso, que sale por el socket todavía
 * abierto. Si en `timeoutMs` no terminó, deshace la pausa y devuelve `{ ok: false }`: cerrar el socket con un
 * envío a medio salir podría mandarlo acá y otra vez desde el otro bot. Si terminó, lo `pending` pasa a
 * `released` y devuelve `{ ok: true, ids }` con los envíos que quedaron para el otro bot.
 */
export async function pauseOrgQueue(orgId, timeoutMs = RELEASE_QUEUE_TIMEOUT_MS) {
    pausedOrgs.add(orgId)
    const enCurso = workers.get(orgId)
    if (enCurso) {
        let timer
        const termino = await Promise.race([
            enCurso.then(() => true),
            new Promise((r) => { timer = setTimeout(() => r(false), timeoutMs) }),
        ])
        clearTimeout(timer)
        if (!termino) {
            pausedOrgs.delete(orgId)
            ensureWorker(orgId)
            return { ok: false }
        }
    }
    return { ok: true, ids: releaseOrgPending(orgId) }
}

/**
 * Pasa a `released` lo `pending` de una sesión pausada y devuelve esos ids. El release lo llama de nuevo
 * con el socket ya cerrado: un /send que entró mientras cerraba también es del otro bot.
 */
export function releaseOrgPending(orgId) {
    return db.transaction(() => {
        const ids = pendingIdsStmt.all(orgId).map((r) => r.id)
        for (const id of ids) releaseByIdStmt.run(id)
        return ids
    })()
}

/**
 * Un release que pausó la cola y no pudo seguir (la sesión se cayó mientras esperaba): esos envíos vuelven
 * a `pending` y salen por acá. Solo los de este release: un `released` de una mudanza anterior es del otro bot.
 */
export function abortOrgPause(orgId, ids) {
    db.transaction(() => { for (const id of ids) unreleaseByIdStmt.run(id, orgId) })()
    pausedOrgs.delete(orgId)
    ensureWorker(orgId)
}

/**
 * La sesión vuelve a este bot (POST /api/session/load): su cola sale de nuevo. No revive los `released`:
 * esos ya se exportaron (o se exportan) al otro bot, y revivirlos acá los mandaría dos veces.
 */
export function resumeOrgQueue(orgId) {
    pausedOrgs.delete(orgId)
    kickOrgQueue(orgId)
}

/** Saca la pausa sin arrancar el worker (un /logout de una sesión soltada): la cola sale con el próximo envío. */
export function unpauseOrgQueue(orgId) {
    pausedOrgs.delete(orgId)
}

/** Arranca el worker de una sesión si tiene `pending` (después de POST /api/session/import). */
export function kickOrgQueue(orgId) {
    if (hasPendingStmt.get(orgId)) ensureWorker(orgId)
}
