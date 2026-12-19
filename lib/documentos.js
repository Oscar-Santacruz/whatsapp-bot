// Texto de documentos de oficina y PDF, para `ver_adjunto` del MCP (lib/mcp-adjuntos.js).
//
// Lee: Excel (xlsx, xlsm), Word (docx), PowerPoint (pptx), OpenDocument (ods, odt, odp) y PDF con texto.
// Los de Office y OpenDocument son un zip con XML adentro: el zip se lee acá (zlib de Node, con tope de lo
// que se descomprime por archivo y en total, así un zip bomba corta en vez de llenar la memoria) y el XML con
// un tokenizador simple. El PDF, con pdfjs-dist.
//
// No se usa directo desde el proceso del bot: corre en un proceso hijo con límite de memoria y de tiempo
// (lib/documentos-proceso.js), porque el archivo viene de cualquiera que escriba por WhatsApp. Igual, todo
// recorre el texto en tiempo lineal (sin expresiones regulares que retrocedan sobre el archivo entero) y con
// tope de celdas, para que un archivo armado falle rápido en vez de ocupar la cola.
// Los formatos binarios viejos de Office (xls, doc, ppt) no se leen.

import { StringDecoder } from 'node:string_decoder'
import { createInflateRaw } from 'node:zlib'

export const MAX_DESCOMPRIMIDO_POR_ARCHIVO = 25 * 1024 * 1024
/** Lo que se recorre por partes (hojas, texto, diapositivas) no se arma entero en memoria: el tope es de tiempo. */
export const MAX_RECORRIDO_POR_ARCHIVO = 200 * 1024 * 1024
export const MAX_DESCOMPRIMIDO_TOTAL = 400 * 1024 * 1024
/** Tope del texto de las celdas compartidas de un Excel que se guarda en memoria. */
const MAX_COMPARTIDOS_CHARS = 4_000_000
/** Tope del texto que se arma de un documento (después se reparte en partes). */
export const MAX_TEXTO_CHARS = 1_000_000
export const MAX_PAGINAS_PDF = 300
const MAX_COLUMNAS = 200
/** Tope de celdas con contenido de un documento (contando las repeticiones de OpenDocument). */
export const MAX_CELDAS = 300_000
const MAX_HOJAS_LISTADAS = 50
const MAX_NOMBRE_HOJA = 100
/** Una etiqueta con más atributos que esto no es de un documento normal: se ignoran sus atributos. */
const MAX_ATRIBUTOS_CHARS = 8192
/** Lo más que puede quedar abierto (etiqueta, comentario o CDATA sin cerrar) esperando la parte siguiente. */
const MAX_ABIERTO = 1024 * 1024

export class DocumentoIlegible extends Error {}

// ── Zip ───────────────────────────────────────────────────────────────────────

/** Índice de un zip: Map nombre → entrada. Solo zips comunes (sin zip64, sin cifrar). */
export function leerZip(buf) {
    const min = Math.max(0, buf.length - 65557)
    let eocd = -1
    for (let i = buf.length - 22; i >= min; i--) {
        if (buf.readUInt32LE(i) === 0x06054b50) {
            eocd = i
            break
        }
    }
    if (eocd < 0) throw new DocumentoIlegible('el archivo está dañado (no es un zip completo)')
    const cantidad = buf.readUInt16LE(eocd + 10)
    let p = buf.readUInt32LE(eocd + 16)
    if (cantidad === 0xffff || p === 0xffffffff) throw new DocumentoIlegible('es un zip64, que no leo')
    const entradas = new Map()
    for (let n = 0; n < cantidad; n++) {
        if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) throw new DocumentoIlegible('el archivo está dañado')
        const flags = buf.readUInt16LE(p + 8)
        const metodo = buf.readUInt16LE(p + 10)
        const comprimido = buf.readUInt32LE(p + 20)
        const tamano = buf.readUInt32LE(p + 24)
        const largoNombre = buf.readUInt16LE(p + 28)
        const largoExtra = buf.readUInt16LE(p + 30)
        const largoComentario = buf.readUInt16LE(p + 32)
        const local = buf.readUInt32LE(p + 42)
        const nombre = buf.toString('utf8', p + 46, p + 46 + largoNombre)
        entradas.set(nombre, { nombre, flags, metodo, comprimido, tamano, local })
        p += 46 + largoNombre + largoExtra + largoComentario
    }
    return { buf, entradas, leidos: 0, cortado: false }
}

/**
 * Descomprime `datos` (deflate) hasta `tope` bytes. Con `parcial`, si pasa el tope devuelve lo que entró y
 * `cortado: true`; sin `parcial`, falla. Va por partes: nunca arma más de `tope` bytes.
 */
function inflar(datos, tope, parcial) {
    return new Promise((resolve, reject) => {
        const inf = createInflateRaw()
        const partes = []
        let total = 0
        let listo = false
        const terminar = (fn, v) => {
            if (listo) return
            listo = true
            inf.destroy()
            fn(v)
        }
        inf.on('data', (c) => {
            if (listo) return
            if (total + c.length > tope) {
                if (!parcial) return terminar(reject, new DocumentoIlegible('el contenido descomprimido es demasiado grande'))
                partes.push(c.subarray(0, tope - total))
                total = tope
                return terminar(resolve, { buf: Buffer.concat(partes), cortado: true })
            }
            partes.push(c)
            total += c.length
        })
        inf.on('end', () => terminar(resolve, { buf: Buffer.concat(partes), cortado: false }))
        inf.on('error', () => terminar(reject, new DocumentoIlegible('el archivo está dañado')))
        inf.end(datos)
    })
}

