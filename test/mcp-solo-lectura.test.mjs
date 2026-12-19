// MCP de solo lectura (lib/mcp.js) y sesiones privadas (lib/private-orgs.js).
//
// El MCP lee message_store y nada más: solo puede ver las sesiones de MCP_ORG_IDS, exige MCP_TOKEN y no
// tiene herramientas que escriban. Las sesiones privadas guardan el history sync en vez de reenviarlo.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import http from 'node:http'

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'bot-mcp-'))
process.env.MCP_TOKEN = 'token-de-prueba'
process.env.MCP_ORG_IDS = 'personal'
process.env.PRIVATE_ORG_IDS = 'personal'
// Este archivo prueba el MCP sin envío: la sesión, aunque sea privada, no puede mandar.
process.env.MCP_ENVIO_ORG_IDS = ''

const express = (await import('express')).default
const { saveMessage, saveHistoryMessages } = await import('../lib/store.js')
const { atenderMensaje, resumirMensaje, montarMcp, tokenValido } = await import('../lib/mcp.js')
const { esOrgPrivada } = await import('../lib/private-orgs.js')
const { replayStoredMessage } = await import('../lib/whatsapp.js')

const ahora = Math.floor(Date.now() / 1000)
const CLIENTE = '595981111111@s.whatsapp.net'
const LID = '123456789@lid'

saveMessage('personal', {
    key: { remoteJid: CLIENTE, id: 'A1', fromMe: false },
    pushName: 'Juana Cliente',
    messageTimestamp: ahora - 600,
    message: { conversation: 'El auto llegó con la batería descargada, quiero hacer un reclamo' },
})
saveMessage('personal', {
    key: { remoteJid: CLIENTE, id: 'A2', fromMe: true },
    messageTimestamp: ahora - 300,
    message: { extendedTextMessage: { text: 'Ya lo vemos, disculpá' } },
})
// El mismo contacto escribe por @lid: el chat se junta con el del número.
saveMessage('personal', {
    key: { remoteJid: LID, remoteJidAlt: CLIENTE, id: 'A3', fromMe: false },
    pushName: 'Juana Cliente',
    messageTimestamp: ahora - 60,
    message: { audioMessage: { seconds: 12, ptt: true } },
})
// Otra sesión: el MCP no la ve.
saveMessage('flota', {
    key: { remoteJid: '595982222222@s.whatsapp.net', id: 'B1', fromMe: false },
    messageTimestamp: ahora - 60,
    message: { conversation: 'mensaje de otra sesión' },
})

async function llamar(name, args) {
    const r = await atenderMensaje({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
    return { isError: r.result.isError, datos: r.result.isError ? r.result.content[0].text : JSON.parse(r.result.content[0].text) }
}

test('initialize negocia la versión y anuncia solo herramientas', async () => {
    const r = await atenderMensaje({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {} } })
    assert.equal(r.result.protocolVersion, '2025-06-18')
    assert.deepEqual(Object.keys(r.result.capabilities), ['tools'])
    const raro = await atenderMensaje({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '1999-01-01' } })
    assert.ok(raro.result.protocolVersion)
})

test('las notificaciones no llevan respuesta', async () => {
    assert.equal(await atenderMensaje({ jsonrpc: '2.0', method: 'notifications/initialized' }), null)
})

