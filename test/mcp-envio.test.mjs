// enviar_mensaje del MCP (lib/mcp-envio.js): solo para sesiones habilitadas, con ok explícito, por la cola
// y con tope. La cola es falsa: estos tests no mandan nada a WhatsApp.

import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'bot-mcp-envio-'))
process.env.MCP_TOKEN = 'token-de-prueba'
process.env.MCP_ORG_IDS = 'personal,negocio'
process.env.PRIVATE_ORG_IDS = 'personal'
delete process.env.MCP_ENVIO
delete process.env.MCP_ENVIO_ORG_IDS

const { saveMessage } = await import('../lib/store.js')
const { db } = await import('../lib/db.js')
const { atenderMensaje, setProveedorSesion } = await import('../lib/mcp.js')
const { envioHabilitado, setColaEnvio, chequearTope, __reiniciarTopesEnvio } = await import('../lib/mcp-envio.js')
const { guardarLids } = await import('../lib/nombres.js')

const ahora = Math.floor(Date.now() / 1000)
const GRUPO = '120363000000000099@g.us'
const LID = '333333333333333@lid'
const PN = '595981000003@s.whatsapp.net'

saveMessage('personal', {
    key: { remoteJid: GRUPO, id: 'G1', fromMe: false, participant: PN },
    messageTimestamp: ahora - 60,
    message: { conversation: 'pasen el link' },
})
saveMessage('personal', {
    key: { remoteJid: LID, id: 'P1', fromMe: false },
    pushName: 'Caro',
    messageTimestamp: ahora - 60,
    message: { conversation: 'hola' },
})
guardarLids('personal', [{ lid: LID, pn: PN }])

let encolados = []
let estadoFalso = { status: 'sent', messageId: 'WAMID1' }
setColaEnvio({
    encolar: (job) => {
        encolados.push(job)
        return encolados.length
    },
    estado: () => estadoFalso,
})
let conectada = true
setProveedorSesion(() => ({ isConnected: conectada, sock: {} }))

beforeEach(() => {
    encolados = []
    estadoFalso = { status: 'sent', messageId: 'WAMID1' }
    conectada = true
    __reiniciarTopesEnvio()
    delete process.env.MCP_ENVIO
    delete process.env.MCP_ENVIO_ORG_IDS
    delete process.env.MCP_ENVIO_POR_MIN
})

async function llamar(args) {
    const r = await atenderMensaje({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'enviar_mensaje', arguments: args } })
    return r.error ? { rpcError: r.error } : { isError: r.result.isError, texto: r.result.content[0].text }
}

test('habilitado por defecto solo para sesiones del MCP que además son privadas', () => {
    assert.equal(envioHabilitado('personal'), true)
    assert.equal(envioHabilitado('negocio'), false)
    process.env.MCP_ENVIO = 'off'
    assert.equal(envioHabilitado('personal'), false)
    delete process.env.MCP_ENVIO
    process.env.MCP_ENVIO_ORG_IDS = ''
    assert.equal(envioHabilitado('personal'), false)
    process.env.MCP_ENVIO_ORG_IDS = 'negocio'
    assert.equal(envioHabilitado('negocio'), true)
    assert.equal(envioHabilitado('personal'), false)
})

