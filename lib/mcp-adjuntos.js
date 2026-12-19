// Adjuntos para el MCP de solo lectura (lib/mcp.js): fotos, stickers, miniaturas de video, documentos
// (texto, Excel, Word, PowerPoint, OpenDocument y PDF), transcripción de notas de voz y el archivo original.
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
//
// Documentos de oficina y PDF: se leen en un proceso aparte con tope de memoria y tiempo (lib/documentos-proceso.js).
// Un texto largo se devuelve por partes (`parte`); lo leído queda unos minutos en memoria para no volver a
// bajarlo y leerlo al pedir la parte siguiente. `archivoAdjunto` devuelve el archivo original como recurso
// MCP (blob en base64), para que el cliente lo guarde y lo abra con sus herramientas.

import { createDecipheriv } from 'node:crypto'
import { DEFAULT_ORIGIN, getMediaKeys } from '@whiskeysockets/baileys'
import { db, now } from './db.js'
import { extraerTextoAislado, LecturaFallida } from './documentos-proceso.js'
import { decodificar } from './documentos.js'

const TTL_MS = 7 * 24 * 60 * 60 * 1000
export const MAX_IMAGEN_BYTES = 4 * 1024 * 1024
export const MAX_AUDIO_BYTES = 20 * 1024 * 1024
export const MAX_DOC_TEXTO_BYTES = 1024 * 1024
/** Tope de un documento de oficina o PDF para leerlo. */
export const MAX_DOC_BYTES = 10 * 1024 * 1024
/** Tope del archivo original que devuelve `archivoAdjunto`. */
export const MAX_DESCARGA_BYTES = 16 * 1024 * 1024
/** Caracteres por parte de un documento largo. */
export const PARTE_CHARS = 40000
const CACHE_TTL_MS = 15 * 60 * 1000
const CACHE_MAX = 5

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
class DescargaLenta extends Error {}
class HostAjeno extends Error {}
class SinOrigen extends Error {}

/** Tiempo máximo de una descarga del CDN, de punta a punta. */
export const DESCARGA_TIEMPO_MAX_MS = 60_000
const DEF_MEDIA_HOST = 'mmg.whatsapp.net'

/**
 * URL de la que Baileys bajaría el media (misma cuenta que `downloadContentFromMessage`: el host de `url`, o
 * el de WhatsApp por defecto, más `directPath`; si no hay `directPath`, la `url` entera). null si no hay de dónde.
 */
export function urlDeDescarga(media) {
    let host = DEF_MEDIA_HOST
    const url = typeof media?.url === 'string' && media.url ? media.url : null
    if (url) {
        try {
            host = new URL(url).host
        } catch {
            // Como Baileys: una url rota deja el host por defecto.
        }
    }
    if (typeof media?.directPath === 'string' && media.directPath) return `https://${host}${media.directPath}`
    return url
}

/**
 * La URL armada es https, de un host de whatsapp.net, sin puerto ni usuario. Se mira la URL final y no el
 * host suelto: el mensaje lo arma quien lo manda, y un `directPath` como ".otro.com/x" cambiaría el host.
 */
export function urlDeWhatsapp(url) {
    let u
    try {
        u = new URL(url)
    } catch {
        return false
    }
    const host = u.hostname.toLowerCase()
    return (
        u.protocol === 'https:' &&
        !u.port &&
        !u.username &&
        !u.password &&
        (host === 'whatsapp.net' || host.endsWith('.whatsapp.net'))
    )
}

/** La clave del media como Buffer (en el store puede quedar como string base64 o como Buffer serializado). */
function bufferDeClave(v) {
    if (typeof v === 'string') return Buffer.from(v.replace('data:;base64,', ''), 'base64')
    if (Buffer.isBuffer(v) || v instanceof Uint8Array) return Buffer.from(v)
    if (v && typeof v === 'object') {
        if (v.type === 'Buffer' && Array.isArray(v.data)) return Buffer.from(v.data)
        const valores = Object.values(v)
        if (valores.length && valores.every((n) => Number.isInteger(n))) return Buffer.from(valores)
    }
    return null
}

