// enviar_archivo del MCP: de dónde sale el archivo (lib/mcp-archivo.js) y cómo se encola (lib/mcp-envio.js).
// La cola es falsa y las descargas van a un servidor local: estos tests no mandan nada a WhatsApp ni salen a
// internet.

import { test, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'bot-mcp-archivo-'))
process.env.MCP_TOKEN = 'token-de-prueba'
process.env.MCP_ORG_IDS = 'personal,negocio'
process.env.PRIVATE_ORG_IDS = 'personal'
delete process.env.MCP_ENVIO
delete process.env.MCP_ENVIO_ORG_IDS
delete process.env.MCP_ARCHIVO_MAX_MB

const { saveMessage } = await import('../lib/store.js')
const { db } = await import('../lib/db.js')
const { atenderMensaje, setProveedorSesion } = await import('../lib/mcp.js')
const { setColaEnvio, __reiniciarTopesEnvio } = await import('../lib/mcp-envio.js')
const archivo = await import('../lib/mcp-archivo.js')
const { esIpPublica, desdeBase64, descargarUrl, obtenerArchivo, mimetypePorContenido, nombreSeguro, lookupSeguro, ErrorArchivo } = archivo

const ahora = Math.floor(Date.now() / 1000)
const GRUPO = '120363000000000099@g.us'
const PN = '595981000003@s.whatsapp.net'

saveMessage('personal', {
    key: { remoteJid: GRUPO, id: 'G1', fromMe: false, participant: PN },
    messageTimestamp: ahora - 60,
    message: { conversation: 'pasen el video' },
})

// Archivos mínimos con la cabecera real de cada formato.
const JPG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(200, 7)])
const PNG = Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), Buffer.alloc(200, 1)])
const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypisom', 'latin1'), Buffer.alloc(200, 2)])
const MP3 = Buffer.concat([Buffer.from('ID3', 'latin1'), Buffer.alloc(200, 3)])
const PDF = Buffer.concat([Buffer.from('%PDF-1.7\n', 'latin1'), Buffer.alloc(200, 4)])
const GIF = Buffer.concat([Buffer.from('GIF89a', 'latin1'), Buffer.alloc(200, 5)])

let encolados = []
let estadoFalso = { status: 'sent', messageId: 'WAMID1' }
setColaEnvio({
    encolar: (job) => {
        encolados.push({ ...job, tipo: 'texto' })
        return encolados.length
    },
    encolarArchivo: (job) => {
        encolados.push(job)
        return encolados.length
    },
    estado: () => estadoFalso,
})
setProveedorSesion(() => ({ isConnected: true, sock: {} }))

beforeEach(() => {
    encolados = []
    estadoFalso = { status: 'sent', messageId: 'WAMID1' }
    __reiniciarTopesEnvio()
    db.prepare('DELETE FROM mcp_envios').run()
    delete process.env.MCP_ENVIO
    delete process.env.MCP_ENVIO_POR_MIN
})

async function llamar(nombre, args) {
    const r = await atenderMensaje({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: nombre, arguments: args } })
    return r.error ? { rpcError: r.error } : { isError: r.result.isError, texto: r.result.content[0].text }
}

// ── Direcciones ──────────────────────────────────────────────────────────────

test('solo direcciones públicas: nada privado, local, de Tailscale ni de metadata', () => {
    for (const ip of ['8.8.8.8', '1.1.1.1', '142.250.0.1', '2606:4700:4700::1111', '2a00:1450:4001::1']) {
        assert.equal(esIpPublica(ip), true, ip)
    }
    for (const ip of [
        '127.0.0.1', '127.1.2.3', '10.0.0.5', '172.17.0.1', '172.31.255.255', '192.168.1.10', '100.64.0.1',
        '100.100.100.100', '169.254.169.254', '0.0.0.0', '224.0.0.1', '255.255.255.255', '198.18.0.1',
        '::1', '::', '::ffff:127.0.0.1', '::ffff:8.8.8.8', 'fe80::1', 'fd7a:115c:a1e0::1', 'fc00::1', 'ff02::1',
        '64:ff9b::a00:1', '2001:db8::1', '2002:a00:1::1', '2001:0:4136:e378::1', 'no-es-ip',
    ]) {
        assert.equal(esIpPublica(ip), false, ip)
    }
})