/**
 * Contenido de una entrada del zip como texto (null si no está). Corta si pasa los topes: con `parcial`
 * (hojas, textos, diapositivas) devuelve lo que entró y marca `zip.cortado`; sin `parcial`, falla.
 */
/** Los bytes comprimidos de una entrada (valida cifrado, cabecera local y método). */
function datosDeEntrada(zip, e) {
    if (e.flags & 1) throw new DocumentoIlegible('el archivo está protegido con contraseña')
    if (e.metodo !== 0 && e.metodo !== 8) throw new DocumentoIlegible('el zip usa una compresión que no leo')
    const { buf } = zip
    if (e.local + 30 > buf.length || buf.readUInt32LE(e.local) !== 0x04034b50) throw new DocumentoIlegible('el archivo está dañado')
    const inicio = e.local + 30 + buf.readUInt16LE(e.local + 26) + buf.readUInt16LE(e.local + 28)
    return buf.subarray(inicio, inicio + e.comprimido)
}

export async function archivoDelZip(zip, nombre, { parcial = false } = {}) {
    const e = zip.entradas.get(nombre)
    if (!e) return null
    const datos = datosDeEntrada(zip, e)
    const tope = Math.min(MAX_DESCOMPRIMIDO_POR_ARCHIVO, MAX_DESCOMPRIMIDO_TOTAL - zip.leidos)
    if (tope <= 0) {
        if (!parcial) throw new DocumentoIlegible('el contenido descomprimido es demasiado grande')
        zip.cortado = true
        return ''
    }
    let salida
    if (e.metodo === 0) {
        salida = { buf: datos.subarray(0, tope), cortado: datos.length > tope }
        if (salida.cortado && !parcial) throw new DocumentoIlegible('el contenido descomprimido es demasiado grande')
    } else if (e.metodo === 8) {
        salida = await inflar(datos, tope, parcial)
    } else {
        throw new DocumentoIlegible('el zip usa una compresión que no leo')
    }
    if (salida.cortado) zip.cortado = true
    zip.leidos += salida.buf.length
    return salida.buf.toString('utf8')
}

// ── XML ───────────────────────────────────────────────────────────────────────

const ENTIDADES = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" }

export function decodificar(s) {
    if (!s.includes('&')) return s
    return s.replace(/&(#x[0-9a-fA-F]{1,8}|#[0-9]{1,8}|[a-zA-Z]{1,10});/g, (todo, e) => {
        if (e[0] === '#') {
            const cp = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)
            try {
                return String.fromCodePoint(cp)
            } catch {
                return ''
            }
        }
        return ENTIDADES[e] ?? todo
    })
}

const local = (nombre) => {
    const i = nombre.indexOf(':')
    return i < 0 ? nombre : nombre.slice(i + 1)
}

/**
 * Atributos de una etiqueta: por nombre completo (`r:id`) y por nombre local (`id`). Si hay uno sin prefijo y
 * otro con prefijo con el mismo nombre local, el local es el sin prefijo.
 */
export function atributos(crudo) {
    const attrs = {}
    if (!crudo || crudo.length > MAX_ATRIBUTOS_CHARS) return attrs
    // A mano y en una pasada: nombre, "=", valor entre comillas.
    const n = crudo.length
    const espacio = (c) => c === ' ' || c === '\t' || c === '\n' || c === '\r'
    let i = 0
    while (i < n) {
        while (i < n && espacio(crudo[i])) i++
        const ini = i
        while (i < n && crudo[i] !== '=' && !espacio(crudo[i])) i++
        const nombre = crudo.slice(ini, i)
        while (i < n && espacio(crudo[i])) i++
        if (crudo[i] !== '=') {
            if (i === ini) i++
            continue
        }
        i++
        while (i < n && espacio(crudo[i])) i++
        const q = crudo[i]
        if (q !== '"' && q !== "'") continue
        const fin = crudo.indexOf(q, i + 1)
        if (fin < 0) break
        const valor = decodificar(crudo.slice(i + 1, fin))
        i = fin + 1
        if (!nombre) continue
        attrs[nombre] = valor
        if (nombre.includes(':') && !(local(nombre) in attrs)) attrs[local(nombre)] = valor
    }
    return attrs
}

/** El atributo de relación (`r:id` o con otro prefijo) de una etiqueta. */
const idRelacion = (a) => {
    for (const k of Object.keys(a)) if (k.endsWith(':id')) return a[k]
    return undefined
}

/**
 * Recorre XML que llega por partes y llama a `abre(nombre, attrs, vacia)`, `cierra(nombre)` y `texto(str)`.
 * Los nombres van sin prefijo. Ignora comentarios, declaraciones e instrucciones de proceso; el CDATA va como
 * texto. Avanza con indexOf, en tiempo lineal; lo que queda sin cerrar al final de una parte espera la
 * siguiente, y al final del documento se descarta. `seguir()`, si se pasa, se consulta en cada etiqueta:
 * devolviendo false se deja de recorrer (`push` devuelve false).
 */
