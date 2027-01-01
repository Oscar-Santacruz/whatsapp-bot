import 'dotenv/config'
import crypto from 'crypto'
import express from 'express'
import cors from 'cors'
import qrcode_web from 'qrcode'
import {
    connectToWhatsApp,
    getSession,
    getAllSessions,
    loadExistingSessions,
    logoutSession,
    getCurrentlyConnectingOrgId,
    purgeCorruptSession,
    requestPairingSession,
    hasLinkedNumber,
    replayStoredMessage,
    isReleased,
    releaseSession,
    loadSession
} from './lib/whatsapp.js'
import { exportSessionData, importSessionData, EXPORT_PAGE_MAX } from './lib/session-transfer.js'
import {
    enqueueText,
    enqueueArchivoMcp,
    enqueueDocument,
    enqueueCompound,
    enqueueImage,
    enqueueVideo,
    enqueueAudio,
    enqueueSticker,
    enqueueLocation,
    enqueueStatus,
    enqueueDelete,
    enqueueMessageAction,
    enqueueContact,
    cancelPending,
    cancelJob,
    listQueue,
    queueSummary,
    checkStatusRateLimit,
    setSocketProvider,
    resumeAllWorkers,
    getJobStatus,
    startPayloadPurge,
    kickOrgQueue
} from './lib/queue.js'
import { createBatch, getBatch } from './lib/batch.js'
import { listStoredMessages, getStoredWaMessage } from './lib/store.js'
import { contentToForward, findChatMessage, isEditable } from './lib/message-actions.js'
import { validarItemsBatch } from './lib/batch-items.js'
import {
    upsertInboundWebhook,
    getInboundWebhook,
    deleteInboundWebhook,
    upsertOrgInboundRoute,
    getOrgSettings,
    listOrgSettings,
    setOrgSettings
} from './lib/db.js'
import { describeInboundRoute, hasOwnInboundRoute } from './lib/org-inbound-webhook.js'
import { esOrgIdRegistrable, validarRutaInbound } from './lib/inbound-route.js'
import { countContacts, getContactJids } from './lib/contacts.js'
import { getProfilePictureCached } from './lib/profile-picture-cache.js'
import { getGroupMeta, setGroupMeta } from './lib/group-cache.js'
import { startMemoryMonitor } from './lib/memory-monitor.js'
import { montarMcp, setProveedorSesion as setProveedorSesionMcp } from './lib/mcp.js'
import { setColaEnvio } from './lib/mcp-envio.js'
import { maxBytesArchivo } from './lib/mcp-archivo.js'
import { arrancarAvisos } from './lib/aviso-clientes.js'
import { arrancarComprobantes } from './lib/comprobantes.js'
import { servirPaginaVincular } from './lib/pagina-vincular.js'
import { bloqueoPorFallosDeAuth, limitar } from './lib/rate-limit.js'

// Baileys lanza errores síncronos de descifrado Noise dentro de listeners del
// WebSocket cuando las credenciales guardadas ya no son válidas. Esos errores
// no llegan al connection.update, así que los atajamos a nivel proceso para
// borrar la sesión corrupta y seguir vivos.
process.on('uncaughtException', (err) => {
    const msg = err?.message ?? ''
    const isNoiseDecryptFail =
        msg.includes('Unsupported state') ||
        msg.includes('unable to authenticate data')

    if (isNoiseDecryptFail) {
        const orgId = getCurrentlyConnectingOrgId()
        console.error(
            `[WA] Sesión corrupta detectada (Noise decrypt fail)` +
            (orgId ? ` para Org: ${orgId}` : ' (orgId desconocido)')
        )
        if (orgId) purgeCorruptSession(orgId)
        return
    }
    console.error('[fatal] uncaughtException:', err)
    process.exit(1)
})

process.on('unhandledRejection', (err) => {
    console.error('[unhandledRejection]', err)
})

const app = express()
// De quién es el pedido (para el límite de intentos con token inválido, lib/rate-limit.js): se cree en
// X-Forwarded-For solo si quien conecta es una dirección privada o local, o sea el balanceador de Render o
// los contenedores de Oracle; desde internet nadie puede elegir su IP con ese header.
app.set('trust proxy', process.env.RATE_LIMIT_TRUST_PROXY || 'loopback, linklocal, uniquelocal')
app.use(cors())
// Antes del body parser: a una IP bloqueada no se le lee ni el cuerpo (hasta 50 MB).
app.use(bloqueoPorFallosDeAuth)
// /mcp tiene su propio tope: lo que ocupa en base64 el archivo más grande de enviar_archivo
// (MCP_ARCHIVO_MAX_MB, 16 → ~21 MB) más 3 MB para el resto del JSON. Con los 50 MB del resto de la API, unos
// pocos pedidos a la vez se acercaban al heap del contenedor.
const jsonGeneral = express.json({ limit: '50mb' })
const jsonMcp = express.json({ limit: Math.ceil((maxBytesArchivo() * 4) / 3) + 3 * 1024 * 1024 })
// En minúsculas: Express no distingue mayúsculas en las rutas, así que /MCP también llega al MCP.
const esRutaMcp = (p) => {
    const ruta = p.toLowerCase()
    return ruta === '/mcp' || ruta.startsWith('/mcp/')
}
app.use((req, res, next) => (esRutaMcp(req.path) ? jsonMcp : jsonGeneral)(req, res, next))

const PORT = process.env.PORT || 3001
const API_TOKEN = process.env.API_TOKEN || 'test-secret-local'

setSocketProvider(getSession)

// En tiempo constante y sobre hashes (no filtra ni el largo), como el token del MCP.
const hashToken = (v) => crypto.createHash('sha256').update(String(v)).digest()
const API_AUTH_HASH = hashToken(`Bearer ${API_TOKEN}`)

const requireAuth = (req, res, next) => {
    const authHeader = req.headers.authorization
    if (typeof authHeader !== 'string' || !crypto.timingSafeEqual(hashToken(authHeader), API_AUTH_HASH)) {
        return res.status(401).json({ error: 'Unauthorized. Invalid API Token.' })
    }
    next()
}

// Token y, después, el límite de tasa de la categoría por org (lib/rate-limit.js): un pedido sin token no
// gasta el cupo de nadie.
const auth = (categoria) => [requireAuth, limitar(categoria)]

const RELEASED_MSG = 'La sesión se soltó a otro bot. Para traerla de vuelta: POST /api/session/load.'

app.post('/api/connect', auth('sesion'), async (req, res) => {
    try {
        const { orgId } = req.body
        if (!orgId) return res.status(400).json({ error: 'Missing orgId' })
        if (isReleased(orgId)) return res.status(409).json({ code: 'RELEASED', error: RELEASED_MSG })

        const existing = getSession(orgId)
        if (existing) {
            if (existing.isConnected) {
                return res.status(200).json({ status: 'connected', message: 'Already connected' })
            }
            return res.status(200).json({ status: 'connecting', message: 'Already connecting, QR may be available.' })
        }

        await connectToWhatsApp(orgId)
        res.status(200).json({ status: 'connecting', message: 'Triggered connection.' })
    } catch (e) {
        res.status(500).json({ error: e.message })
    }
})

