// Adjuntos para el MCP de solo lectura (lib/mcp.js): fotos, stickers, miniaturas de video, documentos de
// texto y transcripción de notas de voz.
//
// El bot no descarga el media de las sesiones privadas (no hay webhook que lo suba): en el store queda el
// mensaje de Baileys con la URL cifrada y la clave. Acá se baja a pedido, del CDN de WhatsApp, cuando el
// asistente lo pide con `ver_adjunto`. Es una lectura: no se le manda nada a WhatsApp ni al contacto, y no se
// usa `reuploadRequest` (le pediría al teléfono que vuelva a subir el archivo). Si el CDN ya no lo tiene, se
// dice eso.
//
// Transcripción (opcional, apagada por defecto): un servicio con la API de transcripción de OpenAI
// (`POST <url>/audio/transcriptions`), que también ofrece Groq. Se prende con TRANSCRIPCION_API_URL y
// TRANSCRIPCION_API_KEY; sin las dos, el audio se informa como "sin transcribir". Lo transcripto se guarda
// en `mcp_transcripciones` (7 días, como el store) para no pagar dos veces el mismo audio.

import { downloadMediaMessage } from '@whiskeysockets/baileys'
import pino from 'pino'
import { db, now } from './db.js'

const TTL_MS = 7 * 24 * 60 * 60 * 1000
export const MAX_IMAGEN_BYTES = 4 * 1024 * 1024
export const MAX_AUDIO_BYTES = 20 * 1024 * 1024
export const MAX_DOC_TEXTO_BYTES = 1024 * 1024
const MAX_DOC_TEXTO_CHARS = 30000

db.exec(`
CREATE TABLE IF NOT EXISTS mcp_transcripciones (
    org_id     TEXT    NOT NULL,
    message_id TEXT    NOT NULL,
    texto      TEXT    NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (org_id, message_id)
);
`)

const getTransStmt = db.prepare(`SELECT texto FROM mcp_transcripciones WHERE org_id = ? AND message_id = ?`)
const putTransStmt = db.prepare(`
    INSERT OR REPLACE INTO mcp_transcripciones (org_id, message_id, texto, created_at) VALUES (?, ?, ?, ?)
`)
const limpiarTransStmt = db.prepare(`DELETE FROM mcp_transcripciones WHERE created_at < ?`)

setInterval(() => {
    try {
        limpiarTransStmt.run(now() - TTL_MS)
    } catch (e) {
        console.error('[mcp-adjuntos] limpieza:', e.message)
    }
}, 60 * 60 * 1000).unref()

export function transcripcionGuardada(orgId, messageId) {
    try {
        return getTransStmt.get(orgId, messageId)?.texto ?? null
    } catch {
        return null
    }
}

export function transcripcionHabilitada() {
    return Boolean(process.env.TRANSCRIPCION_API_URL && process.env.TRANSCRIPCION_API_KEY)
}

// ── Dependencias (los tests las reemplazan) ─────────────────────────────────────

class ArchivoGrande extends Error {}

/** Baja el media de un mensaje a un Buffer, cortando si pasa `max` bytes. */
async function descargarReal(message, max) {
    const stream = await downloadMediaMessage({ message }, 'stream', {}, { logger: pino({ level: 'silent' }) })
    const partes = []
    let total = 0
    for await (const parte of stream) {
        total += parte.length
        if (total > max) {
            stream.destroy?.()
            throw new ArchivoGrande(`más de ${Math.round(max / 1024 / 1024)} MB`)
        }
        partes.push(parte)
    }
    return Buffer.concat(partes)
}

async function transcribirReal(buffer, mimeType, nombre) {
    const base = process.env.TRANSCRIPCION_API_URL.replace(/\/+$/, '')
    const form = new FormData()
    form.append('file', new Blob([buffer], { type: mimeType || 'audio/ogg' }), nombre)
    form.append('model', process.env.TRANSCRIPCION_MODELO || 'whisper-large-v3-turbo')
    if (process.env.TRANSCRIPCION_IDIOMA !== '') form.append('language', process.env.TRANSCRIPCION_IDIOMA || 'es')
    form.append('response_format', 'json')
    const r = await fetch(`${base}/audio/transcriptions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${process.env.TRANSCRIPCION_API_KEY}` },
        body: form,
        signal: AbortSignal.timeout(90_000),
    })
    if (!r.ok) {
        // Sin el cuerpo: puede repetir datos del pedido. El código alcanza para diagnosticar.
        throw new Error(`el servicio de transcripción respondió ${r.status}`)
    }
    const json = await r.json()
    return typeof json?.text === 'string' ? json.text.trim() : ''
}