export class RecorredorXml {
    constructor({ abre = () => {}, cierra = () => {}, texto = () => {}, seguir = null }) {
        this.h = { abre, cierra, texto, seguir }
        this.resto = ''
        // Dónde retomar la búsqueda del cierre en `resto` (para no volver a recorrerlo entero en cada parte).
        this.buscarDesde = 0
        this.parado = false
    }

    push(parte) {
        if (this.parado) return false
        const xml = this.resto ? this.resto + parte : parte
        const desde = this.buscarDesde
        this.resto = ''
        this.buscarDesde = 0
        const { abre, cierra, texto, seguir } = this.h
        const n = xml.length
        let i = 0
        while (i < n) {
            const lt = xml.indexOf('<', i)
            if (lt < 0) {
                // Texto hasta el final: si termina en una entidad a medias (&am…), esa cola espera la parte siguiente.
                let corte = n
                const amp = xml.lastIndexOf('&')
                if (amp >= i && amp > n - 12 && xml.indexOf(';', amp) < 0) corte = amp
                if (corte > i) texto(decodificar(xml.slice(i, corte)))
                this.resto = xml.slice(corte)
                return true
            }
            if (lt > i) texto(decodificar(xml.slice(i, lt)))
            // Si `lt` es el comienzo de lo que esperaba, el cierre se busca desde donde quedó la vez anterior.
            const buscar = (marca, minimo) => xml.indexOf(marca, Math.max(minimo, lt === 0 ? desde : 0))
            if (xml.startsWith('<!--', lt)) {
                const fin = buscar('-->', lt + 4)
                if (fin < 0) return this.esperar(xml, lt, 3)
                i = fin + 3
                continue
            }
            if (xml.startsWith('<![CDATA[', lt)) {
                const fin = buscar(']]>', lt + 9)
                if (fin < 0) return this.esperar(xml, lt, 3)
                texto(xml.slice(lt + 9, fin))
                i = fin + 3
                continue
            }
            const gt = buscar('>', lt + 1)
            if (gt < 0) return this.esperar(xml, lt, 1)
            i = gt + 1
            const c = xml[lt + 1]
            if (c === '?' || c === '!') continue
            if (seguir && !seguir()) {
                this.parado = true
                return false
            }
            let dentro = xml.slice(lt + 1, gt)
            const cierre = dentro[0] === '/'
            if (cierre) dentro = dentro.slice(1)
            const vacia = !cierre && dentro.endsWith('/')
            if (vacia) dentro = dentro.slice(0, -1)
            let k = 0
            while (k < dentro.length && dentro[k] !== ' ' && dentro[k] !== '\t' && dentro[k] !== '\n' && dentro[k] !== '\r') k++
            const nombre = local(dentro.slice(0, k))
            if (!nombre) continue
            if (cierre) cierra(nombre)
            else {
                abre(nombre, atributos(dentro.slice(k)), vacia)
                if (vacia) cierra(nombre)
            }
        }
        return true
    }

    /** Guarda lo que quedó abierto desde `desde` para la parte siguiente. Más de MAX_ABIERTO no es un documento. */
    esperar(xml, desde, largoMarca) {
        this.resto = xml.slice(desde)
        if (this.resto.length > MAX_ABIERTO) throw new DocumentoIlegible('el archivo está dañado (algo sin cerrar)')
        this.buscarDesde = Math.max(0, this.resto.length - largoMarca)
        return true
    }

    /** Fin del documento: el texto pendiente sale; una etiqueta sin cerrar se descarta. */
    end() {
        if (!this.parado && this.resto && this.resto[0] !== '<') this.h.texto(decodificar(this.resto))
        this.resto = ''
    }
}

/** Recorre un XML entero (ya en memoria). */
export function recorrerXml(xml, handlers) {
    const r = new RecorredorXml(handlers)
    r.push(xml)
    r.end()
}

/**
 * Recorre una entrada del zip mientras se descomprime, sin armarla entera en memoria. Devuelve false si la
 * entrada no está. Se corta si `seguir()` devuelve false o al tope de lo descomprimido (y marca `zip.cortado`).
 */
export async function recorrerEntrada(zip, nombre, handlers) {
    const e = zip.entradas.get(nombre)
    if (!e) return false
    const datos = datosDeEntrada(zip, e)
    const tope = Math.min(MAX_RECORRIDO_POR_ARCHIVO, MAX_DESCOMPRIMIDO_TOTAL - zip.leidos)
    const rec = new RecorredorXml(handlers)
    const decoder = new StringDecoder('utf8')
    let total = 0
    const alimentar = (c) => {
        if (total + c.length > tope) {
            c = c.subarray(0, Math.max(0, tope - total))
            zip.cortado = true
        }
        total += c.length
        const sigue = rec.push(decoder.write(c))
        // Se para por el tope (no por el final ni porque ya alcanzó): lo que seguía no se leyó.
        if (sigue && total >= tope) zip.cortado = true
        return sigue && total < tope
    }
    if (e.metodo === 0) {
        alimentar(datos)
    } else {
        await new Promise((resolve, reject) => {
            const inf = createInflateRaw()
            let listo = false
            const terminar = (fn, v) => {
                if (listo) return
                listo = true
                inf.destroy()
                fn(v)
            }
            inf.on('data', (c) => {
                if (listo) return
                try {
                    if (!alimentar(c)) terminar(resolve)
                } catch (err) {
                    terminar(reject, err)
                }
            })
            inf.on('end', () => terminar(resolve))
            inf.on('error', () => terminar(reject, new DocumentoIlegible('el archivo está dañado')))
            inf.end(datos)
        })
    }
    zip.leidos += total
    if (!rec.parado) {
        rec.push(decoder.end())
        rec.end()
    }
    return true
}