/**
 * Vinculación por código en vez de QR.
 *
 * Body: { orgId, phone } — `phone` con código de país, sin '+' ni separadores.
 * Devuelve el código de 8 caracteres que el operador tipea en WhatsApp →
 * Dispositivos vinculados → Vincular con número de teléfono.
 *
 * Rechaza la operación si la org ya tiene credenciales (conectada o
 * reconectando): pedir un código borra la sesión guardada, así que primero
 * hay que hacer /logout de forma explícita.
 */
app.post('/api/pair', auth('pair'), async (req, res) => {
    try {
        const { orgId, phone } = req.body
        if (!orgId) return res.status(400).json({ error: 'Missing orgId' })
        if (isReleased(orgId)) return res.status(409).json({ code: 'RELEASED', error: RELEASED_MSG })

        const digits = String(phone ?? '').replace(/\D/g, '')
        if (digits.length < 8 || digits.length > 15) {
            return res.status(400).json({
                error: 'Invalid phone. Usá solo dígitos, con código de país y sin "+".'
            })
        }

        const existing = getSession(orgId)
        if (existing?.isConnected) {
            return res.status(409).json({
                code: 'ALREADY_LINKED',
                error: 'Ya hay una sesión conectada. Desconectá antes de vincular otro número.'
            })
        }
        if (hasLinkedNumber(orgId)) {
            return res.status(409).json({
                code: 'ALREADY_LINKED',
                error: 'La org ya tiene un número vinculado. Desconectá la sesión antes de vincular por código.'
            })
        }

        const { code } = await requestPairingSession(orgId, digits)
        console.log(`[WA - ${orgId}] Pairing code entregado vía API.`)
        res.status(200).json({ code, phone: digits })
    } catch (e) {
        console.error('[/api/pair] Error:', e.message)
        res.status(500).json({ error: e.message })
    }
})

// `inboundRouted`: si el webhook omnichannel de la org tiene ruta propia (env o
// registrada) o cae al destino por defecto. La app lo mira para saber si tiene
// que registrar la suya (PUT /api/org-inbound-routes/:orgId).
app.get('/api/status/:orgId', auth('lectura'), async (req, res) => {
    const { orgId } = req.params
    if (!orgId) return res.status(400).json({ error: 'Missing orgId' })

    // null = no se pudo leer la ruta (falló la base): la app solo registra la suya
    // con `=== false`, y este endpoint es el que polea el QR: no puede colgarse.
    let inboundRouted = null
    try {
        inboundRouted = hasOwnInboundRoute(orgId)
    } catch (e) {
        console.error(`[/api/status ${orgId}] no se pudo leer la ruta inbound: ${e.message}`)
    }
    const responder = (status, body) => res.status(status).json({ ...body, inboundRouted })

    const session = getSession(orgId)
    if (!session) {
        return responder(200, { connected: false, qr: null, pairingCode: null, error: 'No session initialized.' })
    }

    if (session.isConnected) {
        return responder(200, { connected: true, qr: null, pairingCode: null, phone: session.sock?.user?.id ?? null })
    }

    if (session.pairingCode) {
        return responder(200, {
            connected: false,
            qr: null,
            pairingCode: session.pairingCode,
            phone: session.pairingPhone ?? null
        })
    }

    if (session.pairingError) {
        return responder(200, {
            connected: false,
            qr: null,
            pairingCode: null,
            error: session.pairingError
        })
    }

    if (session.qr) {
        try {
            const qrBase64 = await qrcode_web.toDataURL(session.qr)
            return responder(200, { connected: false, qr: qrBase64, pairingCode: null })
        } catch {
            return responder(500, { connected: false, error: 'Error generating QR' })
        }
    }

    return responder(200, { connected: false, qr: null, pairingCode: null })
})

// TEST ONLY — envío sync sin queue ni delay anti-ban
app.post('/send-sync', auth('send-sync'), async (req, res) => {
    try {
        const { phone, message, orgId } = req.body
        if (!phone || !message || !orgId) {
            return res.status(400).json({ error: 'Missing phone, message, or orgId' })
        }

        const session = getSession(orgId)
        if (!session?.isConnected || !session?.sock) {
            return res.status(503).json({ error: 'No session. Call /api/connect first.' })
        }

        const rawJid = phone.includes('@') ? phone : `${phone.replace(/[\+\-\s\(\)]/g, '')}@s.whatsapp.net`
        const onWa = await session.sock.onWhatsApp(rawJid)
        const resolved = Array.isArray(onWa) ? onWa[0] : null
        if (!resolved?.exists) {
            return res.status(422).json({ error: 'Phone not registered on WhatsApp', jid: rawJid })
        }
        const jid = resolved.jid || rawJid
        const result = await session.sock.sendMessage(jid, { text: message })
        res.status(200).json({ status: 'sent', messageId: result?.key?.id ?? null, jid, result })
    } catch (error) {
        console.error(`[/send-sync] Error:`, error.message)
        res.status(500).json({ error: error.message })
    }
})

// Responder a un mensaje: `quotedMessageId` es su id de WhatsApp; `quotedJobId`, el `jobId` que devolvió
// el envío anterior al que se responde (quien encola no conoce el id del mensaje hasta que sale). Un
// `quotedJobId` que no es un número de envío se ignora: el mensaje sale igual, sin cita.
const envioCitado = (valor) => (Number.isInteger(valor) && valor > 0 ? valor : null)

app.post('/send', auth('envio'), async (req, res) => {
    try {
        const { phone, message, orgId, quotedMessageId, quotedJobId, quoteRequired } = req.body
        if (!phone || !message || !orgId) {
            return res.status(400).json({ error: 'Missing phone, message, or orgId' })
        }

        const session = getSession(orgId)
        if (!session) {
            return res.status(503).json({ error: 'No session. Call /api/connect first.' })
        }

        const jobId = enqueueText({
            orgId, phone, message, quotedMessageId, quotedJobId: envioCitado(quotedJobId),
            // Sin esto, un mensaje que no se puede citar sale igual, suelto.
            metadata: quoteRequired === true ? { quoteRequired: true } : null,
        })
        res.status(202).json({ status: 'queued', jobId })
    } catch (error) {
        console.error(`[/send] Error:`, error.message)
        res.status(500).json({ error: error.message })
    }
})

/**
 * POST /delete  { orgId, items: [{ jid, messageId }] }
 *
 * Borra para todos mensajes propios ya enviados. Cada ítem va a la cola de la sesión (con la pausa anti-ban
 * entre uno y otro) y devuelve su `jobId`, que se sigue con GET /api/job/:jobId. Tope de 200 por llamada.
 * `jid` tiene que ser el chat completo (`...@g.us` o `...@s.whatsapp.net`), el mismo donde salió el mensaje.
 */
