// De dónde sale el archivo que manda `enviar_archivo` del MCP (lib/mcp.js): contenido en base64 dentro de la
// llamada, o un link https que el bot descarga. Acá no se manda nada: se arma el archivo (bytes, tipo,
// mimetype y nombre) y lib/mcp-envio.js lo encola.
//
// La descarga es la parte delicada: el bot corre en un servidor con acceso a la red interna (Tailscale,
// contenedores, metadata de la nube). Por eso:
//   - Solo https, al puerto 443, sin usuario ni contraseña en la URL.
//   - Solo a direcciones públicas: se resuelve el nombre y se rechaza si alguna dirección es privada, local,
//     de Tailscale (100.64.0.0/10), link-local (la metadata de la nube, 169.254.169.254), multicast o
//     reservada. La conexión usa la misma dirección que se chequeó (sin segunda resolución que la cambie).
//   - Como mucho 3 redirecciones, cada una con los mismos chequeos.
//   - Tope de tamaño (corta apenas se pasa, sin bajar el resto) y de tiempo total.
//   - Sin cookies ni credenciales: el pedido no lleva nada del bot.
//
// Configuración:
//   MCP_ARCHIVO_MAX_MB         — tamaño máximo del archivo, en MB (default 16, el límite de WhatsApp para
//                                video y el que deja holgura al heap del contenedor).
//   MCP_ARCHIVO_URL_TIMEOUT_S  — tiempo máximo de la descarga entera, en segundos (default 60).

import https from 'node:https'
import dns from 'node:dns'
import net from 'node:net'
import path from 'node:path'

export const TIPOS = ['imagen', 'video', 'audio', 'documento']

function numeroEnv(nombre, def) {
    const n = Number(process.env[nombre])
    return Number.isFinite(n) && n > 0 ? n : def
}

export function maxBytesArchivo() {
    return Math.floor(numeroEnv('MCP_ARCHIVO_MAX_MB', 16) * 1024 * 1024)
}

function timeoutDescargaMs() {
    return Math.floor(numeroEnv('MCP_ARCHIVO_URL_TIMEOUT_S', 60) * 1000)
}

/** Error con un mensaje para mostrarle al usuario tal cual. */
export class ErrorArchivo extends Error {}

// ── Direcciones permitidas ───────────────────────────────────────────────────

// Dos listas separadas: en una sola, la regla de IPv4 mapeada (::ffff:0:0/96) bloquearía todas las IPv4.
const bloqueadas4 = new net.BlockList()
const bloqueadas6 = new net.BlockList()
for (const [red, bits] of [
    ['0.0.0.0', 8], // "esta red"
    ['10.0.0.0', 8], // privada
    ['100.64.0.0', 10], // CGNAT: Tailscale
    ['127.0.0.0', 8], // loopback
    ['169.254.0.0', 16], // link-local: metadata de la nube
    ['172.16.0.0', 12], // privada (también la red de Docker)
    ['192.0.0.0', 24], // asignaciones del IETF
    ['192.0.2.0', 24], // documentación
    ['192.88.99.0', 24], // 6to4 relay
    ['192.168.0.0', 16], // privada
    ['198.18.0.0', 15], // pruebas de red
    ['198.51.100.0', 24], // documentación
    ['203.0.113.0', 24], // documentación
    ['224.0.0.0', 4], // multicast
    ['240.0.0.0', 4], // reservada y broadcast
]) {
    bloqueadas4.addSubnet(red, bits, 'ipv4')
}
for (const [red, bits] of [
    ['::', 128], // no especificada
    ['::1', 128], // loopback
    ['::ffff:0:0', 96], // IPv4 mapeada: la v4 de adentro podría ser privada
    ['64:ff9b::', 96], // NAT64: idem
    ['64:ff9b:1::', 48], // NAT64 local
    ['100::', 64], // descarte
    ['2001::', 32], // Teredo
    ['2001:db8::', 32], // documentación
    ['2002::', 16], // 6to4: lleva una v4 adentro
    ['fc00::', 7], // ULA (privada)
    ['fe80::', 10], // link-local
    ['fec0::', 10], // site-local (vieja)
    ['ff00::', 8], // multicast
]) {
    bloqueadas6.addSubnet(red, bits, 'ipv6')
}