// ── Utilidades de texto ──────────────────────────────────────────────────────

class Acumulador {
    constructor() {
        this.partes = []
        this.largo = 0
        this.cortado = false
    }
    add(s) {
        if (this.cortado || !s) return
        if (this.largo + s.length > MAX_TEXTO_CHARS) {
            let corte = MAX_TEXTO_CHARS - this.largo
            if (corte > 0 && /[\uD800-\uDBFF]/.test(s[corte - 1])) corte--
            this.partes.push(s.slice(0, corte))
            this.largo = MAX_TEXTO_CHARS
            this.cortado = true
            return
        }
        this.partes.push(s)
        this.largo += s.length
    }
    get lleno() {
        return this.cortado
    }
    toString() {
        return this.partes.join('')
    }
}

const limpiarLineas = (s) =>
    s
        .split('\n')
        .map((l) => l.trimEnd())
        .join('\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim()

function celdaCsv(v) {
    const s = String(v ?? '')
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}

function filaCsv(celdas) {
    let fin = celdas.length
    while (fin > 0 && (celdas[fin - 1] == null || celdas[fin - 1] === '')) fin--
    return celdas.slice(0, fin).map(celdaCsv).join(',')
}

/** Número sin el ruido de coma flotante (0.042500000000000003 → 0.0425). */
function numeroLimpio(v) {
    const n = Number(v)
    if (!Number.isFinite(n)) return String(v)
    return String(Number(n.toPrecision(15)))
}

// ── Excel (xlsx) ─────────────────────────────────────────────────────────────

const FORMATOS_FECHA_BASE = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 45, 46, 47, 50, 51, 52, 53, 54, 55, 56, 57, 58])

export function esFormatoFecha(codigo) {
    if (!codigo) return false
    const s = codigo
        .replace(/"[^"]*"/g, '')
        .replace(/\\./g, '')
        .replace(/\[(?![hms]+\])[^\]]*\]/gi, '')
        .replace(/_.|\*./g, '')
    return /[dmyhs]/i.test(s) && !/^[#0.,%\s]*$/.test(s)
}

function fechaDeSerial(serial, base1904) {
    // Excel cuenta un 29/02/1900 que no existió: antes del 01/03/1900 (serial 61) va un día corrido.
    const ajuste = !base1904 && serial >= 1 && serial < 60 ? 1 : 0
    const ms = Math.round((serial + ajuste + (base1904 ? 1462 : 0)) * 86400000)
    const d = new Date(Date.UTC(1899, 11, 30) + ms)
    if (Number.isNaN(d.getTime())) return null
    const iso = d.toISOString()
    const fecha = iso.slice(0, 10)
    const hora = iso.slice(11, 19)
    if (serial >= 0 && serial < 1) return hora.endsWith(':00') ? hora.slice(0, 5) : hora
    if (hora === '00:00:00') return fecha
    return `${fecha} ${hora.endsWith(':00') ? hora.slice(0, 5) : hora}`
}

/** Resumen de hojas para la cabecera, con tope de cantidad y de largo de nombre. */
function resumenHojas(resumen) {
    const lista = resumen.slice(0, MAX_HOJAS_LISTADAS).map((h) => ({ ...h, hoja: h.hoja.slice(0, MAX_NOMBRE_HOJA) }))
    return resumen.length > MAX_HOJAS_LISTADAS ? { hojas: lista, masHojas: resumen.length - MAX_HOJAS_LISTADAS } : { hojas: lista }
}

function columnaDeRef(ref) {
    const m = /^([A-Z]+)/.exec(ref ?? '')
    if (!m) return null
    let n = 0
    for (const ch of m[1]) n = n * 26 + (ch.charCodeAt(0) - 64)
    return n - 1
}

function rutaRelativa(base, destino) {
    if (destino.startsWith('/')) return destino.slice(1)
    const partes = base.split('/').slice(0, -1)
    for (const p of destino.split('/')) {
        if (p === '..') partes.pop()
        else if (p !== '.') partes.push(p)
    }
    return partes.join('/')
}

async function relaciones(zip, ruta) {
    const xml = await archivoDelZip(zip, ruta)
    const rels = new Map()
    if (!xml) return rels
    recorrerXml(xml, {
        abre: (n, a) => {
            if (n === 'Relationship' && a.Id && a.Target) rels.set(a.Id, a)
        },
    })
    return rels
}

async function textosCompartidos(zip, ruta) {
    const lista = []
    let actual = null
    let enT = false
    let fonetico = 0
    let guardados = 0
    await recorrerEntrada(zip, ruta, {
        // Pasado el tope, las celdas que usen los textos que faltan quedan vacías y el resultado va cortado.
        seguir: () => {
            if (guardados <= MAX_COMPARTIDOS_CHARS) return true
            lista.cortado = true
            return false
        },
        abre: (n) => {
            if (n === 'si') actual = ''
            else if (n === 'rPh') fonetico++
            else if (n === 't') enT = true
        },
        cierra: (n) => {
            if (n === 'si') {
                guardados += (actual ?? '').length
                lista.push(actual ?? '')
                actual = null
            } else if (n === 'rPh') fonetico--
            else if (n === 't') enT = false
        },
        texto: (s) => {
            if (enT && !fonetico && actual != null) actual += s
        },
    })
    return lista
}