app.post('/delete', auth('envio'), (req, res) => {
    try {
        const { orgId, items } = req.body ?? {}
        if (typeof orgId !== 'string' || !orgId || !Array.isArray(items) || items.length === 0 || items.length > 200) {
            return res.status(400).json({ error: 'orgId y items (1 a 200 { jid, messageId })' })
        }
        const malos = items.filter((it) => typeof it?.jid !== 'string' || !it.jid.includes('@') || typeof it?.messageId !== 'string' || !it.messageId)
        if (malos.length) return res.status(400).json({ error: 'cada ítem necesita jid completo (con @) y messageId', malos: malos.length })
        if (!getSession(orgId)) return res.status(503).json({ error: 'No session. Call /api/connect first.' })

        const jobs = items.map((it) => ({ jid: it.jid, messageId: it.messageId, jobId: enqueueDelete({ orgId, jid: it.jid, messageId: it.messageId }) }))
        console.log(`[/delete] ${orgId}: ${jobs.length} borrados encolados`)
        res.status(202).json({ status: 'queued', count: jobs.length, jobs })
    } catch (error) {
        console.error('[/delete] Error:', error.message)
        res.status(500).json({ error: error.message })
    }
})

const ACCIONES_MENSAJE = new Set(['react', 'edit', 'delete', 'forward'])

/**
 * POST /message-action  { orgId, jid, messageId, action, phone?, emoji?, text?, to? }
 *
 * Reacciona (`emoji`; vacío saca la reacción), edita (`text`), borra para todos o reenvía (`to`) un mensaje
 * de los últimos 7 días. `jid` es el chat del mensaje y `phone` su número, si se sabe: un privado puede
 * haber llegado con `@lid`. Editar y borrar, solo lo propio. Responde 202 con el `jobId`.
 * 410: el mensaje no está guardado o no es de ese chat. 422: no se puede hacer eso con ese mensaje.
 */
app.post('/message-action', auth('envio'), async (req, res) => {
    try {
        const { orgId, jid, messageId, action, phone, emoji, text, to } = req.body ?? {}
        const esTexto = (v) => typeof v === 'string' && v.trim() !== ''
        if (!esTexto(orgId) || !esTexto(messageId) || typeof jid !== 'string' || !/@(g\.us|s\.whatsapp\.net|lid)$/.test(jid)) {
            return res.status(400).json({ error: 'orgId, messageId y jid completo del chat' })
        }
        if (!ACCIONES_MENSAJE.has(action)) return res.status(400).json({ error: 'action: react, edit, delete o forward' })
        if (action === 'react' && (typeof emoji !== 'string' || emoji.length > 32)) return res.status(400).json({ error: 'react necesita emoji (vacío la saca)' })
        if (action === 'edit' && !esTexto(text)) return res.status(400).json({ error: 'edit necesita text' })
        if (action === 'forward' && !esTexto(to)) return res.status(400).json({ error: 'forward necesita to' })

        const session = getSession(orgId)
        if (!session?.sock) return res.status(503).json({ error: 'No session. Call /api/connect first.' })

        const digitos = typeof phone === 'string' ? phone.replace(/\D/g, '') : ''
        const encontrado = await findChatMessage(session.sock, orgId, {
            jid, messageId, phoneJid: digitos ? `${digitos}@s.whatsapp.net` : null,
            own: action === 'edit' || action === 'delete',
        })
        if (!encontrado) return res.status(410).json({ error: 'Message not stored for this chat' })
        const { key, message } = encontrado
        if ((action === 'edit' || action === 'delete') && !key.fromMe) return res.status(422).json({ error: 'Not an own message' })
        if (action === 'edit' && !isEditable(message)) return res.status(422).json({ error: 'Only text messages can be edited' })
        if (action === 'forward' && !contentToForward(message)) return res.status(422).json({ error: 'This kind of message cannot be forwarded' })

        const jobId = action === 'delete'
            ? enqueueDelete({ orgId, jid: key.remoteJid, messageId })
            : enqueueMessageAction({
                orgId, kind: action, key,
                phone: action === 'forward' ? to : key.remoteJid,
                value: action === 'react' ? emoji : action === 'edit' ? text : null,
            })
        res.status(202).json({ status: 'queued', jobId })
    } catch (error) {
        console.error('[/message-action] Error:', error.message)
        res.status(500).json({ error: error.message })
    }
})

/**
 * POST /api/queue/cancel  { orgId, jobId? }
 *
 * Sin `jobId` vacía la cola de la sesión; con `jobId` cancela solo ese envío. Lo cancelado queda `failed`
 * ('cancelado a mano') y no sale. No hace falta que la sesión esté conectada: sirve justamente para limpiar
 * antes de volver a vincularla. Lo que está `sending` en ese momento no se toca.
 */
app.post('/api/queue/cancel', auth('config'), (req, res) => {
    try {
        const { orgId, jobId } = req.body ?? {}
        if (typeof orgId !== 'string' || !orgId) return res.status(400).json({ error: 'orgId requerido' })
        if (jobId !== undefined && jobId !== null) {
            if (!Number.isInteger(jobId) || jobId <= 0) return res.status(400).json({ error: 'jobId inválido' })
            const cancelado = cancelJob({ orgId, jobId })
            console.log(`[/api/queue/cancel] ${orgId}: envío #${jobId} ${cancelado ? 'cancelado' : 'no estaba pendiente'}`)
            return res.json({ cancelados: cancelado ? 1 : 0 })
        }
        const cancelados = cancelPending({ orgId })
        console.log(`[/api/queue/cancel] ${orgId}: ${cancelados} envíos pendientes cancelados`)
        res.json({ cancelados })
    } catch (error) {
        console.error('[/api/queue/cancel] Error:', error.message)
        res.status(500).json({ error: error.message })
    }
})

/** GET /api/queue-summary → [{ orgId, pending, sending, oldest }]: cuánto espera por sesión. */
app.get('/api/queue-summary', auth('lectura'), (_req, res) => {
    try {
        res.json({ orgs: queueSummary() })
    } catch (error) {
        console.error('[/api/queue-summary] Error:', error.message)
        res.status(500).json({ error: error.message })
    }
})

/** GET /api/queue/:orgId → los envíos pendientes o saliendo de esa sesión, sin el archivo y con el texto recortado. */
app.get('/api/queue/:orgId', auth('lectura'), (req, res) => {
    try {
        res.json({ jobs: listQueue(req.params.orgId) })
    } catch (error) {
        console.error('[/api/queue] Error:', error.message)
        res.status(500).json({ error: error.message })
    }
})

/** GET /api/org-settings → la configuración de las sesiones que tienen alguna (las demás, todo apagado). */
app.get('/api/org-settings', auth('lectura'), (_req, res) => {
    res.json({ orgs: listOrgSettings() })
})

app.get('/api/org-settings/:orgId', auth('lectura'), (req, res) => {
    res.json(getOrgSettings(req.params.orgId))
})

/** PUT /api/org-settings/:orgId  { reenviarRechazos: boolean } */
app.put('/api/org-settings/:orgId', auth('config'), (req, res) => {
    const { reenviarRechazos } = req.body ?? {}
    if (typeof reenviarRechazos !== 'boolean') return res.status(400).json({ error: 'reenviarRechazos: boolean' })
    const settings = setOrgSettings(req.params.orgId, { reenviarRechazos })
    console.log(`[/api/org-settings] ${req.params.orgId}: reenviar rechazos ${reenviarRechazos ? 'prendido' : 'apagado'}`)
    res.json(settings)
})