/**
 * Baja el media de un mensaje y lo descifra, cortando si pasa `max` bytes o `tiempoMs`. Solo de servidores de
 * WhatsApp (salvo `soloWhatsapp: false`, para los tests).
 *
 * No usa `downloadMediaMessage` de Baileys: ese hace `fetch(...).pipe(descifrado)` sin escuchar errores del
 * origen y sin forma de cortarlo, así que un archivo cortado a mitad terminaba en una excepción suelta
 * ("terminated") que tira el proceso. Acá el pedido va con AbortSignal y se lee con un reader propio; la clave
 * y la URL salen igual que en Baileys (getMediaKeys, host de `url` + `directPath`).
 */
export async function descargarConTope(message, max, { tiempoMs = DESCARGA_TIEMPO_MAX_MS, soloWhatsapp = true } = {}) {
    const d = mediaDe(message)
    if (!d) throw new Error('el mensaje no tiene media')
    const { clave, media } = d
    const url = urlDeDescarga(media)
    if (!url) throw new SinOrigen('el mensaje no trae de dónde bajar el archivo')
    if (soloWhatsapp && !urlDeWhatsapp(url)) throw new HostAjeno('el archivo no viene de un servidor de WhatsApp')
    const mediaKey = bufferDeClave(media.mediaKey)
    if (!mediaKey?.length) throw new Error('el mensaje no trae la clave del archivo')
    const { iv, cipherKey } = await getMediaKeys(mediaKey, clave.replace('Message', ''))

    const corte = new AbortController()
    const reloj = setTimeout(() => corte.abort(new DescargaLenta('tardó demasiado')), tiempoMs)
    try {
        let r
        try {
            r = await fetch(url, { headers: { Origin: DEFAULT_ORIGIN }, signal: corte.signal })
        } catch (err) {
            if (corte.signal.aborted) throw new DescargaLenta('tardó demasiado')
            throw err
        }
        if (!r.ok) {
            await r.body?.cancel().catch(() => {})
            throw new Error(`el servidor respondió ${r.status}`)
        }
        // Cifrado: el archivo, relleno hasta 16 bytes y 10 de firma al final. Se descifra a medida que llega
        // (guardando siempre los últimos 10 bytes sin descifrar, por si son la firma) para no tener el archivo
        // cifrado y el descifrado a la vez en memoria.
        const tope = max + 32
        const descifrador = createDecipheriv('aes-256-cbc', cipherKey, iv)
        const partes = []
        let plano = 0
        let total = 0
        let cola = Buffer.alloc(0)
        const lector = r.body.getReader()
        try {
            for (;;) {
                const { done, value } = await lector.read()
                if (done) break
                total += value.length
                if (total > tope) throw new ArchivoGrande(`más de ${Math.round(max / 1024 / 1024)} MB`)
                const junto = cola.length ? Buffer.concat([cola, value]) : Buffer.from(value)
                const listos = Math.max(0, junto.length - 10)
                const alineados = listos - (listos % 16)
                if (alineados > 0) {
                    const d = descifrador.update(junto.subarray(0, alineados))
                    plano += d.length
                    if (plano > max) throw new ArchivoGrande(`más de ${Math.round(max / 1024 / 1024)} MB`)
                    partes.push(d)
                }
                cola = Buffer.from(junto.subarray(alineados))
            }
        } catch (err) {
            await lector.cancel().catch(() => {})
            if (corte.signal.aborted && !(err instanceof ArchivoGrande)) throw new DescargaLenta('tardó demasiado')
            throw err
        }
        // Lo que queda: a lo sumo 15 bytes de cifrado sin alinear (no pasa en un archivo sano) y la firma.
        if (total < 26) throw new Error('el archivo bajado está vacío o dañado')
        partes.push(descifrador.final())
        const salida = Buffer.concat(partes)
        if (salida.length > max) throw new ArchivoGrande(`más de ${Math.round(max / 1024 / 1024)} MB`)
        return salida
    } finally {
        clearTimeout(reloj)
    }
}