test('todas las herramientas son de solo lectura', async () => {
    const r = await atenderMensaje({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
    const nombres = r.result.tools.map((t) => t.name).sort()
    assert.deepEqual(nombres, ['buscar_mensajes', 'descargar_adjunto', 'leer_chat', 'listar_chats', 'ver_adjunto', 'ver_contacto'])
    for (const t of r.result.tools) {
        assert.equal(t.annotations.readOnlyHint, true)
        assert.equal(t.annotations.destructiveHint, false)
        assert.equal(t.run, undefined)
        assert.equal(t.contenido, undefined)
    }
})

test('listar_chats junta el @lid con el número y muestra el último mensaje', async () => {
    const { datos } = await llamar('listar_chats', {})
    assert.equal(datos.sesion, 'personal')
    assert.equal(datos.chats.length, 1)
    const [c] = datos.chats
    assert.equal(c.chat, CLIENTE)
    assert.equal(c.numero, '595981111111')
    assert.equal(c.nombre, 'Juana Cliente')
    assert.equal(c.mensajes, 3)
    assert.equal(c.recibidos, 2)
    assert.equal(c.ultimoMensaje.tipo, 'nota de voz')
})

test('leer_chat por número trae el chat en orden, incluidos los del @lid', async () => {
    const { datos } = await llamar('leer_chat', { chat: '+595 981 111111' })
    assert.deepEqual(datos.mensajes.map((m) => m.id), ['A1', 'A2', 'A3'])
    assert.equal(datos.mensajes[0].de, 'Juana Cliente')
    assert.equal(datos.mensajes[1].de, 'yo')
})

test('buscar_mensajes ignora acentos y mayúsculas, y filtra por contacto', async () => {
    assert.equal((await llamar('buscar_mensajes', { texto: 'BATERIA' })).datos.cantidad, 1)
    assert.equal((await llamar('buscar_mensajes', { contacto: 'juana' })).datos.cantidad, 3)
    assert.equal((await llamar('buscar_mensajes', { texto: 'otra sesión' })).datos.cantidad, 0)
})

test('una sesión fuera de MCP_ORG_IDS no se puede leer', async () => {
    const r = await llamar('listar_chats', { orgId: 'flota' })
    assert.equal(r.isError, true)
    assert.match(r.datos, /no está habilitada/)
})

test('una herramienta desconocida es un error, no una escritura', async () => {
    const r = await atenderMensaje({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'enviar_mensaje', arguments: {} } })
    assert.equal(r.error.code, -32602)
})

test('resumirMensaje desenvuelve efímeros y descarta protocolo', () => {
    assert.deepEqual(resumirMensaje({ ephemeralMessage: { message: { conversation: 'hola' } } }), { tipo: 'texto', texto: 'hola' })
    assert.equal(resumirMensaje({ protocolMessage: { type: 0 } }), null)
    assert.equal(resumirMensaje({ reactionMessage: { text: '👍' } }), null)
})

test('el token se compara entero', () => {
    assert.equal(tokenValido('token-de-prueba'), true)
    assert.equal(tokenValido('token-de-prueb'), false)
    assert.equal(tokenValido(''), false)
    assert.equal(tokenValido(undefined), false)
})

test('sesión privada: el history sync se guarda (solo lo de la ventana) y el replay no sale', async () => {
    assert.equal(esOrgPrivada('personal'), true)
    assert.equal(esOrgPrivada('flota'), false)
    const guardados = saveHistoryMessages('personal', [
        { key: { remoteJid: '595983333333@s.whatsapp.net', id: 'H1', fromMe: false }, messageTimestamp: ahora - 3600, message: { conversation: 'viejo pero dentro' } },
        { key: { remoteJid: '595983333333@s.whatsapp.net', id: 'H2', fromMe: false }, messageTimestamp: ahora - 30 * 86400, message: { conversation: 'fuera de la ventana' } },
        { key: { remoteJid: 'status@broadcast', id: 'H3', fromMe: false }, messageTimestamp: ahora, message: { conversation: 'estado' } },
    ])
    assert.equal(guardados, 1)
    const r = await replayStoredMessage('personal', { key: { remoteJid: CLIENTE, id: 'A1', fromMe: false }, message: { conversation: 'x' } })
    assert.deepEqual(r, { ok: false, motivo: 'org_privada' })
})

async function servidor() {
    const app = express()
    app.use(express.json())
    montarMcp(app)
    const srv = http.createServer(app)
    await new Promise((r) => srv.listen(0, '127.0.0.1', r))
    return { srv, base: `http://127.0.0.1:${srv.address().port}` }
}

test('HTTP: sin token 401, con token en header o en la ruta responde, GET 405', async () => {
    const { srv, base } = await servidor()
    try {
        const cuerpo = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
        const h = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }
        assert.equal((await fetch(`${base}/mcp`, { method: 'POST', headers: h, body: cuerpo })).status, 401)
        assert.equal((await fetch(`${base}/mcp/otro`, { method: 'POST', headers: h, body: cuerpo })).status, 401)
        const conHeader = await fetch(`${base}/mcp`, { method: 'POST', headers: { ...h, Authorization: 'Bearer token-de-prueba' }, body: cuerpo })
        assert.equal(conHeader.status, 200)
        assert.equal((await conHeader.json()).result.tools.length, 6)
        const enRuta = await fetch(`${base}/mcp/token-de-prueba`, { method: 'POST', headers: h, body: cuerpo })
        assert.equal(enRuta.status, 200)
        const notif = await fetch(`${base}/mcp/token-de-prueba`, { method: 'POST', headers: h, body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) })
        assert.equal(notif.status, 202)
        assert.equal((await fetch(`${base}/mcp/token-de-prueba`)).status, 405)
    } finally {
        srv.close()
    }
})

test('HTTP: en un lote va un solo adjunto; los demás pedidos del lote se atienden', async () => {
    const { srv, base } = await servidor()
    try {
        const lote = [
            { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'ver_adjunto', arguments: { id: 'NO-EXISTE' } } },
            { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'descargar_adjunto', arguments: { id: 'NO-EXISTE' } } },
            { jsonrpc: '2.0', id: 3, method: 'tools/list' },
        ]
        const r = await fetch(`${base}/mcp/token-de-prueba`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(lote) })
        const [a, b, c] = await r.json()
        assert.equal(a.id, 1)
        assert.equal(b.result.isError, true)
        assert.match(b.result.content[0].text, /un solo adjunto/)
        assert.ok(c.result.tools.length > 0)
    } finally {
        srv.close()
    }
})

test('HTTP: sin MCP_TOKEN el endpoint no existe', async () => {
    const previo = process.env.MCP_TOKEN
    delete process.env.MCP_TOKEN
    const { srv, base } = await servidor()
    try {
        const r = await fetch(`${base}/mcp/token-de-prueba`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
        assert.equal(r.status, 404)
    } finally {
        process.env.MCP_TOKEN = previo
        srv.close()
    }
})