// "Escribiendo..." en el chat, sin mandar nada. Lo usa el asistente de
// KuSystem mientras junta los mensajes que el cliente manda en ráfaga: el
// cliente ve que alguien le está por contestar. No pasa por la cola porque no
// es un envío: es instantáneo y no cuenta para el anti-ban. WhatsApp apaga el
// indicador solo a los ~25 s, o antes con `paused` o con el mensaje real.
const PRESENCE_STATES = new Set(['composing', 'recording', 'paused', 'available'])

app.post('/presence', auth('presencia'), async (req, res) => {
    try {
        const { phone, orgId } = req.body
        const state = req.body.state ?? 'composing'
        if (!phone || !orgId) {
            return res.status(400).json({ error: 'Missing phone or orgId' })
        }
        if (!PRESENCE_STATES.has(state)) {
            return res.status(400).json({ error: `Invalid state: ${state}` })
        }

        const session = getSession(orgId)
        if (!session?.isConnected || !session?.sock) {
            return res.status(503).json({ error: 'No session. Call /api/connect first.' })
        }

        const jid = phone.includes('@') ? phone : `${phone.replace(/[\+\-\s\(\)]/g, '')}@s.whatsapp.net`
        try { await session.sock.presenceSubscribe(jid) } catch {}
        await session.sock.sendPresenceUpdate(state, jid)
        res.status(200).json({ status: 'ok', state })
    } catch (error) {
        console.error(`[/presence] Error:`, error.message)
        res.status(500).json({ error: error.message })
    }
})

app.post('/send-document', auth('envio'), async (req, res) => {
    try {
        const { phone, file, fileName, mimetype, orgId } = req.body
        if (!phone || !file || !fileName || !orgId) {
            return res.status(400).json({ error: 'Missing phone, file, fileName, or orgId' })
        }

        const session = getSession(orgId)
        if (!session) {
            return res.status(503).json({ error: 'No session. Call /api/connect first.' })
        }

        const jobId = enqueueDocument({ orgId, phone, file, fileName, mimetype })
        res.status(202).json({ status: 'queued', jobId })
    } catch (error) {
        console.error(`[/send-document] Error:`, error.message)
        res.status(500).json({ error: error.message })
    }
})

app.post('/send-image', auth('envio'), async (req, res) => {
    try {
        const { phone, file, mimetype, caption, orgId, quotedMessageId, quotedJobId, preview } = req.body
        if (!phone || !file || !orgId) {
            return res.status(400).json({ error: 'Missing phone, file, or orgId' })
        }

        const session = getSession(orgId)
        if (!session) {
            return res.status(503).json({ error: 'No session. Call /api/connect first.' })
        }

        const jobId = enqueueImage({
            orgId, phone, file, mimetype, caption, preview,
            quotedMessageId,
            quotedJobId: envioCitado(quotedJobId),
        })
        res.status(202).json({ status: 'queued', jobId })
    } catch (error) {
        console.error(`[/send-image] Error:`, error.message)
        res.status(500).json({ error: error.message })
    }
})

app.post('/send-video', auth('envio'), async (req, res) => {
    try {
        const { phone, file, mimetype, caption, gifPlayback, orgId } = req.body
        if (!phone || !file || !orgId) {
            return res.status(400).json({ error: 'Missing phone, file, or orgId' })
        }

        const session = getSession(orgId)
        if (!session) {
            return res.status(503).json({ error: 'No session. Call /api/connect first.' })
        }

        const jobId = enqueueVideo({ orgId, phone, file, mimetype, caption, gifPlayback: gifPlayback === true })
        res.status(202).json({ status: 'queued', jobId })
    } catch (error) {
        console.error(`[/send-video] Error:`, error.message)
        res.status(500).json({ error: error.message })
    }
})

app.post('/send-audio', auth('envio'), async (req, res) => {
    try {
        const { phone, file, mimetype, orgId } = req.body
        if (!phone || !file || !orgId) {
            return res.status(400).json({ error: 'Missing phone, file, or orgId' })
        }

        const session = getSession(orgId)
        if (!session) {
            return res.status(503).json({ error: 'No session. Call /api/connect first.' })
        }

        const jobId = enqueueAudio({ orgId, phone, file, mimetype })
        res.status(202).json({ status: 'queued', jobId })
    } catch (error) {
        console.error(`[/send-audio] Error:`, error.message)
        res.status(500).json({ error: error.message })
    }
})

app.post('/send-sticker', auth('envio'), async (req, res) => {
    try {
        const { phone, file, mimetype, orgId } = req.body
        if (!phone || !file || !orgId) {
            return res.status(400).json({ error: 'Missing phone, file, or orgId' })
        }

        const session = getSession(orgId)
        if (!session) {
            return res.status(503).json({ error: 'No session. Call /api/connect first.' })
        }

        const jobId = enqueueSticker({ orgId, phone, file, mimetype })
        res.status(202).json({ status: 'queued', jobId })
    } catch (error) {
        console.error(`[/send-sticker] Error:`, error.message)
        res.status(500).json({ error: error.message })
    }
})

const esCoordenada = (valor, limite) =>
    typeof valor === 'number' && Number.isFinite(valor) && Math.abs(valor) <= limite

const textoOpcional = (valor) =>
    typeof valor === 'string' && valor.trim() ? valor.trim().slice(0, 200) : null

/**
 * POST /send-location
 *
 * Manda una ubicación con pin: el cliente la ve como tarjeta de mapa y la abre
 * con un toque en Google Maps o Waze.
 * Body:
 *   orgId      string
 *   phone      string
 *   latitude   number  — grados decimales, -90 a 90
 *   longitude  number  — grados decimales, -180 a 180
 *   name       string? — título de la tarjeta (el nombre del local)
 *   address    string? — renglón de abajo (la dirección)
 */
app.post('/send-location', auth('envio'), async (req, res) => {
    try {
        const { phone, latitude, longitude, name, address, orgId } = req.body
        if (!phone || !orgId) {
            return res.status(400).json({ error: 'Missing phone or orgId' })
        }
        if (!esCoordenada(latitude, 90) || !esCoordenada(longitude, 180)) {
            return res.status(400).json({ error: 'latitude/longitude must be numbers in range' })
        }

        const session = getSession(orgId)
        if (!session) {
            return res.status(503).json({ error: 'No session. Call /api/connect first.' })
        }

        const jobId = enqueueLocation({
            orgId,
            phone,
            latitude,
            longitude,
            name: textoOpcional(name),
            address: textoOpcional(address),
        })
        res.status(202).json({ status: 'queued', jobId })
    } catch (error) {
        console.error(`[/send-location] Error:`, error.message)
        res.status(500).json({ error: error.message })
    }
})