test('un nombre que resuelve a una dirección local no se conecta', async () => {
    const r = await new Promise((resolve) => lookupSeguro(esIpPublica)('localhost', {}, (err) => resolve(err)))
    assert.equal(r?.code, 'EDESTINO')
    const todas = await new Promise((resolve) => lookupSeguro(esIpPublica)('localhost', { all: true }, (err) => resolve(err)))
    assert.equal(todas?.code, 'EDESTINO')
})

test('los links que no son https públicos al 443 se rechazan sin conectar', async () => {
    const casos = {
        'http://example.com/a.jpg': /Solo se aceptan links https/,
        'https://127.0.0.1/a.jpg': /dirección interna/,
        'https://169.254.169.254/latest/meta-data/': /dirección interna/,
        'https://[::1]/a.jpg': /dirección interna/,
        'https://100.101.102.103/a.jpg': /dirección interna/,
        'https://localhost/a.jpg': /dirección interna/,
        'https://servidor.internal/a.jpg': /dirección interna/,
        'https://example.com:8443/a.jpg': /puerto estándar/,
        'https://usuario:clave@example.com/a.jpg': /usuario ni contraseña/,
        'file:///etc/passwd': /Solo se aceptan links https/,
        'no es un link': /no es una URL válida/,
    }
    let conexiones = 0
    const request = () => {
        conexiones++
        throw new Error('no tendría que conectar')
    }
    for (const [url, error] of Object.entries(casos)) {
        await assert.rejects(descargarUrl(url, { request }), (e) => e instanceof ErrorArchivo && error.test(e.message), url)
    }
    assert.equal(conexiones, 0)
})

// ── Descarga contra un servidor local ────────────────────────────────────────

const servidor = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x')
    if (u.pathname === '/foto') return res.writeHead(200, { 'Content-Type': 'image/jpeg' }).end(JPG)
    if (u.pathname === '/video') {
        return res
            .writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Disposition': 'attachment; filename="prueba reservas.mp4"' })
            .end(MP4)
    }
    if (u.pathname === '/r1') return res.writeHead(302, { Location: `https://127.0.0.1:${puerto}/foto` }).end()
    if (u.pathname === '/a-interna') return res.writeHead(302, { Location: `https://10.0.0.1:${puerto}/foto` }).end()
    if (u.pathname === '/a-http') return res.writeHead(301, { Location: `http://127.0.0.1:${puerto}/foto` }).end()
    if (u.pathname === '/bucle') return res.writeHead(302, { Location: '/bucle' }).end()
    if (u.pathname === '/grande') return res.writeHead(200, { 'Content-Length': String(5 * 1024 * 1024) }).end()
    if (u.pathname === '/grande-sin-largo') {
        res.writeHead(200, { 'Content-Type': 'video/mp4' })
        const parte = Buffer.alloc(64 * 1024, 9)
        let n = 0
        const t = setInterval(() => {
            if (res.destroyed || n++ > 200) return clearInterval(t)
            res.write(parte)
        }, 1)
        return
    }
    if (u.pathname === '/lento') return setTimeout(() => res.end(JPG), 2000)
    if (u.pathname === '/comprimido') return res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Encoding': 'gzip' }).end(MP4)
    if (u.pathname === '/pagina') return res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end('<!DOCTYPE html><html>hola</html>')
    if (u.pathname === '/pagina-disfrazada') return res.writeHead(200, { 'Content-Type': 'video/mp4' }).end('  <html><body>login</body></html>')
    res.writeHead(404).end()
})
await new Promise((r) => servidor.listen(0, '127.0.0.1', r))
const puerto = servidor.address().port
after(() => servidor.close())