const depsReales = { descargar: descargarReal, transcribir: transcribirReal }
let deps = depsReales

/** Pisa la descarga y la transcripción en los tests. Sin argumentos restaura las reales. */
export function __setDepsAdjuntosParaTests(otras = null) {
    deps = otras ? { ...depsReales, ...otras } : depsReales
}

// ── Qué hay en el mensaje ──────────────────────────────────────────────────────

const ENVOLTORIOS = [
    'ephemeralMessage',
    'viewOnceMessage',
    'viewOnceMessageV2',
    'viewOnceMessageV2Extension',
    'documentWithCaptionMessage',
    'editedMessage',
    // Una foto o video de un álbum llega envuelta así; las otras dos, en menciones de grupo y stickers animados.
    'associatedChildMessage',
    'groupMentionedMessage',
    'lottieStickerMessage',
    'botInvokeMessage',
]

export function desenvolver(message) {
    let m = message
    for (let i = 0; i < 5 && m; i++) {
        const clave = ENVOLTORIOS.find((k) => m[k]?.message)
        if (!clave) break
        m = m[clave].message
    }
    return m
}

const TIPOS_MEDIA = ['imageMessage', 'stickerMessage', 'videoMessage', 'audioMessage', 'documentMessage', 'ptvMessage']

/** `{ clave, media }` del primer media del mensaje (ya desenvuelto), o null. */
export function mediaDe(message) {
    const m = desenvolver(message)
    if (!m || typeof m !== 'object') return null
    for (const clave of TIPOS_MEDIA) if (m[clave]) return { clave, media: m[clave] }
    return null
}

const num = (v) => {
    const n = Number(v)
    return Number.isFinite(n) && n > 0 ? n : null
}

/** Datos del adjunto para mostrar en leer_chat (sin bajar nada). null si el mensaje no trae media. */
export function infoAdjunto(message) {
    const d = mediaDe(message)
    if (!d) return null
    const { media } = d
    const info = {
        mimeType: typeof media.mimetype === 'string' ? media.mimetype.split(';')[0].trim() : null,
        bytes: num(media.fileLength),
    }
    if (typeof media.fileName === 'string' && media.fileName.trim()) info.nombreArchivo = media.fileName.trim()
    if (num(media.pageCount)) info.paginas = num(media.pageCount)
    if (num(media.seconds)) info.segundos = num(media.seconds)
    return info
}

const MIME_IMAGEN = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif'])

function esTextoPlano(mime, nombre) {
    if (mime && (mime.startsWith('text/') || ['application/json', 'application/xml', 'application/csv'].includes(mime))) return true
    return /\.(txt|csv|json|xml|md|log|tsv)$/i.test(nombre ?? '')
}

function base64(v) {
    if (typeof v === 'string' && v) return v
    if (Buffer.isBuffer(v) || v instanceof Uint8Array) return Buffer.from(v).toString('base64')
    return null
}

function aviso(err) {
    if (err instanceof ArchivoGrande) return `El archivo es muy grande para mostrarlo (${err.message}).`
    const msg = String(err?.message ?? err ?? '')
    if (/\b(404|410)\b|gone|not found/i.test(msg)) return 'WhatsApp ya no tiene el archivo en su servidor.'
    return 'No pude bajar el archivo de WhatsApp.'
}

/**
 * Lo que el MCP devuelve para un adjunto: una lista de contenidos MCP (`text` e `image`).
 * `fila` es `{ orgId, messageId, message }`.
 */