// POST /send-contact { orgId, phone, name, contactPhone } — una tarjeta de contacto.
app.post('/send-contact', auth('envio'), (req, res) => {
    try {
        const { orgId, phone } = req.body ?? {}
        const name = textoOpcional(req.body?.name)
        const contactPhone = textoOpcional(req.body?.contactPhone)
        if (!orgId || !phone) return res.status(400).json({ error: 'Missing phone or orgId' })
        if (!name || !contactPhone || contactPhone.replace(/\D/g, '').length < 7) {
            return res.status(400).json({ error: 'name and contactPhone are required' })
        }
        if (!getSession(orgId)) return res.status(503).json({ error: 'No session. Call /api/connect first.' })
        res.status(202).json({ status: 'queued', jobId: enqueueContact({ orgId, phone, name, contactPhone }) })
    } catch (error) {
        console.error('[/send-contact] Error:', error.message)
        res.status(500).json({ error: error.message })
    }
})

/**
 * POST /publish-status
 *
 * Publica un estado de WhatsApp (status@broadcast).
 * Body:
 *   orgId           string   — organization id
 *   recipients      string[] — teléfonos/JIDs que verán el estado (requerido, no vacío)
 *   message         string?  — texto del estado, o caption si hay file
 *   file            string?  — media en base64 (imagen o video)
 *   mimetype        string?  — image/* o video/* (default image/jpeg si hay file)
 *   backgroundColor string?  — color de fondo, solo estado de texto
 *   font            number?  — fuente, solo estado de texto
 */
app.post('/publish-status', auth('envio'), async (req, res) => {
    try {
        const { orgId, recipients, toAllContacts, message, file, mimetype, backgroundColor, font } = req.body
        if (!orgId) {
            return res.status(400).json({ error: 'Missing orgId' })
        }
        if (!file && !message) {
            return res.status(400).json({ error: 'Provide message (text) or file (media)' })
        }

        // Audiencia: toda la libreta sincronizada de la sesión, o una lista explícita.
        let audience
        if (toAllContacts) {
            audience = getContactJids(orgId)
            if (audience.length === 0) {
                return res.status(400).json({ error: 'No contacts synced yet for this session' })
            }
        } else {
            if (!Array.isArray(recipients) || recipients.length === 0) {
                return res.status(400).json({ error: 'Provide recipients (non-empty array) or set toAllContacts: true' })
            }
            if (!recipients.every(r => typeof r === 'string' && r.trim())) {
                return res.status(400).json({ error: 'recipients must be non-empty strings' })
            }
            audience = recipients
        }

        const session = getSession(orgId)
        if (!session) {
            return res.status(503).json({ error: 'No session. Call /api/connect first.' })
        }

        // Anti-ban: limita cuántos estados se publican por ventana de tiempo.
        const rl = checkStatusRateLimit(orgId)
        if (!rl.ok) {
            // Cota de arriba: pasada la ventana entera, seguro que hay lugar.
            res.set('Retry-After', String(rl.scope === 'hour' ? 3600 : 86400))
            return res.status(429).json({ error: `Status rate limit reached (${rl.count}/${rl.limit} per ${rl.scope})` })
        }

        const jobId = enqueueStatus({ orgId, recipients: audience, message, file, mimetype, backgroundColor, font })
        res.status(202).json({ status: 'queued', jobId, audience: audience.length })
    } catch (error) {
        console.error(`[/publish-status] Error:`, error.message)
        res.status(500).json({ error: error.message })
    }
})

/**
 * GET /api/contacts/:orgId
 * Cantidad de contactos sincronizados para esa sesión. Lo usa el cliente para
 * mostrar "publicar a N contactos" antes de disparar el estado a toda la libreta.
 */
app.get('/api/contacts/:orgId', auth('lectura'), (req, res) => {
    try {
        const { orgId } = req.params
        res.json({ orgId, count: countContacts(orgId) })
    } catch (error) {
        console.error(`[/api/contacts] Error:`, error.message)
        res.status(500).json({ error: error.message })
    }
})

/**
 * GET /api/admin/message-store?from=<ISO|ms>&to=<ISO|ms>[&orgId=<id>][&limit=<n>]
 *
 * Solo lectura. Lista lo que el bot guardó en `message_store` (hora de llegada en [from, to)), con el
 * mensaje completo. Para auditar una ventana en la que el destino del webhook no persistió.
 */
app.get('/api/admin/message-store', auth('lectura'), (req, res) => {
    try {
        const parse = (v) => {
            if (v == null || v === '') return NaN
            return /^\d+$/.test(String(v)) ? Number(v) : Date.parse(String(v))
        }
        const fromMs = parse(req.query.from)
        const toMs = parse(req.query.to)
        if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || toMs <= fromMs) {
            return res.status(400).json({ error: 'from y to son obligatorios (ISO o ms) y to > from' })
        }
        const limit = Math.min(Math.max(Number(req.query.limit) || 5000, 1), 20000)
        const orgId = typeof req.query.orgId === 'string' && req.query.orgId ? req.query.orgId : null
        const messages = listStoredMessages({ orgId, fromMs, toMs, limit })
        res.json({ count: messages.length, messages })
    } catch (error) {
        console.error('[/api/admin/message-store] Error:', error.message)
        res.status(500).json({ error: error.message })
    }
})

/**
 * POST /api/admin/replay  { items: [{ orgId, messageId }], dryRun?: boolean }
 *
 * Reenvía al SAAS mensajes de `message_store` que no llegaron a persistirse. Lista explícita de ids (nada de
 * "toda la ventana"), tope de 200, de a uno con pausa. `dryRun` es true salvo que se mande `false`: solo
 * dice qué encontraría. El SAAS guarda cada mensaje sin contestar (payload `replay`) y es idempotente por
 * (org, messageId), así que correrlo dos veces no duplica.
 */
app.post('/api/admin/replay', auth('config'), async (req, res) => {
    try {
        const items = req.body?.items
        const dryRun = req.body?.dryRun !== false
        if (!Array.isArray(items) || items.length === 0 || items.length > 200) {
            return res.status(400).json({ error: 'items: lista de 1 a 200 { orgId, messageId }' })
        }
        const results = []
        for (const it of items) {
            const { orgId, messageId } = it ?? {}
            if (typeof orgId !== 'string' || typeof messageId !== 'string') {
                results.push({ orgId, messageId, estado: 'item_invalido' })
                continue
            }
            const msg = getStoredWaMessage(orgId, messageId)
            if (!msg) {
                results.push({ orgId, messageId, estado: 'no_esta_en_el_store' })
                continue
            }
            if (dryRun) {
                results.push({ orgId, messageId, estado: 'dry_run', conectado: Boolean(getSession(orgId)?.sock) })
                continue
            }
            const r = await replayStoredMessage(orgId, msg)
            const kind = r.body?.kind ?? null
            results.push({
                orgId,
                messageId,
                estado: r.ok && kind !== 'error' ? 'enviado' : 'fallo',
                motivo: r.motivo ?? (kind === 'error' ? r.body?.message : null),
                kind,
            })
            await new Promise((r2) => setTimeout(r2, 1000))
        }
        res.json({ dryRun, count: results.length, results })
    } catch (error) {
        console.error('[/api/admin/replay] Error:', error.message)
        res.status(500).json({ error: error.message })
    }
})