// El servidor de prueba es http y local: se le pasa el transporte http y se permite solo 127.0.0.1.
const local = (extra = {}) => ({ request: http.request, puertos: [puerto], esIpPermitida: (ip) => ip === '127.0.0.1', ...extra })
const link = (p) => `https://127.0.0.1:${puerto}${p}`

test('baja un archivo y sigue redirecciones', async () => {
    const r = await descargarUrl(link('/r1'), local())
    assert.deepEqual(r.buffer, JPG)
    assert.equal(r.contentType, 'image/jpeg')
})

test('una redirección a una dirección interna o a http se corta', async () => {
    await assert.rejects(descargarUrl(link('/a-interna'), local()), /dirección interna/)
    await assert.rejects(descargarUrl(link('/a-http'), local()), /Solo se aceptan links https/)
    await assert.rejects(descargarUrl(link('/bucle'), local()), /redirige demasiadas veces/)
})

test('corta por tamaño (declarado o mientras baja), por tiempo y por error HTTP', async () => {
    await assert.rejects(descargarUrl(link('/grande'), local({ maxBytes: 1024 * 1024 })), /máximo de 1 MB/)
    await assert.rejects(descargarUrl(link('/grande-sin-largo'), local({ maxBytes: 1024 * 1024 })), /máximo de 1 MB/)
    await assert.rejects(descargarUrl(link('/lento'), local({ timeoutMs: 300 })), /tardó demasiado/)
    await assert.rejects(descargarUrl(link('/no-existe'), local()), /respondió 404/)
})

test('desde un link: nombre del Content-Disposition y tipo por el contenido', async () => {
    const a = await obtenerArchivo({ url: link('/video') }, local())
    assert.equal(a.tipo, 'video')
    assert.equal(a.mimetype, 'video/mp4')
    assert.equal(a.nombre, 'prueba reservas.mp4')
    assert.equal(a.origen, 'url')
    await assert.rejects(obtenerArchivo({ url: link('/pagina') }, local()), /página web, no un archivo/)
    await assert.rejects(obtenerArchivo({ url: link('/comprimido') }, local()), /comprimido/)
    await assert.rejects(obtenerArchivo({ url: link('/pagina-disfrazada'), tipo: 'video' }, local()), /página web, no un archivo/)
})

// ── Base64 y tipo ────────────────────────────────────────────────────────────

test('base64: acepta data URI, rechaza lo inválido y lo que pasa el tope', () => {
    assert.deepEqual(desdeBase64(JPG.toString('base64')).buffer, JPG)
    const d = desdeBase64(`data:application/pdf;base64,${PDF.toString('base64')}`)
    assert.deepEqual(d.buffer, PDF)
    assert.equal(d.mimeDeclarado, 'application/pdf')
    assert.throws(() => desdeBase64('esto no es base64!!'), /no es base64 válido/)
    assert.throws(() => desdeBase64(''), /vacío/)
    assert.throws(() => desdeBase64('data:image/png,abc'), /base64/)
    const grande = Buffer.alloc(2 * 1024 * 1024 + 10, 1).toString('base64')
    assert.throws(() => desdeBase64(grande, 2 * 1024 * 1024), /máximo de 2 MB/)
})