async function estilosFecha(zip, ruta) {
    const xml = await archivoDelZip(zip, ruta)
    const fechas = []
    if (!xml) return fechas
    const propios = new Map()
    let enCellXfs = false
    recorrerXml(xml, {
        abre: (n, a) => {
            if (n === 'numFmt') propios.set(Number(a.numFmtId), a.formatCode)
            else if (n === 'cellXfs') enCellXfs = true
            else if (n === 'xf' && enCellXfs) {
                const id = Number(a.numFmtId ?? 0)
                fechas.push(propios.has(id) ? esFormatoFecha(propios.get(id)) : FORMATOS_FECHA_BASE.has(id))
            }
        },
        cierra: (n) => {
            if (n === 'cellXfs') enCellXfs = false
        },
    })
    return fechas
}

/** Cuenta las celdas guardadas de un documento; pasado MAX_CELDAS se deja de leer. */
class Presupuesto {
    constructor() {
        this.celdas = MAX_CELDAS
        this.chars = MAX_TEXTO_CHARS
        this.agotado = false
    }
    /** Gasta `n` celdas y `chars` caracteres; false si ya no hay (lo que sigue no se guarda). */
    gastar(n = 1, chars = 0) {
        if (this.agotado) return false
        this.celdas -= n
        this.chars -= chars
        if (this.celdas < 0 || this.chars < 0) this.agotado = true
        return !this.agotado
    }
}

async function hojaXlsx(zip, ruta, { compartidos, fechas, base1904, presupuesto }) {
    const filas = []
    let fila = null
    let ultimaCol = -1
    let celda = null
    let destino = null // 'v' | 'f' | 't' (texto en línea)
    let fonetico = 0
    const existe = await recorrerEntrada(zip, ruta, {
        seguir: () => !presupuesto.agotado,
        abre: (n, a) => {
            if (n === 'row') {
                fila = []
                ultimaCol = -1
            } else if (n === 'c' && fila) {
                // Sin `r`, la celda va a continuación de la anterior (también si la anterior estaba vacía).
                const col = columnaDeRef(a.r) ?? ultimaCol + 1
                ultimaCol = col
                celda = { col, t: a.t ?? 'n', s: Number(a.s ?? 0), v: '', is: '', f: '' }
            } else if (celda && n === 'rPh') fonetico++
            else if (celda && n === 'v') destino = 'v'
            else if (celda && n === 'f') destino = 'f'
            else if (celda && n === 't') destino = 't'
        },
        cierra: (n) => {
            if (n === 'v' || n === 't' || n === 'f') destino = null
            else if (n === 'rPh') fonetico = Math.max(0, fonetico - 1)
            else if (n === 'c' && celda && fila) {
                // Sin valor guardado (archivo armado por un programa que no calcula), va la fórmula.
                let valor = valorCelda(celda, compartidos, fechas, base1904)
                if (valor === '' && celda.f) valor = `=${celda.f}`
                if (valor !== '' && celda.col < MAX_COLUMNAS && presupuesto.gastar(1, valor.length + 1)) fila[celda.col] = valor
                celda = null
                fonetico = 0
            } else if (n === 'row' && fila) {
                filas.push(fila)
                fila = null
            }
        },
        texto: (s) => {
            if (!celda || !destino) return
            if (destino === 'v') celda.v += s
            else if (destino === 'f') celda.f += s
            else if (!fonetico) celda.is += s
        },
    })
    return existe ? filas : null
}

function valorCelda(c, compartidos, fechas, base1904) {
    switch (c.t) {
        case 's':
            return compartidos[Number(c.v)] ?? ''
        case 'inlineStr':
            return c.is
        case 'str':
            return c.v
        case 'b':
            return c.v === '1' ? 'VERDADERO' : c.v === '0' ? 'FALSO' : c.v
        case 'e':
            return c.v
        case 'd':
            return c.v
        default: {
            if (c.v === '') return ''
            const n = Number(c.v)
            if (fechas[c.s] && Number.isFinite(n)) return fechaDeSerial(n, base1904) ?? numeroLimpio(c.v)
            return numeroLimpio(c.v)
        }
    }
}

function agregarLineas(salida, lineas) {
    if (!lineas.length) return salida.add('(vacía)\n\n')
    for (const l of lineas) {
        if (salida.lleno) return
        salida.add(`${l}\n`)
    }
    salida.add('\n')
}

/** Filas (arrays) → bloque CSV, sin filas vacías y sin las columnas vacías de la izquierda. */
function tablaCsv(filas) {
    const llenas = filas.filter((f) => f && f.some((v) => v != null && v !== ''))
    let primera = Infinity
    for (const f of llenas) {
        const i = f.findIndex((v) => v != null && v !== '')
        if (i >= 0 && i < primera) primera = i
    }
    if (!Number.isFinite(primera)) primera = 0
    return { lineas: llenas.map((f) => filaCsv(Array.from(f.slice(primera)))), cantidad: llenas.length }
}