/**
 * POST /send-batch
 *
 * Body:
 *   orgId       string   — organization id
 *   callbackUrl string?  — called when all messages finish (receives results[])
 *   messages    array    — each item:
 *     phone     string   — recipient
 *     message   string?  — text body
 *     document  object?  — { base64, fileName, mimetype } → compound if message also present
 *     image     object?  — { base64, mimetype }
 *     video     object?  — { base64, mimetype, gifPlayback? }
 *     audio     object?  — { base64, mimetype }
 *     sticker   object?  — { base64, mimetype }
 *     metadata  object?  — opaque JSON returned as-is in the callback per message
 */
app.post('/send-batch', auth('envio'), async (req, res) => {
    try {
        const { orgId, messages, callbackUrl = null } = req.body
        if (!orgId || !Array.isArray(messages) || messages.length === 0) {
            return res.status(400).json({ error: 'Missing orgId or messages array' })
        }

        const session = getSession(orgId)
        if (!session) {
            return res.status(503).json({ error: 'No session. Call /api/connect first.' })
        }

        // Antes de crear el batch: un ítem que no se encola dejaría el batch sin completar nunca.
        const invalido = validarItemsBatch(messages)
        if (invalido) return res.status(400).json({ error: `Invalid messages: ${invalido}` })

        const batchId = createBatch(orgId, messages.length, callbackUrl)

        for (const m of messages) {
            const base = { orgId, phone: m.phone, batchId, metadata: m.metadata ?? null }

            if (m.message && m.document) {
                // compound: text + document as one atomic unit
                enqueueCompound({
                    ...base,
                    message: m.message,
                    file: m.document.base64,
                    fileName: m.document.fileName,
                    mimetype: m.document.mimetype,
                })
            } else if (m.document) {
                enqueueDocument({
                    ...base,
                    file: m.document.base64,
                    fileName: m.document.fileName,
                    mimetype: m.document.mimetype,
                })
            } else if (m.image) {
                enqueueImage({
                    ...base,
                    file: m.image.base64,
                    mimetype: m.image.mimetype,
                    caption: m.message,
                })
            } else if (m.video) {
                enqueueVideo({
                    ...base,
                    file: m.video.base64,
                    mimetype: m.video.mimetype,
                    caption: m.message,
                    gifPlayback: m.video.gifPlayback === true,
                })
            } else if (m.audio) {
                enqueueAudio({
                    ...base,
                    file: m.audio.base64,
                    mimetype: m.audio.mimetype,
                })
            } else if (m.sticker) {
                enqueueSticker({
                    ...base,
                    file: m.sticker.base64,
                    mimetype: m.sticker.mimetype,
                })
            } else if (m.message) {
                enqueueText({ ...base, message: m.message, quotedMessageId: m.quotedMessageId ?? null })
            }
        }

        res.status(202).json({ status: 'queued', batchId, queued: messages.length })
    } catch (error) {
        console.error(`[/send-batch] Error:`, error.message)
        res.status(500).json({ error: error.message })
    }
})

// GET /api/job/:jobId?orgId=<...> -> { status, error, messageId }
app.get('/api/job/:jobId', auth('lectura'), (req, res) => {
    const jobId = Number(req.params.jobId)
    const orgId = String(req.query.orgId || '')
    if (!Number.isInteger(jobId) || jobId <= 0 || !orgId) {
        return res.status(400).json({ error: 'Missing or invalid jobId/orgId' })
    }
    const job = getJobStatus(orgId, jobId)
    if (!job) return res.status(404).json({ error: 'Job not found' })
    res.json(job)
})

app.get('/api/batch/:batchId', auth('lectura'), (req, res) => {
    const batch = getBatch(req.params.batchId)
    if (!batch) return res.status(404).json({ error: 'Batch not found' })
    res.json(batch)
})

// GET /profile-picture?orgId=<...>&jid=<urlencoded_jid>[&force=1]
//
// Devuelve `{ url, setAt }`. La app la llama para refrescar la foto on-demand
// cuando el usuario aprieta "Actualizar foto" (con `force=1`) o cuando todavía
// no tiene la URL en cache local. Sirve siempre desde el caché del bot salvo
// que `force=1` o que el TTL haya expirado.
app.get('/profile-picture', auth('consulta-wa'), async (req, res) => {
    try {
        const { orgId, jid } = req.query
        const force = req.query.force === '1' || req.query.force === 'true'

        if (!orgId || typeof orgId !== 'string') {
            return res.status(400).json({ error: 'Missing orgId' })
        }
        if (!jid || typeof jid !== 'string') {
            return res.status(400).json({ error: 'Missing jid' })
        }
        if (!/@(g\.us|s\.whatsapp\.net|lid)$/.test(jid)) {
            return res.status(400).json({ error: 'Invalid jid format' })
        }

        const session = getSession(orgId)
        if (!session || !session.sock || !session.isConnected) {
            return res.status(502).json({ error: 'Baileys not connected for this orgId' })
        }

        const pic = await getProfilePictureCached(orgId, session.sock, jid, { force })
        return res.status(200).json({ url: pic.url, setAt: pic.setAt })
    } catch (err) {
        const statusCode = err?.output?.statusCode ?? err?.status ?? null
        if (statusCode === 429) {
            // WhatsApp no dice cuánto esperar: un minuto, como el resto de las consultas a WhatsApp.
            res.set('Retry-After', '60')
            return res.status(429).json({ error: 'WhatsApp rate limit' })
        }
        console.error(`[/profile-picture] Error:`, err?.message ?? err)
        return res.status(500).json({ error: err?.message ?? 'Internal error' })
    }
})

// GET /group-participants?orgId=<uuid>&jid=<jid>
//
// Devuelve la lista de JIDs de los participantes del grupo.
// Usa el caché de groupMetadata (TTL 5 min); solo llama a Baileys si expiró.
app.get('/group-participants', auth('consulta-wa'), async (req, res) => {
    try {
        const { orgId, jid } = req.query
        if (!orgId || !jid) {
            return res.status(400).json({ error: 'Missing orgId or jid' })
        }
        if (!jid.endsWith('@g.us')) {
            return res.status(400).json({ error: 'jid must end with @g.us' })
        }

        const session = getSession(orgId)
        if (!session || !session.sock || !session.isConnected) {
            return res.status(503).json({ error: 'Baileys not connected for this orgId' })
        }

        let cached = getGroupMeta(orgId, jid)
        if (!cached) {
            const meta = await session.sock.groupMetadata(jid)
            const subject = meta?.subject ?? null
            const participants = meta?.participants?.map((p) => p.id) ?? null
            setGroupMeta(orgId, jid, { subject, participants })
            cached = { subject, participants }
        }

        return res.status(200).json({ jid, participants: cached.participants ?? [] })
    } catch (err) {
        console.error(`[/group-participants] Error:`, err?.message ?? err)
        return res.status(500).json({ error: err?.message ?? 'Internal error' })
    }
})