test('tipo y mimetype: el contenido manda; lo que WhatsApp no muestra como foto, video o audio va como documento', async () => {
    assert.equal(mimetypePorContenido(PNG), 'image/png')
    assert.equal(mimetypePorContenido(MP3), 'audio/mpeg')
    assert.equal(mimetypePorContenido(Buffer.from('hola mundo')), null)

    const foto = await obtenerArchivo({ contenidoBase64: PNG.toString('base64'), mimetype: 'video/mp4' })
    assert.equal(foto.tipo, 'imagen')
    assert.equal(foto.mimetype, 'image/png')
    assert.equal(foto.nombre, 'archivo.png')

    const gif = await obtenerArchivo({ contenidoBase64: GIF.toString('base64') })
    assert.equal(gif.tipo, 'documento')

    const pdfComoDoc = await obtenerArchivo({ contenidoBase64: PDF.toString('base64'), nombre: '../../etc/Presupuesto.pdf' })
    assert.equal(pdfComoDoc.tipo, 'documento')
    assert.equal(pdfComoDoc.nombre, 'Presupuesto.pdf')

    const csv = await obtenerArchivo({ contenidoBase64: Buffer.from('a,b\n1,2').toString('base64'), nombre: 'datos.csv' })
    assert.equal(csv.mimetype, 'text/csv')
    assert.equal(csv.tipo, 'documento')

    await assert.rejects(obtenerArchivo({ contenidoBase64: PDF.toString('base64'), tipo: 'video' }), /no sale como video/)
    await assert.rejects(obtenerArchivo({ contenidoBase64: JPG.toString('base64'), url: 'https://example.com/a' }), /de una sola forma/)
    await assert.rejects(obtenerArchivo({}), /de una sola forma/)
    await assert.rejects(obtenerArchivo({ contenidoBase64: JPG.toString('base64'), tipo: 'sticker' }), /"tipo" tiene que ser/)
    assert.equal(nombreSeguro('a\u0000b\nc.pdf', 'application/pdf'), 'abc.pdf')
    assert.equal(nombreSeguro('factura\u202Efdp.exe', 'application/octet-stream'), 'facturafdp.exe')

    // Word, Excel y PowerPoint son zip por dentro: sale lo declarado, no un "zip".
    const zip = Buffer.concat([Buffer.from('PK\x03\x04', 'latin1'), Buffer.alloc(100, 6)])
    const docx = await obtenerArchivo({ contenidoBase64: zip.toString('base64'), nombre: 'contrato.docx' })
    assert.equal(docx.mimetype, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document')
    assert.equal(docx.tipo, 'documento')
    const zipDeVerdad = await obtenerArchivo({ contenidoBase64: zip.toString('base64'), nombre: 'fotos.zip' })
    assert.equal(zipDeVerdad.mimetype, 'application/zip')
    // Una foto de iPhone (HEIC) no sale como video: va como documento.
    const heic = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypheic', 'latin1'), Buffer.alloc(100, 2)])
    const fotoIphone = await obtenerArchivo({ contenidoBase64: heic.toString('base64'), nombre: 'IMG_1.HEIC' })
    assert.equal(fotoIphone.mimetype, 'image/heic')
    assert.equal(fotoIphone.tipo, 'documento')
    // Un texto UTF-16 (BOM FF FE) no es un mp3.
    const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('notas', 'utf16le')])
    assert.equal(mimetypePorContenido(utf16), null)
})

// ── La herramienta ───────────────────────────────────────────────────────────

test('enviar_archivo encola la foto con su texto, por la misma cola', async () => {
    const r = await llamar('enviar_archivo', {
        orgId: 'personal',
        chat: GRUPO,
        contenidoBase64: JPG.toString('base64'),
        texto: 'Así queda la reserva',
        confirmadoPorElUsuario: true,
    })
    assert.equal(r.isError, false, r.texto)
    const datos = JSON.parse(r.texto)
    assert.equal(datos.estado, 'enviado')
    assert.equal(datos.archivo.tipo, 'imagen')
    assert.equal(datos.archivo.bytes, JPG.length)
    assert.equal(encolados.length, 1)
    const job = encolados[0]
    assert.equal(job.orgId, 'personal')
    assert.equal(job.phone, GRUPO)
    assert.equal(job.tipo, 'imagen')
    assert.equal(job.mimetype, 'image/jpeg')
    assert.equal(job.caption, 'Así queda la reserva')
    assert.deepEqual(Buffer.from(job.file, 'base64'), JPG)
    const fila = db.prepare('SELECT tipo, bytes, caracteres, job_id FROM mcp_envios').get()
    assert.deepEqual(fila, { tipo: 'imagen', bytes: JPG.length, caracteres: 20, job_id: 1 })
})