/** ¿Se puede descargar de esta dirección IP? Solo direcciones públicas de unicast. */
export function esIpPublica(ip) {
    const familia = net.isIP(ip)
    if (familia === 4) return !bloqueadas4.check(ip, 'ipv4')
    if (familia === 6) {
        // Solo unicast global (2000::/3); lo de afuera es local, reservado o especial (también ::1, ::ffff:…).
        if (ip.startsWith('::')) return false
        const primero = parseInt(ip.split(':')[0], 16)
        if (!Number.isFinite(primero) || (primero & 0xe000) !== 0x2000) return false
        return !bloqueadas6.check(ip, 'ipv6')
    }
    return false
}

// ── Tipo de archivo ──────────────────────────────────────────────────────────

const POR_EXTENSION = {
    '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.gif': 'image/gif',
    '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.3gp': 'video/3gpp', '.mov': 'video/quicktime',
    '.mp3': 'audio/mpeg', '.ogg': 'audio/ogg', '.opus': 'audio/ogg', '.m4a': 'audio/mp4', '.aac': 'audio/aac',
    '.wav': 'audio/wav', '.amr': 'audio/amr',
    '.heic': 'image/heic', '.avif': 'image/avif',
    '.pdf': 'application/pdf', '.txt': 'text/plain', '.csv': 'text/csv', '.zip': 'application/zip',
    '.doc': 'application/msword',
    '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    '.xls': 'application/vnd.ms-excel',
    '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    '.ppt': 'application/vnd.ms-powerpoint',
    '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    '.odt': 'application/vnd.oasis.opendocument.text',
    '.ods': 'application/vnd.oasis.opendocument.spreadsheet',
    '.epub': 'application/epub+zip',
    '.apk': 'application/vnd.android.package-archive',
}

// Formatos que son un zip por dentro: con uno de estos declarado, gana lo declarado sobre "zip".
const ZIP_POR_DENTRO = new Set([
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    'application/vnd.oasis.opendocument.text',
    'application/vnd.oasis.opendocument.spreadsheet',
    'application/vnd.oasis.opendocument.presentation',
    'application/epub+zip',
    'application/vnd.android.package-archive',
    'application/java-archive',
])

const EXTENSION_POR_MIME = Object.fromEntries(
    Object.entries(POR_EXTENSION).reverse().map(([ext, mime]) => [mime, ext])
)