// GET /groups?orgId=<uuid>
//
// Devuelve TODOS los grupos en los que está la sesión, con su nombre.
//
// Es lo que necesita un panel para que el usuario ELIJA un grupo de una lista.
// El JID ('120363…@g.us') no se puede tipear ni copiar: WhatsApp no lo muestra
// en ninguna pantalla de la app. Sin esto, la única forma de descubrir un grupo
// era esperar a que alguien escribiera en él y verlo llegar por el webhook de
// entrada — que además hay que tener configurado por orgId, así que para una
// org sin webhook la lista quedaba vacía para siempre.
//
// Distinto de /group-participants, que responde por UN grupo que ya conocés.
app.get('/groups', auth('consulta-wa'), async (req, res) => {
    try {
        const { orgId } = req.query
        if (!orgId) {
            return res.status(400).json({ error: 'Missing orgId' })
        }

        const session = getSession(orgId)
        if (!session || !session.sock || !session.isConnected) {
            return res.status(503).json({ error: 'Baileys not connected for this orgId' })
        }

        const metas = await session.sock.groupFetchAllParticipating()

        const groups = Object.values(metas ?? {})
            .filter((meta) => meta?.id)
            .map((meta) => {
                // De paso alimenta el caché de /group-participants: esta llamada
                // ya trajo la metadata completa, y volver a pedírsela a WhatsApp
                // grupo por grupo sería pagar dos veces lo mismo.
                setGroupMeta(orgId, meta.id, {
                    subject: meta.subject ?? null,
                    participants: meta.participants?.map((p) => p.id) ?? null
                })
                return {
                    jid: meta.id,
                    subject: meta.subject ?? null,
                    participants: meta.participants?.length ?? 0
                }
            })
            // Por nombre: el panel la muestra tal cual, y sin orden hay que
            // leerla entera para encontrar uno.
            .sort((a, b) => (a.subject ?? '').localeCompare(b.subject ?? '', 'es'))

        return res.status(200).json({ groups })
    } catch (err) {
        console.error(`[/groups] Error:`, err?.message ?? err)
        return res.status(500).json({ error: err?.message ?? 'Internal error' })
    }
})

// Página para vincular un número con QR o código desde el navegador. No trae secretos: pide el API_TOKEN
// y llama a /api/connect, /api/status y /api/pair (ver lib/pagina-vincular.js).
app.get('/vincular', servirPaginaVincular)

// MCP de solo lectura sobre message_store (lib/mcp.js). Token propio (MCP_TOKEN) y solo las sesiones de
// MCP_ORG_IDS; sin esas dos variables responde 404.
// El MCP usa la sesión solo para leer: el número de un @lid (store local de Baileys) y los títulos de grupos.
setProveedorSesionMcp(getSession)
// enviar_mensaje y enviar_archivo (solo sesiones habilitadas, ver lib/mcp-envio.js) salen por la cola, con la
// pausa anti-baneo.
// enviar_archivo usa la misma cola: cada tipo va por su enqueue, como /send-image, /send-video, etc.
setColaEnvio({ encolar: enqueueText, estado: getJobStatus, encolarArchivo: enqueueArchivoMcp })
montarMcp(app)

app.get('/health', (_req, res) => {
    const sessions = Array.from(getAllSessions().entries()).map(([orgId, s]) => ({
        orgId,
        connected: s.isConnected
    }))
    res.status(200).json({ status: 'ok', sessions })
})

// ── Inbound webhooks: gestión de configuración por orgId ──────────────────────
//
// POST   /api/inbound-webhooks            → crear o actualizar
// GET    /api/inbound-webhooks/:orgId     → leer (sin exponer secret completo)
// DELETE /api/inbound-webhooks/:orgId     → eliminar
//
// Una org sin fila acá tiene el comportamiento previo: los mensajes entrantes
// solo se guardan en message_store y nadie los consume.

app.post('/api/inbound-webhooks', auth('config'), (req, res) => {
    try {
        const { orgId, url, secret, enabled = true } = req.body
        if (!orgId || !url || !secret) {
            return res.status(400).json({ error: 'Missing orgId, url, or secret' })
        }
        if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) {
            return res.status(400).json({ error: 'Invalid url (must start with http:// or https://)' })
        }
        if (typeof secret !== 'string' || secret.length < 16) {
            return res.status(400).json({ error: 'Invalid secret (min 16 chars)' })
        }
        upsertInboundWebhook({ orgId, url, secret, enabled: enabled ? 1 : 0 })
        res.status(200).json({ ok: true })
    } catch (e) {
        console.error('[/api/inbound-webhooks POST] Error:', e.message)
        res.status(500).json({ error: e.message })
    }
})

app.get('/api/inbound-webhooks/:orgId', auth('lectura'), (req, res) => {
    try {
        const wh = getInboundWebhook(req.params.orgId)
        if (!wh) return res.status(404).json({ error: 'Not found' })
        res.status(200).json({
            orgId: wh.org_id,
            url: wh.url,
            enabled: wh.enabled === 1,
            // No devolvemos el secret completo: solo confirmamos formato/longitud.
            secretMasked: wh.secret ? `***${wh.secret.slice(-4)}` : null,
        })
    } catch (e) {
        console.error('[/api/inbound-webhooks GET] Error:', e.message)
        res.status(500).json({ error: e.message })
    }
})

app.delete('/api/inbound-webhooks/:orgId', auth('config'), (req, res) => {
    try {
        deleteInboundWebhook(req.params.orgId)
        res.status(200).json({ ok: true })
    } catch (e) {
        console.error('[/api/inbound-webhooks DELETE] Error:', e.message)
        res.status(500).json({ error: e.message })
    }
})

// ── Rutas del webhook omnichannel: registro por la app dueña de la sesión ─────
//
// PUT /api/org-inbound-routes/:orgId  body { url, secret } → registra a dónde
//     van los mensajes entrantes de esa sesión. Lo llama KuSystem al vincular la
//     línea de un tenant: sin esto hay que sumar la org a ORG_INBOUND_ROUTES a
//     mano, y una org que nadie sumó no falla, pierde mensajes en silencio.
// GET /api/org-inbound-routes/:orgId  → a dónde va hoy y por qué (nunca el secret).
//
// ORG_INBOUND_ROUTES sigue mandando: si la org está ahí, la registrada no rige.

app.put('/api/org-inbound-routes/:orgId', auth('config'), (req, res) => {
    try {
        const { orgId } = req.params
        if (!esOrgIdRegistrable(orgId)) return res.status(400).json({ error: 'Invalid orgId' })

        const ruta = validarRutaInbound(req.body)
        if (!ruta.ok) return res.status(400).json({ error: ruta.error })

        const antes = describeInboundRoute(orgId)
        upsertOrgInboundRoute({ orgId, url: ruta.url, secret: ruta.secret })
        // Lo que rige ahora, leído de la misma decisión que usa la entrega: si la
        // org está en ORG_INBOUND_ROUTES, la registrada se guarda pero no rige.
        const despues = describeInboundRoute(orgId)

        // Qué destino había y cuál hay ahora: una org que cambia de destino por un
        // orgId equivocado del cliente tiene que quedar a la vista.
        console.log(
            `[org-inbound] ruta registrada ${orgId}: ${antes.source} (${antes.host ?? '-'}) → ${despues.source} (${despues.host})`
        )
        if (despues.source === 'env') {
            console.warn(`[org-inbound] ${orgId} también está en ORG_INBOUND_ROUTES: la registrada no rige`)
        }
        res.status(200).json({ ok: true, effective: despues.source, previous: antes.source })
    } catch (e) {
        console.error('[/api/org-inbound-routes PUT] Error:', e.message)
        res.status(500).json({ error: e.message })
    }
})