test('tools/list: aparece marcada como escritura; con MCP_ENVIO=off ni aparece ni se puede llamar', async () => {
    const lista = await atenderMensaje({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
    const h = lista.result.tools.find((t) => t.name === 'enviar_mensaje')
    assert.ok(h)
    assert.equal(h.annotations.readOnlyHint, false)
    assert.match(h.description, /MENSAJE REAL/)
    assert.equal(h.habilitada, undefined)
    const archivo = lista.result.tools.find((t) => t.name === 'enviar_archivo')
    assert.ok(archivo)
    assert.equal(archivo.annotations.readOnlyHint, false)
    assert.match(archivo.description, /ARCHIVO REAL/)
    const escriben = new Set(['enviar_mensaje', 'enviar_archivo'])
    for (const t of lista.result.tools.filter((t) => !escriben.has(t.name))) assert.equal(t.annotations.readOnlyHint, true)

    process.env.MCP_ENVIO = 'off'
    const sin = await atenderMensaje({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
    assert.equal(sin.result.tools.some((t) => t.name === 'enviar_mensaje'), false)
    assert.equal(sin.result.tools.some((t) => t.name === 'enviar_archivo'), false)
    const r = await llamar({ orgId: 'personal', chat: PN, texto: 'hola', confirmadoPorElUsuario: true })
    assert.equal(r.rpcError.code, -32602)
    assert.equal(encolados.length, 0)
})

test('sin el ok explícito no manda nada', async () => {
    const r = await llamar({ orgId: 'personal', chat: GRUPO, texto: 'hola', confirmadoPorElUsuario: false })
    assert.equal(r.isError, true)
    assert.match(r.texto, /No mandé nada/)
    assert.equal(encolados.length, 0)
})

test('una sesión no habilitada no puede mandar', async () => {
    const r = await llamar({ orgId: 'negocio', chat: PN, texto: 'hola', confirmadoPorElUsuario: true })
    assert.equal(r.isError, true)
    assert.equal(encolados.length, 0)
})

test('con la sesión desconectada no encola', async () => {
    conectada = false
    const r = await llamar({ orgId: 'personal', chat: GRUPO, texto: 'hola', confirmadoPorElUsuario: true })
    assert.match(r.texto, /no está conectada/)
    assert.equal(encolados.length, 0)
})

test('a un grupo conocido: encola por la cola y confirma que salió; queda registrado', async () => {
    const r = await llamar({ orgId: 'personal', chat: GRUPO, texto: 'Link de la reunión', confirmadoPorElUsuario: true })
    assert.equal(r.isError, false)
    const d = JSON.parse(r.texto)
    assert.equal(d.estado, 'enviado')
    assert.equal(d.messageId, 'WAMID1')
    assert.deepEqual(encolados, [{ orgId: 'personal', phone: GRUPO, message: 'Link de la reunión' }])
    const fila = db.prepare(`SELECT destino, caracteres FROM mcp_envios WHERE org_id = 'personal' ORDER BY id DESC`).get()
    assert.deepEqual(fila, { destino: GRUPO, caracteres: 18 })
})

test('a un @lid sale por su número', async () => {
    const r = await llamar({ orgId: 'personal', chat: LID, texto: 'hola Caro', confirmadoPorElUsuario: true })
    assert.equal(JSON.parse(r.texto).chat, PN)
    assert.equal(encolados[0].phone, PN)
})

test('a un grupo que el bot no conoce no manda', async () => {
    const r = await llamar({ orgId: 'personal', chat: '120363999999999999@g.us', texto: 'hola', confirmadoPorElUsuario: true })
    assert.match(r.texto, /No conozco ese grupo/)
    assert.equal(encolados.length, 0)
})

test('si WhatsApp lo rechaza, lo dice', async () => {
    estadoFalso = { status: 'failed', error: 'número sin WhatsApp' }
    const d = JSON.parse((await llamar({ orgId: 'personal', chat: PN, texto: 'hola', confirmadoPorElUsuario: true })).texto)
    assert.equal(d.estado, 'fallido')
    assert.equal(d.error, 'número sin WhatsApp')
})

test('tope por minuto', async () => {
    process.env.MCP_ENVIO_POR_MIN = '2'
    await llamar({ orgId: 'personal', chat: PN, texto: 'uno', confirmadoPorElUsuario: true })
    await llamar({ orgId: 'personal', chat: GRUPO, texto: 'dos', confirmadoPorElUsuario: true })
    const r = await llamar({ orgId: 'personal', chat: PN, texto: 'tres', confirmadoPorElUsuario: true })
    assert.match(r.texto, /Tope de 2 mensajes por minuto/)
    assert.equal(encolados.length, 2)
    assert.ok(chequearTope('personal').esperaS > 0)
})

test('texto vacío o muy largo no sale', async () => {
    assert.match((await llamar({ orgId: 'personal', chat: PN, texto: '   ', confirmadoPorElUsuario: true })).texto, /vacío/)
    assert.match((await llamar({ orgId: 'personal', chat: PN, texto: 'x'.repeat(4001), confirmadoPorElUsuario: true })).texto, /muy largo/)
    assert.equal(encolados.length, 0)
})

test('nunca a estados, listas de difusión ni canales', async () => {
    for (const chat of ['status@broadcast', '123@broadcast', '120363000000000001@newsletter']) {
        const r = await llamar({ orgId: 'personal', chat, texto: 'hola', confirmadoPorElUsuario: true })
        assert.equal(r.isError, true, chat)
        assert.match(r.texto, /persona o a un grupo/)
    }
    assert.equal(encolados.length, 0)
})

test('un número desconocido tiene que venir con código de país', async () => {
    const corto = await llamar({ orgId: 'personal', chat: '0981123456', texto: 'hola', confirmadoPorElUsuario: true })
    assert.match(corto.texto, /código de país/)
    assert.equal(encolados.length, 0)
    const completo = await llamar({ orgId: 'personal', chat: '+595 981 123456', texto: 'hola', confirmadoPorElUsuario: true })
    assert.equal(JSON.parse(completo.texto).chat, '595981123456@s.whatsapp.net')
    assert.equal(encolados.length, 1)
})

test('el mismo texto al mismo destino no sale dos veces (reintento del cliente)', async () => {
    const a = JSON.parse((await llamar({ orgId: 'personal', chat: GRUPO, texto: 'link: x', confirmadoPorElUsuario: true })).texto)
    const b = JSON.parse((await llamar({ orgId: 'personal', chat: GRUPO, texto: 'link: x', confirmadoPorElUsuario: true })).texto)
    assert.equal(encolados.length, 1)
    assert.equal(b.repetido, true)
    assert.equal(b.jobId, a.jobId)
    assert.equal(b.estado, 'enviado')
})

test('el texto sale tal cual, sin recortar', async () => {
    await llamar({ orgId: 'personal', chat: PN, texto: '  hola\n', confirmadoPorElUsuario: true })
    assert.equal(encolados[0].message, '  hola\n')
})