/** Mimetype por los primeros bytes, para los formatos comunes. `null` si no lo reconoce. */
export function mimetypePorContenido(buf) {
    if (!buf || buf.length < 4) return null
    const ascii = (desde, hasta) => buf.subarray(desde, hasta).toString('latin1')
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg'
    if (ascii(0, 8) === '\x89PNG\r\n\x1a\n') return 'image/png'
    if (ascii(0, 6) === 'GIF87a' || ascii(0, 6) === 'GIF89a') return 'image/gif'
    if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'image/webp'
    if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WAVE') return 'audio/wav'
    if (ascii(0, 5) === '%PDF-') return 'application/pdf'
    if (ascii(0, 4) === 'OggS') return 'audio/ogg'
    // Trama MP3 sin ID3: sincronismo de 11 bits, capa III, y bitrate y frecuencia válidos. Así un BOM FF FE de
    // UTF-16 (que sería capa I) no pasa por audio.
    const tramaMp3 =
        buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0 && (buf[1] & 0x06) === 0x02 &&
        (buf[2] & 0xf0) !== 0xf0 && (buf[2] & 0xf0) !== 0 && (buf[2] & 0x0c) !== 0x0c
    if (ascii(0, 3) === 'ID3' || tramaMp3) return 'audio/mpeg'
    if (ascii(4, 8) === 'ftyp') {
        const marca = ascii(8, 12)
        if (marca.startsWith('M4A') || marca.startsWith('M4B')) return 'audio/mp4'
        if (marca.startsWith('qt')) return 'video/quicktime'
        if (marca.startsWith('3g')) return 'video/3gpp'
        if (['heic', 'heix', 'hevc', 'mif1', 'msf1'].includes(marca)) return 'image/heic'
        if (marca === 'avif' || marca === 'avis') return 'image/avif'
        if (['isom', 'iso2', 'iso4', 'iso5', 'iso6', 'mp41', 'mp42', 'avc1', 'dash', 'MSNV', 'NDAS', 'f4v ', 'M4V ', 'M4VP', 'M4VH', 'mp71'].includes(marca)) return 'video/mp4'
        return null // otra marca ISO: no adivinar, que decida lo declarado
    }
    if (ascii(0, 4) === 'PK\x03\x04') return 'application/zip'
    if (ascii(0, 6) === '#!AMR\n') return 'audio/amr'
    return null
}

function limpiarMime(m) {
    if (typeof m !== 'string') return null
    const v = m.split(';')[0].trim().toLowerCase()
    return /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(v) ? v : null
}

/** imagen | video | audio | documento según el mimetype. */
export function tipoPorMime(mime) {
    if (!mime) return 'documento'
    if (mime === 'image/gif') return 'documento' // WhatsApp no tiene GIF como imagen (sería video)
    if (mime.startsWith('image/')) return 'imagen'
    if (mime.startsWith('video/')) return 'video'
    if (mime.startsWith('audio/')) return 'audio'
    return 'documento'
}

// WhatsApp muestra como foto, video o audio solo estos formatos; lo demás se manda como documento.
const SOPORTADOS = {
    imagen: new Set(['image/jpeg', 'image/png', 'image/webp']),
    video: new Set(['video/mp4', 'video/3gpp']),
    audio: new Set(['audio/mpeg', 'audio/ogg', 'audio/mp4', 'audio/aac', 'audio/amr']),
}