export async function extraerXlsx(zip) {
    const wb = await archivoDelZip(zip, 'xl/workbook.xml')
    if (!wb) throw new DocumentoIlegible('no encuentro las hojas del Excel')
    const hojas = []
    let base1904 = false
    recorrerXml(wb, {
        abre: (n, a) => {
            if (n === 'workbookPr' && (a.date1904 === '1' || a.date1904 === 'true')) base1904 = true
            if (n === 'sheet') hojas.push({ nombre: a.name ?? `Hoja ${hojas.length + 1}`, rid: idRelacion(a), oculta: a.state && a.state !== 'visible' })
        },
    })
    const rels = await relaciones(zip, 'xl/_rels/workbook.xml.rels')
    let rutaCompartidos = 'xl/sharedStrings.xml'
    let rutaEstilos = 'xl/styles.xml'
    for (const r of rels.values()) {
        if (/\/sharedStrings$/.test(r.Type)) rutaCompartidos = rutaRelativa('xl/workbook.xml', r.Target)
        if (/\/styles$/.test(r.Type)) rutaEstilos = rutaRelativa('xl/workbook.xml', r.Target)
    }
    const compartidos = await textosCompartidos(zip, rutaCompartidos)
    const fechas = await estilosFecha(zip, rutaEstilos)
    const salida = new Acumulador()
    const presupuesto = new Presupuesto()
    const resumen = []
    for (const [i, h] of hojas.entries()) {
        if (salida.lleno || presupuesto.agotado) break
        const rel = rels.get(h.rid)
        const ruta = rel ? rutaRelativa('xl/workbook.xml', rel.Target) : `xl/worksheets/sheet${i + 1}.xml`
        const filas = await hojaXlsx(zip, ruta, { compartidos, fechas, base1904, presupuesto })
        if (filas == null) continue
        const { lineas, cantidad } = tablaCsv(filas)
        resumen.push({ hoja: h.nombre, filas: cantidad, ...(h.oculta ? { oculta: true } : {}) })
        salida.add(`## Hoja: ${h.nombre}${h.oculta ? ' (oculta)' : ''} (${cantidad} filas con datos)\n`)
        agregarLineas(salida, lineas)
    }
    return {
        formato: 'Excel',
        ...resumenHojas(resumen),
        texto: salida.toString().trim(),
        cortado: Boolean(salida.cortado || presupuesto.agotado || zip.cortado || compartidos.cortado),
    }
}

// ── OpenDocument (ods, odt, odp) ─────────────────────────────────────────────

const REPETICION_MAX = 1000

export async function extraerOds(zip) {
    const salida = new Acumulador()
    const presupuesto = new Presupuesto()
    const resumen = []
    let hoja = null
    let fila = null
    let celda = null
    let parrafos = 0
    const existe = await recorrerEntrada(zip, 'content.xml', {
        seguir: () => !presupuesto.agotado && !salida.lleno,
        abre: (n, a, vacia) => {
            if (n === 'table' && !hoja) hoja = { nombre: a.name ?? `Hoja ${resumen.length + 1}`, filas: [] }
            else if (n === 'table-row' && hoja) fila = { celdas: [], rep: Math.max(1, Number(a['number-rows-repeated']) || 1) }
            else if ((n === 'table-cell' || n === 'covered-table-cell') && fila) {
                celda = { rep: Math.max(1, Number(a['number-columns-repeated']) || 1), tipo: a['value-type'], valor: a['date-value'] ?? a['time-value'] ?? a['boolean-value'] ?? a.value, texto: '' }
                parrafos = 0
                if (vacia) cerrarCelda()
            } else if (celda && n === 'p') {
                if (parrafos++ > 0) celda.texto += '\n'
            } else if (celda && n === 's') celda.texto += ' '.repeat(Math.max(1, Math.min(100, Number(a.c) || 1)))
            else if (celda && n === 'tab') celda.texto += '\t'
            else if (celda && n === 'line-break') celda.texto += '\n'
        },
        cierra: (n) => {
            if ((n === 'table-cell' || n === 'covered-table-cell') && celda) cerrarCelda()
            else if (n === 'table-row' && fila && hoja) {
                const llenas = fila.celdas.filter((v) => v !== '').length
                const veces = llenas ? Math.min(fila.rep, REPETICION_MAX) : 1
                // La fila repetida es el mismo arreglo: no ocupa memoria, pero cada copia cuenta en el presupuesto.
                const chars = fila.celdas.reduce((t, v) => t + v.length + 1, 0)
                for (let i = 0; i < veces && (!llenas || presupuesto.gastar(llenas, chars)); i++) hoja.filas.push(fila.celdas)
                fila = null
            } else if (n === 'table' && hoja) cerrarHoja()
        },
        texto: (s) => {
            if (celda) celda.texto += s
        },
    })
    function cerrarHoja() {
        const { lineas, cantidad } = tablaCsv(hoja.filas)
        resumen.push({ hoja: hoja.nombre, filas: cantidad })
        salida.add(`## Hoja: ${hoja.nombre} (${cantidad} filas con datos)\n`)
        agregarLineas(salida, lineas)
        hoja = null
    }
    function cerrarCelda() {
        if (!fila) {
            celda = null
            return
        }
        let v = celda.texto
        if (celda.tipo === 'float' || celda.tipo === 'currency' || celda.tipo === 'percentage') v = celda.valor != null ? numeroLimpio(celda.valor) : v
        else if (celda.tipo === 'date' && celda.valor) v = celda.valor.replace(/T00:00:00(\.0+)?$/, '').replace('T', ' ').replace(/(\d\d:\d\d):00(\.0+)?$/, '$1')
        else if (celda.tipo === 'boolean' && celda.valor) v = celda.valor === 'true' ? 'VERDADERO' : 'FALSO'
        const veces = v !== '' ? Math.min(celda.rep, REPETICION_MAX) : Math.min(celda.rep, MAX_COLUMNAS)
        for (let i = 0; i < veces && fila.celdas.length < MAX_COLUMNAS; i++) fila.celdas.push(v)
        celda = null
    }
    if (!existe) throw new DocumentoIlegible('el archivo está dañado')
    // Si se dejó de leer a mitad de una hoja, va lo leído.
    if (hoja) cerrarHoja()
    return { formato: 'Hoja de cálculo OpenDocument', ...resumenHojas(resumen), texto: salida.toString().trim(), cortado: salida.cortado || presupuesto.agotado || zip.cortado }
}