const descargarReal = (message, max) => descargarConTope(message, max)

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

const depsReales = { descargar: descargarReal, transcribir: transcribirReal, extraer: extraerTextoAislado }
let deps = depsReales

/** Pisa la descarga y la transcripción en los tests. Sin argumentos restaura las reales. */
export function __setDepsAdjuntosParaTests(otras = null) {
    deps = otras ? { ...depsReales, ...otras } : depsReales
    leidos.clear()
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

const esHtml = (mime, nombre) => mime === 'text/html' || /\.html?$/i.test(nombre ?? '')

function esTextoPlano(mime, nombre) {
    if (mime && (mime.startsWith('text/') || ['application/json', 'application/xml', 'application/csv'].includes(mime))) return true
    return /\.(txt|csv|json|xml|md|log|tsv|html?)$/i.test(nombre ?? '')
}

const EXT_DOCUMENTO = /\.(xlsx|xlsm|xltx|ods|docx|docm|dotx|odt|pptx|pptm|ppsx|odp|pdf|xls|doc|ppt)$/i
const MIME_DOCUMENTO = new Set([
    'application/pdf',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'application/vnd.ms-excel.sheet.macroenabled.12',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    'application/vnd.oasis.opendocument.spreadsheet',
    'application/vnd.oasis.opendocument.text',
    'application/vnd.oasis.opendocument.presentation',
    'application/vnd.ms-excel',
    'application/msword',
    'application/vnd.ms-powerpoint',
])

/** Documento de oficina o PDF que vale la pena bajar para leer (el formato real se mira en el contenido). */
function esDocumentoLegible(mime, nombre) {
    if (EXT_DOCUMENTO.test(nombre ?? '')) return true
    if (mime && MIME_DOCUMENTO.has(mime.toLowerCase())) return true
    // Sin extensión y sin tipo útil: se prueba.
    return !/\.[a-z0-9]{1,5}$/i.test(nombre ?? '') && (!mime || mime === 'application/octet-stream')
}

/** Saca los bloques <script> y <style> con indexOf (lineal: esto corre en el proceso del bot). */
function sinScripts(html) {
    const bajo = html.toLowerCase()
    let salida = ''
    let i = 0
    const prox = { script: -2, style: -2 }
    for (;;) {
        for (const t of ['script', 'style']) if (prox[t] !== -1 && prox[t] < i) prox[t] = bajo.indexOf(`<${t}`, i)
        const cands = ['script', 'style'].filter((t) => prox[t] >= 0)
        if (!cands.length) return salida + html.slice(i)
        const t = cands.reduce((a, b) => (prox[a] <= prox[b] ? a : b))
        salida += `${html.slice(i, prox[t])} `
        const cierre = bajo.indexOf(`</${t}`, prox[t])
        if (cierre < 0) return salida
        const gt = bajo.indexOf('>', cierre)
        if (gt < 0) return salida
        i = gt + 1
    }
}

function textoDeHtml(html) {
    // Expresiones sin retroceso sobre el texto entero: `[^<>]` no deja que un "<" sin cerrar recorra todo.
    return decodificar(
        sinScripts(html)
            .replace(/<br\s{0,20}\/?>|<\/(?:p|div|li|tr|h[1-6])\s{0,20}>/gi, '\n')
            .replace(/<[^<>]*>/g, ' '),
    )
        .split('\n')
        .map((l) => l.replace(/\s+/g, ' ').trim())
        .filter(Boolean)
        .join('\n')
}

/**
 * Fila de a uno con tope de espera: `turno(fn, siLleno)` corre `fn` cuando le toca, o devuelve `siLleno()` si
 * ya hay `maxEspera` esperando. Cada pedido que espera ya retiene memoria (o la va a retener al bajar).
 */
function enFila(maxEspera) {
    let cola = Promise.resolve()
    let esperando = 0
    return (fn, siLleno) => {
        if (esperando >= maxEspera) return Promise.resolve(siLleno())
        esperando++
        const turno = cola.then(() => {
            esperando--
            return fn()
        })
        cola = turno.catch(() => {})
        return turno
    }
}

// Los documentos que hay que bajar y leer, de a uno (la descarga de hasta 10 MB también ocupa memoria).
const turnoDocumento = enFila(3)

// ── Lo ya leído (para pedir otra parte sin volver a bajar) ─────────────────────

const leidos = new Map()

// El id de un mensaje lo elige el teléfono de quien lo manda: dos chats pueden tener el mismo. La clave lleva
// también el chat y si es propio, como la clave de `message_store`.
const claveLeido = (orgId, chatJid, fromMe, messageId) => [orgId, chatJid, fromMe ? 1 : 0, messageId].join('\u0000')

function leidoGuardado(clave) {
    const e = leidos.get(clave)
    if (!e) return null
    if (Date.now() - e.at > CACHE_TTL_MS) {
        leidos.delete(clave)
        return null
    }
    return e.valor
}

function guardarLeido(clave, valor) {
    leidos.delete(clave)
    leidos.set(clave, { at: Date.now(), valor })
    while (leidos.size > CACHE_MAX) leidos.delete(leidos.keys().next().value)
}

/** Corta el texto en partes de hasta PARTE_CHARS, preferentemente en un salto de línea. */
export function partir(texto) {
    const partes = []
    let i = 0
    while (i < texto.length) {
        let fin = Math.min(texto.length, i + PARTE_CHARS)
        if (fin < texto.length) {
            const salto = texto.lastIndexOf('\n', fin - 1)
            if (salto > i + PARTE_CHARS / 2) fin = salto + 1
            // No partir un emoji (par sustituto) al medio.
            else if (/[\uD800-\uDBFF]/.test(texto[fin - 1])) fin--
        }
        partes.push(texto.slice(i, fin))
        i = fin
    }
    return partes.length ? partes : ['']
}

/** Contenido MCP de una parte de un texto largo, con la cabecera que dice cuál es y cómo pedir la siguiente. */
function porPartes(cabecera, extra, texto, parte) {
    const partes = partir(texto)
    const n = Math.min(Math.max(1, Math.floor(Number(parte) || 1)), partes.length)
    const datos = { ...extra }
    if (partes.length > 1) {
        datos.parte = n
        datos.partes = partes.length
        datos.nota = [
            extra.nota,
            n < partes.length
                ? `Es largo: esta es la parte ${n} de ${partes.length}; pedí la siguiente con parte: ${n + 1}.`
                : `Es la última parte (${n} de ${partes.length}).`,
        ]
            .filter(Boolean)
            .join(' ')
    }
    return [cabecera(datos), { type: 'text', text: partes[n - 1] || '(sin texto)' }]
}

function base64(v) {
    if (typeof v === 'string' && v) return v
    if (Buffer.isBuffer(v) || v instanceof Uint8Array) return Buffer.from(v).toString('base64')
    return null
}

function aviso(err) {
    if (err instanceof ArchivoGrande) return `El archivo es muy grande para mostrarlo (${err.message}).`
    if (err instanceof DescargaLenta) return 'WhatsApp tardó demasiado en dar el archivo; probá de nuevo en un rato.'
    if (err instanceof HostAjeno) return 'El mensaje apunta a un servidor que no es de WhatsApp: no bajo el archivo.'
    if (err instanceof SinOrigen) return 'El mensaje no dice de dónde bajar el archivo.'
    const msg = String(err?.message ?? err ?? '')
    if (/\b(404|410)\b|gone|not found/i.test(msg)) return 'WhatsApp ya no tiene el archivo en su servidor.'
    return 'No pude bajar el archivo de WhatsApp.'
}

/**
 * Lo que el MCP devuelve para un adjunto: una lista de contenidos MCP (`text` e `image`).
 * `fila` es `{ orgId, messageId, message }`.
 */
export async function contenidoAdjunto({ orgId, messageId, message, parte, chatJid = '', fromMe = 0 }) {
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

    // Documentos de texto simple: el texto, por partes si es largo.
    if (esTextoPlano(mime, info.nombreArchivo)) {
        if (info.bytes && info.bytes > MAX_DOC_TEXTO_BYTES) return [cabecera({ tipo: 'documento', nota: 'Es muy largo para mostrar el texto. Se puede bajar con descargar_adjunto.' })]
        const clave = claveLeido(orgId, chatJid, fromMe, messageId)
        let texto = leidoGuardado(clave)?.texto
        if (texto == null) {
            try {
                const buf = await deps.descargar(message, MAX_DOC_TEXTO_BYTES)
                texto = buf.toString('utf8')
                if (esHtml(mime, info.nombreArchivo)) texto = textoDeHtml(texto)
                guardarLeido(clave, { texto })
            } catch (err) {
                return [cabecera({ tipo: 'documento', nota: aviso(err) })]
            }
        }
        return porPartes(cabecera, { tipo: 'documento' }, texto, parte)
    }

    // Formatos viejos de Office: no se leen; no hace falta bajarlos para decirlo.
    if (/\.(xls|doc|ppt)$/i.test(info.nombreArchivo ?? '')) {
        return conMiniatura(media, [
            cabecera({ tipo: 'documento', nota: 'Es un formato viejo de Office (xls, doc o ppt), que no leo; guardado como xlsx, docx o pptx sí. Se puede bajar con descargar_adjunto.' }),
        ])
    }

    // Excel, Word, PowerPoint, OpenDocument y PDF: se baja y se lee en el proceso aparte.
    if (esDocumentoLegible(mime, info.nombreArchivo)) {
        if (info.bytes && info.bytes > MAX_DOC_BYTES) {
            return [cabecera({ tipo: 'documento', nota: `Pasa de ${MAX_DOC_BYTES / 1024 / 1024} MB: no lo leo acá. Se puede bajar con descargar_adjunto.` })]
        }
        const clave = claveLeido(orgId, chatJid, fromMe, messageId)
        let leido = leidoGuardado(clave)
        if (!leido) {
            const r = await turnoDocumento(
                async () => {
                    let buf
                    try {
                        buf = await deps.descargar(message, MAX_DOC_BYTES)
                    } catch (err) {
                        return { nota: aviso(err) }
                    }
                    try {
                        return { leido: await deps.extraer(buf) }
                    } catch (err) {
                        const motivo = err instanceof LecturaFallida ? err.message : 'no se pudo leer el archivo'
                        if (!(err instanceof LecturaFallida)) console.error(`[mcp-adjuntos ${orgId}] lectura de ${messageId}: ${err?.message ?? err}`)
                        return { nota: `No pude leer el contenido: ${motivo}. Se puede bajar con descargar_adjunto.` }
                    }
                },
                () => ({ nota: 'Hay otros documentos leyéndose; probá de nuevo en un rato.' }),
            )
            if (!r.leido) return conMiniatura(media, [cabecera({ tipo: 'documento', nota: r.nota })])
            leido = r.leido
            guardarLeido(clave, leido)
        }
        const { texto, cortado, sinTexto, nota, formato, ...datos } = leido
        const notas = [nota]
        if (cortado && !nota) notas.push('El documento es muy largo: el texto se cortó. El archivo entero se baja con descargar_adjunto.')
        if (sinTexto) notas.push('No tiene texto (parece escaneado o son imágenes). Se puede bajar con descargar_adjunto para mirarlo.')
        const extra = { tipo: 'documento', formato, ...datos }
        const n = notas.filter(Boolean).join(' ')
        if (n) extra.nota = n
        const salida = porPartes(cabecera, extra, texto, parte)
        return sinTexto ? conMiniatura(media, salida) : salida
    }

    const thumb = base64(media.jpegThumbnail)
    const salida = [cabecera({ tipo: 'documento', nota: 'Solo se muestran los datos del archivo; el contenido no se lee para este formato.' })]
    if (thumb) salida.push({ type: 'image', data: thumb, mimeType: 'image/jpeg' })
    return salida
}

/** Suma la miniatura del mensaje (si trae) a la salida. */
function conMiniatura(media, salida) {
    const thumb = base64(media.jpegThumbnail)
    return thumb ? [...salida, { type: 'image', data: thumb, mimeType: 'image/jpeg' }] : salida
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

// ── El archivo original ─────────────────────────────────────────────────────────

const EXT_DE_MIME = {
    'image/jpeg': 'jpg',
    'image/png': 'png',
    'image/webp': 'webp',
    'image/gif': 'gif',
    'video/mp4': 'mp4',
    'audio/ogg': 'ogg',
    'audio/mpeg': 'mp3',
    'audio/mp4': 'm4a',
    'application/pdf': 'pdf',
}
const CLAVE_A_TIPO = {
    imageMessage: 'imagen',
    stickerMessage: 'sticker',
    videoMessage: 'video',
    ptvMessage: 'video',
    audioMessage: 'audio',
    documentMessage: 'documento',
}

/** Nombre de archivo seguro para el recurso: sin carpetas ni caracteres de control. */
export function nombreSeguro(nombre, messageId, mime) {
    // Sin carpetas, sin caracteres que Windows no acepta (':' abre un stream alternativo) y sin marcas de
    // dirección de texto, que pueden disfrazar la extensión.
    const limpio = String(nombre ?? '')
        .replace(/[\u0000-\u001f\u007f/\\:*?"<>|]/g, '_')
        .replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '')
        .replace(/^[.\s]+/, '')
        .slice(0, 150)
        .replace(/[.\s]+$/, '')
    if (limpio) return limpio
    const ext = EXT_DE_MIME[mime] ?? 'bin'
    return `whatsapp-${String(messageId).replace(/[^\w-]/g, '').slice(0, 40) || 'adjunto'}.${ext}`
}

/**
 * El archivo original del adjunto, como contenido MCP: una cabecera de texto y un recurso embebido con el
 * archivo en base64 (`blob`). Hasta MAX_DESCARGA_BYTES. No se guarda nada en el bot.
 */
// De a una descarga por vez y pocas en espera: cada una ocupa el archivo, su base64 y la respuesta (~3 veces
// el tamaño), y el bot comparte la memoria con las sesiones.
const turnoDescarga = enFila(2)

export async function archivoAdjunto(pedido) {
    return turnoDescarga(() => archivoAdjuntoAhora(pedido), () => [{ type: 'text', text: 'Hay otras descargas en curso; probá de nuevo en un rato.' }])
}

async function archivoAdjuntoAhora({ messageId, message }) {
    const d = mediaDe(message)
    if (!d) return [{ type: 'text', text: 'Ese mensaje no tiene un adjunto (foto, audio, video, documento o sticker).' }]
    const info = infoAdjunto(message)
    const tipo = CLAVE_A_TIPO[d.clave] ?? 'adjunto'
    const mimeType = info.mimeType || 'application/octet-stream'
    const nombre = nombreSeguro(info.nombreArchivo, messageId, mimeType)
    const cabecera = (extra) => ({ type: 'text', text: JSON.stringify({ id: messageId, tipo, ...info, nombreArchivo: nombre, ...extra }, null, 1) })
    const limiteMb = MAX_DESCARGA_BYTES / 1024 / 1024
    if (info.bytes && info.bytes > MAX_DESCARGA_BYTES) return [cabecera({ nota: `Pasa de ${limiteMb} MB: no se baja por acá.` })]
    let buf
    try {
        buf = await deps.descargar(message, MAX_DESCARGA_BYTES)
    } catch (err) {
        return [cabecera({ nota: err instanceof ArchivoGrande ? `Pasa de ${limiteMb} MB: no se baja por acá.` : aviso(err) })]
    }
    return [
        cabecera({ bytes: buf.length, nota: 'Va el archivo original adjunto.' }),
        {
            type: 'resource',
            resource: {
                uri: `whatsapp://adjunto/${encodeURIComponent(messageId)}/${encodeURIComponent(nombre)}`,
                mimeType,
                blob: buf.toString('base64'),
            },
        },
    ]
}