/** Nombre de archivo seguro (sin rutas ni caracteres de control), con extensión acorde al mimetype. */
export function nombreSeguro(nombre, mime) {
    let base = typeof nombre === 'string' ? path.basename(nombre.replace(/\\/g, '/')) : ''
    // Sin caracteres de control ni de dirección del texto (con U+202E "factura\u202Efdp.exe" se ve como .pdf).
    base = base.replace(/[\u0000-\u001f\u007f\u061c\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, '').trim().slice(0, 120)
    if (!base || base === '.' || base === '..') base = 'archivo'
    if (!path.extname(base) && EXTENSION_POR_MIME[mime]) base += EXTENSION_POR_MIME[mime]
    return base
}

// ── Base64 ───────────────────────────────────────────────────────────────────

/** Decodifica el base64 (acepta un data URI) con tope de tamaño. */
export function desdeBase64(contenido, maxBytes = maxBytesArchivo()) {
    if (typeof contenido !== 'string' || !contenido.trim()) throw new ErrorArchivo('El archivo vino vacío.')
    let mimeDeclarado = null
    let datos = contenido.trim()
    const dataUri = /^data:([^;,]*)(;[^,]*)?,/i.exec(datos)
    if (dataUri) {
        if (!/;base64/i.test(dataUri[2] ?? '')) throw new ErrorArchivo('El data URI tiene que venir en base64.')
        mimeDeclarado = limpiarMime(dataUri[1])
        datos = datos.slice(dataUri[0].length)
    }
    // Cortar antes de decodificar: no armar un buffer enorme para tirarlo.
    if (datos.length > Math.ceil(maxBytes / 3) * 4 + 1024) throw new ErrorArchivo(mensajeTope(maxBytes))
    datos = datos.replace(/\s+/g, '')
    if (!/^[A-Za-z0-9+/_-]*={0,2}$/.test(datos)) throw new ErrorArchivo('El contenido no es base64 válido.')
    const buffer = Buffer.from(datos.replace(/-/g, '+').replace(/_/g, '/'), 'base64')
    if (!buffer.length) throw new ErrorArchivo('El archivo vino vacío.')
    if (buffer.length > maxBytes) throw new ErrorArchivo(mensajeTope(maxBytes))
    return { buffer, mimeDeclarado }
}

function mensajeTope(maxBytes) {
    return `El archivo pasa el máximo de ${Math.round(maxBytes / 1024 / 1024)} MB.`
}

// ── Descarga ─────────────────────────────────────────────────────────────────

const MAX_REDIRECCIONES = 3

export function lookupSeguro(esIpPermitida) {
    return (hostname, options, callback) => {
        dns.lookup(hostname, { all: true, verbatim: true }, (err, direcciones) => {
            if (err) return callback(err)
            if (!direcciones?.length || direcciones.some((d) => !esIpPermitida(d.address))) {
                const e = new Error('destino no permitido')
                e.code = 'EDESTINO'
                return callback(e)
            }
            if (options?.all) return callback(null, direcciones)
            callback(null, direcciones[0].address, direcciones[0].family)
        })
    }
}

function validarUrl(texto, { puertos, esIpPermitida }) {
    let u
    try {
        u = new URL(String(texto))
    } catch {
        throw new ErrorArchivo('El link no es una URL válida.')
    }
    if (String(texto).length > 2048) throw new ErrorArchivo('El link es demasiado largo.')
    if (u.protocol !== 'https:') throw new ErrorArchivo('Solo se aceptan links https.')
    if (u.username || u.password) throw new ErrorArchivo('El link no puede llevar usuario ni contraseña.')
    const puerto = u.port ? Number(u.port) : 443
    if (!puertos.includes(puerto)) throw new ErrorArchivo('Solo se aceptan links https al puerto estándar (443).')
    const host = u.hostname.replace(/^\[|\]$/g, '')
    if (!host) throw new ErrorArchivo('El link no tiene servidor.')
    // Con una IP escrita en el link no hay resolución de nombre: se chequea acá.
    if (net.isIP(host) && !esIpPermitida(host)) throw new ErrorArchivo('Ese link apunta a una dirección interna; no lo bajo.')
    if (/^localhost$|\.localhost$|\.local$|\.internal$/i.test(host)) {
        throw new ErrorArchivo('Ese link apunta a una dirección interna; no lo bajo.')
    }
    return { u, host, puerto }
}

/**
 * Baja un link https con los chequeos de arriba. Devuelve `{ buffer, contentType, nombre }`.
 * Las opciones de abajo existen para los tests (servidor local); en producción van los defaults.
 */
export async function descargarUrl(
    url,
    {
        maxBytes = maxBytesArchivo(),
        timeoutMs = timeoutDescargaMs(),
        esIpPermitida = esIpPublica,
        puertos = [443],
        request = https.request,
    } = {}
) {
    const limite = Date.now() + timeoutMs
    let actual = url
    for (let saltos = 0; ; saltos++) {
        const { u, host, puerto } = validarUrl(actual, { puertos, esIpPermitida })
        const restante = limite - Date.now()
        if (restante <= 0) throw new ErrorArchivo('La descarga tardó demasiado.')
        const r = await pedir({ u, host, puerto, maxBytes, timeoutMs: restante, esIpPermitida, request })
        if (r.redireccion) {
            if (saltos >= MAX_REDIRECCIONES) throw new ErrorArchivo('El link redirige demasiadas veces.')
            try {
                actual = new URL(r.redireccion, u).toString()
            } catch {
                throw new ErrorArchivo('El link redirige a una dirección inválida.')
            }
            continue
        }
        let nombre = r.nombre
        if (!nombre) {
            try {
                nombre = path.basename(decodeURIComponent(u.pathname))
            } catch {
                nombre = path.basename(u.pathname)
            }
        }
        return { buffer: r.buffer, contentType: r.contentType, nombre }
    }
}

function nombreDeDisposition(valor) {
    if (typeof valor !== 'string') return null
    const ext = /filename\*\s*=\s*[^']*'[^']*'([^;]+)/i.exec(valor)
    if (ext) {
        try {
            return decodeURIComponent(ext[1].trim())
        } catch {
            /* sigue con filename= */
        }
    }
    const simple = /filename\s*=\s*"?([^";]+)"?/i.exec(valor)
    return simple ? simple[1].trim() : null
}

function pedir({ u, host, puerto, maxBytes, timeoutMs, esIpPermitida, request }) {
    return new Promise((resolve, reject) => {
        let terminado = false
        const fin = (fn, v) => {
            if (terminado) return
            terminado = true
            clearTimeout(reloj)
            fn(v)
        }
        const req = request(
            {
                hostname: host,
                port: puerto,
                path: `${u.pathname}${u.search}`,
                method: 'GET',
                servername: net.isIP(host) ? undefined : host,
                lookup: lookupSeguro(esIpPermitida),
                agent: false,
                headers: { 'User-Agent': 'whatsapp-bot', Accept: '*/*', 'Accept-Encoding': 'identity' },
            },
            (res) => {
                const status = res.statusCode ?? 0
                if (status >= 300 && status < 400 && res.headers.location) {
                    res.resume()
                    req.destroy()
                    return fin(resolve, { redireccion: res.headers.location })
                }
                if (status !== 200) {
                    res.resume()
                    req.destroy()
                    return fin(reject, new ErrorArchivo(`El link respondió ${status}; no pude bajar el archivo.`))
                }
                const codificacion = String(res.headers['content-encoding'] ?? 'identity').trim().toLowerCase()
                if (codificacion && codificacion !== 'identity') {
                    req.destroy()
                    return fin(reject, new ErrorArchivo('El link devolvió el archivo comprimido; pasá un link de descarga directa.'))
                }
                const largo = Number(res.headers['content-length'])
                if (Number.isFinite(largo) && largo > maxBytes) {
                    req.destroy()
                    return fin(reject, new ErrorArchivo(mensajeTope(maxBytes)))
                }
                const partes = []
                let total = 0
                res.on('data', (c) => {
                    total += c.length
                    if (total > maxBytes) {
                        req.destroy()
                        return fin(reject, new ErrorArchivo(mensajeTope(maxBytes)))
                    }
                    partes.push(c)
                })
                res.on('end', () => {
                    if (!total) return fin(reject, new ErrorArchivo('El link devolvió un archivo vacío.'))
                    fin(resolve, {
                        buffer: Buffer.concat(partes, total),
                        contentType: res.headers['content-type'] ?? null,
                        nombre: nombreDeDisposition(res.headers['content-disposition']),
                    })
                })
                res.on('error', (e) => fin(reject, new ErrorArchivo(`No pude bajar el link (${e?.code ?? e?.message ?? 'se cortó'}).`)))
            }
        )
        const reloj = setTimeout(() => {
            req.destroy()
            fin(reject, new ErrorArchivo('La descarga tardó demasiado.'))
        }, timeoutMs)
        req.on('error', (e) => {
            if (e?.code === 'EDESTINO') return fin(reject, new ErrorArchivo('Ese link apunta a una dirección interna; no lo bajo.'))
            fin(reject, new ErrorArchivo(`No pude bajar el link (${e?.code ?? 'error de red'}).`))
        })
        req.end()
    })
}

function esHtml(buf) {
    const inicio = buf.subarray(0, 1024).toString('latin1').trimStart().toLowerCase()
    return inicio.startsWith('<!doctype html') || inicio.startsWith('<html') || (inicio.startsWith('<') && inicio.includes('<html'))
}

// ── Armado ───────────────────────────────────────────────────────────────────

/**
 * Arma el archivo a mandar a partir de lo que pasó el cliente.
 * Devuelve `{ buffer, tipo, mimetype, nombre, origen }`.
 */
export async function obtenerArchivo({ contenidoBase64, url, tipo, mimetype, nombre } = {}, opcionesDescarga = {}) {
    const hayBase64 = typeof contenidoBase64 === 'string' && contenidoBase64.trim() !== ''
    const hayUrl = typeof url === 'string' && url.trim() !== ''
    if (hayBase64 === hayUrl) throw new ErrorArchivo('Pasá el archivo de una sola forma: "contenidoBase64" o "url".')
    if (tipo != null && !TIPOS.includes(tipo)) throw new ErrorArchivo(`"tipo" tiene que ser uno de: ${TIPOS.join(', ')}.`)

    let buffer
    let mimeOrigen = null
    let nombreOrigen = null
    if (hayBase64) {
        const r = desdeBase64(contenidoBase64, opcionesDescarga.maxBytes)
        buffer = r.buffer
        mimeOrigen = r.mimeDeclarado
    } else {
        const r = await descargarUrl(url.trim(), opcionesDescarga)
        buffer = r.buffer
        mimeOrigen = limpiarMime(r.contentType)
        if (mimeOrigen === 'application/octet-stream' || mimeOrigen === 'binary/octet-stream') mimeOrigen = null
        nombreOrigen = r.nombre
    }

    // Un link de "compartir" suele devolver la página que muestra el archivo, no el archivo.
    if (!hayBase64 && (mimeOrigen === 'text/html' || esHtml(buffer))) {
        throw new ErrorArchivo('El link devolvió una página web, no un archivo. Pasá el link de descarga directa.')
    }

    const nombrePedido = typeof nombre === 'string' && nombre.trim() ? nombre.trim() : null
    const extension = path.extname(nombrePedido ?? nombreOrigen ?? '').toLowerCase()
    // El contenido manda sobre lo declarado para los formatos que se reconocen: así un "video" que en
    // realidad es una página de error no sale como video.
    const mimeContenido = mimetypePorContenido(buffer)
    const declarado = limpiarMime(mimetype) ?? mimeOrigen ?? POR_EXTENSION[extension] ?? null
    let mime = mimeContenido ?? declarado ?? 'application/octet-stream'
    // Word, Excel, PowerPoint, OpenDocument, epub y apk son zip por dentro: si se declaró uno de esos, va lo
    // declarado (si no, el destinatario recibe un "zip" que no abre con Word).
    if (mimeContenido === 'application/zip' && declarado && ZIP_POR_DENTRO.has(declarado)) {
        mime = declarado
    }
    // Sin tipo pedido, lo que WhatsApp no muestra como foto, video o audio (HEIC, mov, wav…) va como documento;
    // con tipo pedido y un formato que no sirve para eso, se avisa en vez de mandarlo roto.
    const deducido = tipoPorMime(mime)
    const tipoFinal = tipo ?? (deducido === 'documento' || SOPORTADOS[deducido].has(mime) ? deducido : 'documento')

    if (tipoFinal !== 'documento' && !SOPORTADOS[tipoFinal].has(mime)) {
        throw new ErrorArchivo(
            `Un archivo ${mime} no sale como ${tipoFinal} en WhatsApp. ` +
                'Mandalo con tipo "documento", o convertilo (fotos: jpg, png o webp; video: mp4; audio: mp3, ogg, m4a o aac).'
        )
    }
    return {
        buffer,
        tipo: tipoFinal,
        mimetype: mime,
        nombre: nombreSeguro(nombrePedido ?? nombreOrigen, mime),
        origen: hayBase64 ? 'base64' : 'url',
    }
}