/** Texto de un documento de texto o presentación OpenDocument (content.xml). */
export async function extraerOdf(zip, { presentacion = false } = {}) {
    const salida = new Acumulador()
    let diapositivas = 0
    let enCelda = 0
    let celdasEnFila = 0
    // Dentro de una celda, los párrafos se separan con un espacio, que se pone recién si sigue texto.
    let espacioPendiente = false
    const existe = await recorrerEntrada(zip, 'content.xml', {
        seguir: () => !salida.lleno,
        abre: (n, a) => {
            if (n === 'page' && presentacion) salida.add(`\n### Diapositiva ${++diapositivas}\n`)
            else if (n === 's') salida.add(' '.repeat(Math.max(1, Math.min(100, Number(a.c) || 1))))
            else if (n === 'tab') salida.add('\t')
            else if (n === 'line-break') salida.add('\n')
            else if (n === 'table-row') celdasEnFila = 0
            else if (n === 'table-cell') {
                if (celdasEnFila++ > 0) salida.add(' | ')
                enCelda++
                espacioPendiente = false
            }
        },
        cierra: (n) => {
            if (n === 'p' || n === 'h') {
                if (enCelda) espacioPendiente = true
                else salida.add('\n')
            } else if (n === 'table-cell') {
                enCelda--
                espacioPendiente = false
            } else if (n === 'table-row') salida.add('\n')
        },
        texto: (s) => {
            if (espacioPendiente) salida.add(' ')
            espacioPendiente = false
            salida.add(s)
        },
    })
    if (!existe) throw new DocumentoIlegible('el archivo está dañado')
    return {
        formato: presentacion ? 'Presentación OpenDocument' : 'Documento OpenDocument',
        ...(presentacion ? { diapositivas } : {}),
        texto: limpiarLineas(salida.toString()),
        cortado: salida.cortado || zip.cortado,
    }
}

// ── Word (docx) ──────────────────────────────────────────────────────────────

/** Texto de un XML de WordprocessingML (document.xml) o DrawingML (diapositivas). */
async function textoOoxml(zip, ruta, salida) {
    let enTexto = false
    let ignorar = 0
    let enTabs = 0
    let celdasEnFila = 0
    let enCelda = 0
    let espacioPendiente = false
    return recorrerEntrada(zip, ruta, {
        seguir: () => !salida.lleno,
        abre: (n, _a, vacia) => {
            if (n === 'Fallback' || n === 'delText' || n === 'instrText' || n === 'rPh') {
                if (!vacia) ignorar++
                return
            }
            if (ignorar) return
            if (n === 'tabs') {
                if (!vacia) enTabs++
            } else if (n === 't') enTexto = !vacia
            else if (n === 'tab' && enTabs) return
            else if (n === 'tab' && !enCelda) salida.add('\t')
            else if (n === 'tab') salida.add(' ')
            else if (n === 'br' || n === 'cr') salida.add('\n')
            else if (n === 'tr') celdasEnFila = 0
            else if (n === 'tc') {
                if (celdasEnFila++ > 0) salida.add(' | ')
                enCelda++
                espacioPendiente = false
            }
        },
        cierra: (n) => {
            if (n === 'Fallback' || n === 'delText' || n === 'instrText' || n === 'rPh') {
                if (ignorar) ignorar--
                return
            }
            if (ignorar) return
            if (n === 'tabs') enTabs = Math.max(0, enTabs - 1)
            else if (n === 't') enTexto = false
            else if (n === 'p') {
                if (enCelda) espacioPendiente = true
                else salida.add('\n')
            } else if (n === 'tc') {
                enCelda--
                espacioPendiente = false
            } else if (n === 'tr') salida.add('\n')
        },
        texto: (s) => {
            if (!enTexto || ignorar) return
            if (espacioPendiente) salida.add(' ')
            espacioPendiente = false
            salida.add(s)
        },
    })
}

export async function extraerDocx(zip) {
    const salida = new Acumulador()
    if (!(await textoOoxml(zip, 'word/document.xml', salida))) throw new DocumentoIlegible('no encuentro el texto del Word')
    return { formato: 'Word', texto: limpiarLineas(salida.toString()), cortado: salida.cortado || zip.cortado }
}

// ── PowerPoint (pptx) ────────────────────────────────────────────────────────