export async function contenidoAdjunto({ orgId, messageId, message }) {
    const d = mediaDe(message)
    if (!d) return [{ type: 'text', text: 'Ese mensaje no tiene un adjunto (foto, audio, video, documento o sticker).' }]
    const { clave, media } = d
    const info = infoAdjunto(message)
    const mime = info.mimeType
    const cabecera = (extra) => ({ type: 'text', text: JSON.stringify({ id: messageId, ...info, ...extra }, null, 1) })

    // Fotos, stickers y documentos que son una imagen: se ven.
    if (clave === 'imageMessage' || clave === 'stickerMessage' || (clave === 'documentMessage' && MIME_IMAGEN.has(mime))) {
        const tipo = clave === 'stickerMessage' ? 'sticker' : 'imagen'
        if (info.bytes && info.bytes > MAX_IMAGEN_BYTES) return miniatura(media, cabecera, tipo, 'la imagen original es muy grande')
        try {
            const buf = await deps.descargar(message, MAX_IMAGEN_BYTES)
            const mimeFinal = MIME_IMAGEN.has(mime) ? mime : clave === 'stickerMessage' ? 'image/webp' : 'image/jpeg'
            return [cabecera({ tipo, pie: media.caption || undefined }), { type: 'image', data: buf.toString('base64'), mimeType: mimeFinal }]
        } catch (err) {
            return miniatura(media, cabecera, tipo, aviso(err))
        }
    }

    // Videos: no se bajan (pesan); va la miniatura que viene en el mensaje.
    if (clave === 'videoMessage' || clave === 'ptvMessage') {
        return miniatura(media, cabecera, media.gifPlayback ? 'gif' : 'video', 'Del video solo se muestra la miniatura.')
    }

    if (clave === 'audioMessage') return [await audio({ orgId, messageId, message, media, cabecera })]

    // Documentos: el texto si es un archivo de texto simple; si no, solo los datos.
    if (esTextoPlano(mime, info.nombreArchivo)) {
        if (info.bytes && info.bytes > MAX_DOC_TEXTO_BYTES) return [cabecera({ tipo: 'documento', nota: 'Es muy largo para mostrar el texto.' })]
        try {
            const buf = await deps.descargar(message, MAX_DOC_TEXTO_BYTES)
            let texto = buf.toString('utf8')
            if (texto.length > MAX_DOC_TEXTO_CHARS) texto = `${texto.slice(0, MAX_DOC_TEXTO_CHARS)}\n… (recortado)`
            return [cabecera({ tipo: 'documento' }), { type: 'text', text: texto }]
        } catch (err) {
            return [cabecera({ tipo: 'documento', nota: aviso(err) })]
        }
    }
    const thumb = base64(media.jpegThumbnail)
    const salida = [cabecera({ tipo: 'documento', nota: 'Solo se muestran los datos del archivo; el contenido no se lee para este formato.' })]
    if (thumb) salida.push({ type: 'image', data: thumb, mimeType: 'image/jpeg' })
    return salida
}

function miniatura(media, cabecera, tipo, nota) {
    const thumb = base64(media.jpegThumbnail)
    if (!thumb) return [cabecera({ tipo, pie: media.caption || undefined, nota: `${nota} No hay miniatura.` })]
    return [
        cabecera({ tipo, pie: media.caption || undefined, nota: `${nota} Va la miniatura (baja resolución).` }),
        { type: 'image', data: thumb, mimeType: 'image/jpeg' },
    ]
}

async function audio({ orgId, messageId, message, media, cabecera }) {
    const tipo = media.ptt ? 'nota de voz' : 'audio'
    const guardada = transcripcionGuardada(orgId, messageId)
    if (guardada != null) return cabecera({ tipo, transcripcion: guardada })
    if (!transcripcionHabilitada()) {
        return cabecera({ tipo, nota: 'La transcripción no está configurada en el bot (TRANSCRIPCION_API_URL y TRANSCRIPCION_API_KEY).' })
    }
    const bytes = num(media.fileLength)
    if (bytes && bytes > MAX_AUDIO_BYTES) return cabecera({ tipo, nota: 'El audio es muy largo para transcribirlo.' })
    let buf
    try {
        buf = await deps.descargar(message, MAX_AUDIO_BYTES)
    } catch (err) {
        return cabecera({ tipo, nota: aviso(err) })
    }
    try {
        const mime = typeof media.mimetype === 'string' ? media.mimetype.split(';')[0].trim() : 'audio/ogg'
        const ext = mime.includes('mpeg') ? 'mp3' : mime.includes('mp4') || mime.includes('aac') ? 'm4a' : 'ogg'
        const texto = await deps.transcribir(buf, mime, `audio.${ext}`)
        putTransStmt.run(orgId, messageId, texto, now())
        return cabecera({ tipo, transcripcion: texto })
    } catch (err) {
        console.error(`[mcp-adjuntos ${orgId}] transcripción de ${messageId}: ${err?.message ?? err}`)
        return cabecera({ tipo, nota: 'No se pudo transcribir el audio.' })
    }
}