test('video, audio y documento salen con su tipo; el audio no lleva texto', async () => {
    process.env.MCP_ENVIO_POR_MIN = '10'
    for (const [buf, tipo, nombre] of [[MP4, 'video', 'v.mp4'], [MP3, 'audio', 'nota.mp3'], [PDF, 'documento', 'Presupuesto.pdf']]) {
        const r = await llamar('enviar_archivo', {
            orgId: 'personal', chat: PN, contenidoBase64: buf.toString('base64'), nombre, confirmadoPorElUsuario: true,
        })
        assert.equal(r.isError, false, r.texto)
        assert.equal(encolados.at(-1).tipo, tipo)
    }
    assert.equal(encolados.at(-1).fileName, 'Presupuesto.pdf')
    const conTexto = await llamar('enviar_archivo', {
        orgId: 'personal', chat: PN, contenidoBase64: Buffer.concat([MP3, Buffer.from('x')]).toString('base64'), texto: 'escuchá', confirmadoPorElUsuario: true,
    })
    assert.equal(conTexto.isError, true)
    assert.match(conTexto.texto, /no deja poner texto abajo de un audio/)
    assert.equal(encolados.length, 3)
})

test('sin el ok explícito, en una sesión no habilitada o con un archivo inválido no manda nada', async () => {
    const base = { chat: GRUPO, contenidoBase64: JPG.toString('base64') }
    const sinOk = await llamar('enviar_archivo', { ...base, orgId: 'personal', confirmadoPorElUsuario: false })
    assert.match(sinOk.texto, /No mandé nada/)
    const otra = await llamar('enviar_archivo', { ...base, orgId: 'negocio', confirmadoPorElUsuario: true })
    assert.equal(otra.isError, true)
    const roto = await llamar('enviar_archivo', { orgId: 'personal', chat: GRUPO, contenidoBase64: '%%%', confirmadoPorElUsuario: true })
    assert.match(roto.texto, /no es base64 válido. No mandé nada/)
    const interno = await llamar('enviar_archivo', { orgId: 'personal', chat: GRUPO, url: 'https://169.254.169.254/x', confirmadoPorElUsuario: true })
    assert.match(interno.texto, /dirección interna; no lo bajo. No mandé nada/)
    assert.equal(encolados.length, 0)
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM mcp_envios').get().n, 0)
})

test('con el tope agotado no baja el link ni decodifica nada', async () => {
    process.env.MCP_ENVIO_POR_MIN = '0'
    const r = await llamar('enviar_archivo', { orgId: 'personal', chat: GRUPO, url: 'https://8.8.8.8/video.mp4', confirmadoPorElUsuario: true })
    assert.equal(r.isError, true)
    assert.match(r.texto, /Tope de 0 mensajes por minuto desde el MCP. Probá de nuevo en 60 s. No mandé nada en este intento/)
    assert.equal(encolados.length, 0)
})

test('el mismo archivo al mismo chat no sale dos veces; el tope es compartido con los textos', async () => {
    const args = { orgId: 'personal', chat: GRUPO, contenidoBase64: JPG.toString('base64'), confirmadoPorElUsuario: true }
    await llamar('enviar_archivo', args)
    const otraVez = JSON.parse((await llamar('enviar_archivo', args)).texto)
    assert.equal(otraVez.repetido, true)
    assert.equal(encolados.length, 1)

    process.env.MCP_ENVIO_POR_MIN = '2'
    const texto = await llamar('enviar_mensaje', { orgId: 'personal', chat: GRUPO, texto: 'hola', confirmadoPorElUsuario: true })
    assert.equal(texto.isError, false, texto.texto)
    const frenado = await llamar('enviar_archivo', { ...args, contenidoBase64: PNG.toString('base64') })
    assert.equal(frenado.isError, true)
    assert.match(frenado.texto, /Tope de 2 mensajes por minuto/)
    assert.equal(encolados.length, 2)
})