export async function extraerPptx(zip) {
    const pres = await archivoDelZip(zip, 'ppt/presentation.xml')
    const rels = await relaciones(zip, 'ppt/_rels/presentation.xml.rels')
    let rutas = []
    if (pres) {
        recorrerXml(pres, {
            abre: (n, a) => {
                const rel = n === 'sldId' ? rels.get(idRelacion(a)) : null
                if (rel) rutas.push(rutaRelativa('ppt/presentation.xml', rel.Target))
            },
        })
    }
    if (!rutas.length) {
        rutas = [...zip.entradas.keys()]
            .filter((k) => /^ppt\/slides\/slide\d+\.xml$/.test(k))
            .sort((a, b) => Number(a.match(/(\d+)\.xml$/)[1]) - Number(b.match(/(\d+)\.xml$/)[1]))
    }
    if (!rutas.length) throw new DocumentoIlegible('no encuentro las diapositivas')
    const salida = new Acumulador()
    for (const [i, ruta] of rutas.entries()) {
        if (salida.lleno) break
        if (!zip.entradas.has(ruta)) continue
        salida.add(`\n### Diapositiva ${i + 1}\n`)
        await textoOoxml(zip, ruta, salida)
    }
    return { formato: 'PowerPoint', diapositivas: rutas.length, texto: limpiarLineas(salida.toString()), cortado: salida.cortado || zip.cortado }
}

// ── PDF ──────────────────────────────────────────────────────────────────────

let pdfjs = null
async function cargarPdfjs() {
    if (pdfjs) return pdfjs
    // Sin @napi-rs/canvas (dependencia opcional, no se instala) pdfjs avisa por consola al cargar que no va a
    // poder dibujar. Para sacar el texto no hace falta: se callan esos avisos.
    const warn = console.warn
    const log = console.log
    console.warn = () => {}
    console.log = () => {}
    try {
        pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs')
    } finally {
        console.warn = warn
        console.log = log
    }
    return pdfjs
}

export async function extraerPdf(buf) {
    const { getDocument } = await cargarPdfjs()
    let tarea
    let doc
    try {
        tarea = getDocument({
            data: new Uint8Array(buf.buffer, buf.byteOffset, buf.length),
            isEvalSupported: false,
            disableFontFace: true,
            useSystemFonts: false,
            enableXfa: false,
            verbosity: 0,
        })
        doc = await tarea.promise
    } catch (err) {
        await tarea?.destroy().catch(() => {})
        if (err?.name === 'PasswordException') throw new DocumentoIlegible('el PDF está protegido con contraseña')
        throw new DocumentoIlegible('el PDF está dañado o no se puede abrir')
    }
    try {
        const salida = new Acumulador()
        const paginas = doc.numPages
        const hasta = Math.min(paginas, MAX_PAGINAS_PDF)
        let conTexto = 0
        for (let i = 1; i <= hasta && !salida.lleno; i++) {
            const pagina = await doc.getPage(i)
            const contenido = await pagina.getTextContent()
            let texto = ''
            for (const item of contenido.items) {
                if (typeof item.str !== 'string') continue
                texto += item.str
                if (item.hasEOL) texto += '\n'
            }
            pagina.cleanup()
            texto = limpiarLineas(texto)
            if (texto) conTexto++
            salida.add(`--- página ${i} ---\n${texto || '(sin texto)'}\n\n`)
        }
        const r = { formato: 'PDF', paginas, texto: salida.toString().trim(), cortado: salida.cortado || hasta < paginas }
        if (hasta < paginas) r.nota = `Se leyeron las primeras ${hasta} páginas de ${paginas}.`
        if (!conTexto) r.sinTexto = true
        return r
    } finally {
        await tarea.destroy().catch(() => {})
    }
}

// ── Qué es y cómo se lee ─────────────────────────────────────────────────────

const OLE = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])

/**
 * Lee un documento y devuelve `{ formato, texto, cortado, ...datos }`. Reconoce el formato por el contenido,
 * no por el nombre (WhatsApp a veces manda el tipo equivocado).
 */
export async function extraerTexto(buf) {
    if (buf.length >= 5 && buf.toString('latin1', 0, 5) === '%PDF-') return extraerPdf(buf)
    if (buf.length >= 8 && buf.subarray(0, 8).equals(OLE)) {
        throw new DocumentoIlegible('es un formato viejo de Office (xls, doc o ppt), que no leo; guardado como xlsx, docx o pptx sí')
    }
    if (buf.length >= 4 && buf.readUInt32LE(0) === 0x04034b50) {
        const zip = leerZip(buf)
        if (zip.entradas.has('xl/workbook.xml')) return await extraerXlsx(zip)
        if (zip.entradas.has('word/document.xml')) return await extraerDocx(zip)
        if (zip.entradas.has('ppt/presentation.xml')) return await extraerPptx(zip)
        const tipoOdf = zip.entradas.has('mimetype') ? (await archivoDelZip(zip, 'mimetype')).trim() : ''
        if (tipoOdf.startsWith('application/vnd.oasis.opendocument.')) {
            if (tipoOdf.endsWith('.spreadsheet')) return await extraerOds(zip)
            return await extraerOdf(zip, { presentacion: tipoOdf.endsWith('.presentation') })
        }
        throw new DocumentoIlegible('es un zip que no es un documento que yo lea')
    }
    throw new DocumentoIlegible('no reconozco el formato del archivo')
}