app.get('/api/org-inbound-routes/:orgId', auth('lectura'), (req, res) => {
    try {
        const { orgId } = req.params
        if (!esOrgIdRegistrable(orgId)) return res.status(400).json({ error: 'Invalid orgId' })
        res.status(200).json({ orgId, ...describeInboundRoute(orgId) })
    } catch (e) {
        console.error('[/api/org-inbound-routes GET] Error:', e.message)
        res.status(500).json({ error: e.message })
    }
})

// ── Mudanza de una sesión a otro bot, sin desvincular el número ──────────────
//
// release (origen) → copiar la carpeta released_<orgId>_<ts> como auth_info_baileys_<orgId> → load (destino)
// → export (origen) → import (destino). Nada de esto corre solo: lo llama el operador, sesión por sesión.
// Nunca hay dos bots con la sesión activa: release cierra antes de que el otro cargue.

const STATUS_POR_CODIGO = { NO_SESSION: 404, NOT_CONNECTED: 409, NO_AUTH: 404, ALREADY_LOADED: 409, BUSY: 409, RENAME_FAILED: 500 }
// El mismo criterio que getAuthPath (lib/whatsapp.js): sin `/` ni `..`, el orgId arma rutas de disco.
const ORG_ID_SESION = /^[A-Za-z0-9_-]{1,64}$/
const orgIdDelBody = (req) => (typeof req.body?.orgId === 'string' ? req.body.orgId : '')
const responderErrorSesion = (res, ruta, orgId, e) => {
    const status = STATUS_POR_CODIGO[e.code] ?? 500
    console.error(`[${ruta} ${orgId}] ${e.message}`)
    res.status(status).json({ code: e.code ?? 'ERROR', error: e.message })
}

app.post('/api/session/release', auth('sesion'), async (req, res) => {
    const orgId = orgIdDelBody(req)
    if (!ORG_ID_SESION.test(orgId)) return res.status(400).json({ error: 'Invalid orgId' })
    try {
        res.status(200).json({ ok: true, ...(await releaseSession(orgId)) })
    } catch (e) {
        responderErrorSesion(res, '/api/session/release', orgId, e)
    }
})

// Lleva el secret de la ruta registrada: va solo en esta respuesta, nunca al log. La cola sale por páginas
// (`?after=<nextAfter>`): cada envío puede traer un archivo entero y el contenedor tiene 512 MB.
// `routeSource` avisa si la ruta de la org sale de ORG_INBOUND_ROUTES: esa no viaja, hay que cargarla en el
// env del otro bot o la org cae al destino por defecto.
app.get('/api/session/export/:orgId', auth('lectura'), (req, res) => {
    const { orgId } = req.params
    if (!ORG_ID_SESION.test(orgId)) return res.status(400).json({ error: 'Invalid orgId' })
    const after = Number.parseInt(req.query.after ?? '0', 10)
    const limit = Number.parseInt(req.query.limit ?? String(EXPORT_PAGE_MAX), 10)
    if (!Number.isInteger(after) || after < 0 || !Number.isInteger(limit) || limit < 1) {
        return res.status(400).json({ error: 'Invalid after/limit' })
    }
    try {
        res.set('Cache-Control', 'no-store')
        res.status(200).json({ ...exportSessionData(orgId, { after, limit }), routeSource: describeInboundRoute(orgId).source })
    } catch (e) {
        console.error(`[/api/session/export ${orgId}] ${e.message}`)
        res.status(500).json({ error: 'No se pudo leer la base' })
    }
})

app.post('/api/session/import', auth('config'), (req, res) => {
    const orgId = orgIdDelBody(req)
    if (!ORG_ID_SESION.test(orgId)) return res.status(400).json({ error: 'Invalid orgId' })
    try {
        // Primero load: una cola importada sin la sesión conectada la quemaría el primer worker que arranque
        // (4 reintentos sin socket y `failed`).
        if (!getSession(orgId)?.isConnected) {
            return res.status(409).json({ code: 'NOT_CONNECTED', error: 'Cargá y conectá la sesión (POST /api/session/load) antes del import.' })
        }
        const r = importSessionData(orgId, req.body.data)
        if (!r.ok) return res.status(r.status).json({ error: r.error })
        kickOrgQueue(orgId)
        console.log(`[/api/session/import ${orgId}] ruta=${r.route} settings=${r.settings} envíos=${r.queued} repetidos=${r.skipped}`)
        res.status(200).json(r)
    } catch (e) {
        console.error(`[/api/session/import ${orgId}] ${e.message}`)
        res.status(500).json({ error: 'No se pudo escribir la base' })
    }
})

app.post('/api/session/load', auth('sesion'), async (req, res) => {
    const orgId = orgIdDelBody(req)
    if (!ORG_ID_SESION.test(orgId)) return res.status(400).json({ error: 'Invalid orgId' })
    try {
        const { connected } = await loadSession(orgId)
        res.status(200).json({ ok: true, connected })
    } catch (e) {
        responderErrorSesion(res, '/api/session/load', orgId, e)
    }
})

app.post('/logout', auth('sesion'), async (req, res) => {
    try {
        const { orgId } = req.body
        if (!orgId) return res.status(400).json({ error: 'Missing orgId' })

        await logoutSession(orgId)
        console.log(`[WA - ${orgId}] Logged out via API.`)
        res.status(200).json({ success: true, message: 'Logged out.' })
    } catch (error) {
        console.error(`[/logout] Error:`, error.message)
        res.status(error.code === 'BUSY' ? 409 : 500).json({ error: error.message })
    }
})

// Un body JSON roto no se cita ni en el log ni en la respuesta: body-parser copia
// un pedazo del texto en el mensaje de error, y en PUT /api/org-inbound-routes
// ese texto trae un secret (un curl con $SECRET sin comillas alcanza).
app.use((err, req, res, next) => {
    if (err?.type === 'entity.parse.failed') {
        console.warn(`[http] ${req.method} ${req.path}: body JSON inválido`)
        return res.status(400).json({ error: 'Invalid JSON body' })
    }
    next(err)
})

// En el contenedor node es PID 1: sin listener propio el kernel descarta el SIGTERM y Render espera hasta el SIGKILL (~30 s más de 502 en cada deploy).
for (const signal of ['SIGTERM', 'SIGINT']) {
    process.once(signal, () => {
        console.log(`[Server] ${signal}: saliendo`)
        process.exit(0)
    })
}

app.listen(PORT, () => {
    console.log(`[Server] WhatsApp API running on port ${PORT} (arranque ${process.uptime().toFixed(1)}s)`)
    loadExistingSessions()
    resumeAllWorkers()
    startPayloadPurge()
    startMemoryMonitor()
    arrancarAvisos(getSession)
    arrancarComprobantes()
})
