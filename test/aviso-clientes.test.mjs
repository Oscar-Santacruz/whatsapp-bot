// Señal a Claude cuando un cliente queda sin respuesta (lib/aviso-clientes.js). El fetch es falso: estos tests no
// llaman a nadie. Mensajes, nombres y números inventados.

import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'bot-aviso-'))
process.env.MCP_ORG_IDS = 'personal'
process.env.PRIVATE_ORG_IDS = 'personal'
process.env.MCP_TIMEZONE = 'America/Asuncion'

const GRUPO = '120363000000000001@g.us'
const OTRO = '120363000000000002@g.us'
const AJENO = '120363000000000003@g.us'
const CLIENTE = '595981000001@s.whatsapp.net'
const SECRETARIA = '595981000002@s.whatsapp.net'
const SECRETARIA_LID = '222222222222222@lid'
const AUTOMATICO = '595981000003@s.whatsapp.net'
const TOKEN = 'token-inventado'

const envBase = {
    AVISO_ORG_ID: 'personal',
    AVISO_GRUPOS: `${GRUPO}, ${OTRO}`,
    AVISO_RUTINA_ID: 'trig_01PRUEBA',
    AVISO_RUTINA_TOKEN: TOKEN,
    AVISO_EQUIPO: '595981000002',
    AVISO_IGNORAR: '595981000003',
}

const { db } = await import('../lib/db.js')
const { saveMessage, saveHistoryMessages } = await import('../lib/store.js')
const { guardarLidDeParticipante } = await import('../lib/nombres.js')
const { configAviso, revisarAvisos, arrancarAvisos, __reiniciarAvisosParaTests } = await import('../lib/aviso-clientes.js')

const MIN = 60_000
// Miércoles 23/12/2026, 11:00 en Asunción (UTC-3).
const T0 = Date.UTC(2026, 11, 23, 14, 0)

const insertar = db.prepare(`
    INSERT INTO message_store (org_id, remote_jid, message_id, from_me, message_json, participant, created_at, push_name, sent_at)
    VALUES ('personal', ?, ?, ?, ?, ?, ?, 'Nombre Inventado', ?)
`)
let n = 0
function llega(chat, de, message, enviado, llegada = enviado) {
    const cuerpo = typeof message === 'string' ? { conversation: message } : message
    insertar.run(chat, `M${++n}`, de === 'yo' ? 1 : 0, JSON.stringify(cuerpo), de === 'yo' ? null : de, llegada, enviado)
}

let pedidos = []
let responder
let conectada = true
globalThis.fetch = async (url, init) => {
    pedidos.push({ url: String(url), init, texto: JSON.parse(init.body).text })
    return responder()
}
const okRutina = () => Response.json({ type: 'routine_fire', claude_code_session_id: 'session_x' })
const errorRutina = (status, type, headers = {}) => () => Response.json({ type: 'error', error: { type } }, { status, headers })

beforeEach(async () => {
    for (const k of Object.keys(process.env)) if (k.startsWith('AVISO_')) delete process.env[k]
    Object.assign(process.env, envBase)
    db.exec('DELETE FROM message_store')
    __reiniciarAvisosParaTests()
    pedidos = []
    responder = okRutina
    db.exec('DELETE FROM chat_names')
    conectada = true
    clearInterval(arrancarAvisos(() => ({ isConnected: conectada })))
    await prender()
})

/** La sesión conecta, espera el minuto de asentarse y queda la marca de "desde acá miro". */
async function prender() {
    await revisarAvisos(T0 - 2 * MIN)
    await revisarAvisos(T0 - MIN)
}

test('un cliente sin respuesta a los 3 minutos dispara la rutina una sola vez', async () => {
    llega(GRUPO, CLIENTE, 'no me deja cerrar la caja', T0)
    await revisarAvisos(T0 + 2 * MIN)
    assert.equal(pedidos.length, 0)
    assert.deepEqual(await revisarAvisos(T0 + 3 * MIN), { enviado: true, chats: 1 })
    assert.equal(pedidos[0].url, 'https://api.anthropic.com/v1/claude_code/routines/trig_01PRUEBA/fire')
    assert.equal(pedidos[0].init.headers.Authorization, `Bearer ${TOKEN}`)
    for (const min of [4, 13, 60, 300]) await revisarAvisos(T0 + min * MIN)
    assert.equal(pedidos.length, 1)
})

test('la señal lleva grupo, cantidad y hora: nunca texto, nombre ni número', async () => {
    llega(GRUPO, CLIENTE, 'mi clave es secreta123', T0)
    llega(GRUPO, CLIENTE, { imageMessage: { caption: 'comprobante privado' } }, T0 + 1000)
    await revisarAvisos(T0 + 4 * MIN)
    assert.deepEqual(JSON.parse(pedidos[0].texto), {
        sesion: 'personal',
        zonaHoraria: 'America/Asuncion',
        chats: [{ chat: GRUPO, sinResponder: 2, desde: '11:00' }],
    })
    const todo = pedidos[0].init.body
    for (const privado of ['secreta', 'comprobante', 'Inventado', '595981000001']) assert.ok(!todo.includes(privado), privado)
})

test('no avisa si contestó el dueño, la secretaria (por número o @lid) o reaccionó alguno', async () => {
    // Así llega en un grupo que usa @lid: el número viene al lado, en la misma key.
    guardarLidDeParticipante('personal', { participant: SECRETARIA_LID, participantAlt: SECRETARIA })
    const respuestas = [
        ['yo', 'ya lo miro'],
        [SECRETARIA, 'ya lo miro'],
        [SECRETARIA_LID, 'ya lo miro'],
        ['yo', { reactionMessage: { text: '👍', key: {} } }],
    ]
    for (const [quien, mensaje] of respuestas) {
        db.exec('DELETE FROM message_store')
        llega(GRUPO, CLIENTE, 'no anda', T0)
        llega(GRUPO, quien, mensaje, T0 + MIN)
        await revisarAvisos(T0 + 10 * MIN)
        assert.equal(pedidos.length, 0, `${quien} ${JSON.stringify(mensaje)}`)
    }
})

test('una reacción del cliente, un ok, un aviso automático o un grupo que no está en la lista no avisan', async () => {
    llega(GRUPO, CLIENTE, 'ok gracias', T0)
    llega(GRUPO, CLIENTE, { reactionMessage: { text: '🙏', key: {} } }, T0)
    llega(GRUPO, AUTOMATICO, 'Resumen del día: 12 ventas', T0)
    llega(AJENO, CLIENTE, 'no anda nada', T0)
    llega(CLIENTE, CLIENTE, 'te escribo por privado', T0)
    await revisarAvisos(T0 + 10 * MIN)
    assert.equal(pedidos.length, 0)
})

test('varios grupos a la vez salen en una sola señal, el que espera hace más primero', async () => {
    llega(OTRO, CLIENTE, 'cuándo está?', T0)
    llega(GRUPO, CLIENTE, 'no anda', T0 + 1000)
    await revisarAvisos(T0 + 4 * MIN)
    assert.equal(pedidos.length, 1)
    assert.deepEqual(JSON.parse(pedidos[0].texto).chats.map((c) => c.chat), [OTRO, GRUPO])
})

test('lo que el cliente escribe después de un aviso se junta y avisa de nuevo pasada la pausa', async () => {
    llega(GRUPO, CLIENTE, 'no anda', T0)
    await revisarAvisos(T0 + 3 * MIN)
    llega(GRUPO, CLIENTE, 'hola?', T0 + 4 * MIN)
    await revisarAvisos(T0 + 8 * MIN)
    assert.equal(pedidos.length, 1)
    await revisarAvisos(T0 + 12 * MIN)
    assert.equal(pedidos.length, 2)
    assert.equal(JSON.parse(pedidos[1].texto).chats[0].sinResponder, 1)
})

test('de noche no avisa: sale todo junto a las 8', async () => {
    const noche = T0 + 12 * 60 * MIN // 23:00
    llega(GRUPO, CLIENTE, 'no anda', noche)
    llega(OTRO, CLIENTE, 'una consulta', noche + 60 * MIN)
    await revisarAvisos(noche + 2 * 60 * MIN)
    await revisarAvisos(T0 + (21 * 60 - 1) * MIN) // 07:59
    assert.equal(pedidos.length, 0)
    await revisarAvisos(T0 + 21 * 60 * MIN) // 08:00
    assert.equal(pedidos.length, 1)
    assert.equal(JSON.parse(pedidos[0].texto).chats.length, 2)
})

test('al prenderlo o al vincular no avisa lo viejo', async () => {
    __reiniciarAvisosParaTests()
    llega(GRUPO, CLIENTE, 'de antes de prenderlo', T0 - 30 * MIN)
    await prender()
    await revisarAvisos(T0 + 10 * MIN)
    assert.equal(pedidos.length, 0)
})

test('con la rutina en pausa más de un día el pendiente no se pierde', async () => {
    llega(GRUPO, CLIENTE, 'no anda', T0)
    responder = errorRutina(400, 'invalid_request_error')
    for (let h = 1; h <= 48; h++) await revisarAvisos(T0 + h * 60 * MIN)
    responder = okRutina
    assert.equal((await revisarAvisos(T0 + 49 * 60 * MIN)).enviado, true)
})

test('un mensaje que WhatsApp entrega tarde, con su hora vieja, también avisa', async () => {
    llega(GRUPO, CLIENTE, 'no anda', T0 + 5000)
    await revisarAvisos(T0 + 4 * MIN)
    llega(GRUPO, CLIENTE, 'URGENTE no puedo facturar', T0, T0 + 6 * MIN)
    await revisarAvisos(T0 + 14 * MIN)
    assert.equal(pedidos.length, 2)
    await revisarAvisos(T0 + 60 * MIN)
    assert.equal(pedidos.length, 2)
})

test('caída o recién conectada no avisa: puede faltar lo que se contestó desde el teléfono', async () => {
    llega(GRUPO, CLIENTE, 'no anda', T0)
    conectada = false
    await revisarAvisos(T0 + 5 * MIN)
    conectada = true
    await revisarAvisos(T0 + 6 * MIN)
    llega(GRUPO, 'yo', 'ya está', T0 + 2 * MIN, T0 + 6 * MIN + 5000)
    await revisarAvisos(T0 + 7 * MIN)
    await revisarAvisos(T0 + 20 * MIN)
    assert.equal(pedidos.length, 0)
})

test('el historial guarda quién escribió aunque venga fuera de la key', () => {
    const enviado = Math.floor(Date.now() / 1000) - 60
    saveHistoryMessages('personal', [
        { key: { remoteJid: GRUPO, id: 'H1', fromMe: false }, participant: SECRETARIA, messageTimestamp: enviado, message: { conversation: 'ya está' } },
    ])
    saveMessage('personal', { key: { remoteJid: GRUPO, id: 'V1', fromMe: false, participant: CLIENTE }, messageTimestamp: enviado, message: { conversation: 'hola' } })
    const filas = db.prepare(`SELECT message_id, participant FROM message_store ORDER BY message_id`).all()
    assert.deepEqual(filas.map((f) => [f.message_id, f.participant]), [['H1', SECRETARIA], ['V1', CLIENTE]])
})

test('si la señal salió pero no se pudo anotar, no se repite cada 30 segundos', async () => {
    llega(GRUPO, CLIENTE, 'no anda', T0)
    db.exec(`CREATE TEMP TRIGGER disco_lleno BEFORE UPDATE ON avisos_clientes BEGIN SELECT RAISE(ABORT, 'disk is full'); END`)
    try {
        for (let min = 3; min < 60; min++) await revisarAvisos(T0 + min * MIN)
    } finally {
        db.exec('DROP TRIGGER disco_lleno')
    }
    assert.equal(pedidos.length, 1)
})

test('un timeout cuenta para el tope por hora: pudo haber abierto una sesión', async () => {
    process.env.AVISO_MAX_POR_HORA = '2'
    llega(GRUPO, CLIENTE, 'no anda', T0)
    responder = () => { throw new DOMException('t', 'TimeoutError') }
    for (let min = 3; min < 60; min++) await revisarAvisos(T0 + min * MIN)
    assert.equal(pedidos.length, 2)
})

test('si la señal falla se reintenta con espera y no se pierde el pendiente', async () => {
    llega(GRUPO, CLIENTE, 'no anda', T0)
    responder = errorRutina(500, 'api_error')
    assert.equal((await revisarAvisos(T0 + 3 * MIN)).enviado, false)
    await revisarAvisos(T0 + 3.5 * MIN)
    assert.equal(pedidos.length, 1, 'todavía en la espera del reintento')
    responder = () => { throw new TypeError('fetch failed') }
    await revisarAvisos(T0 + 4 * MIN)
    assert.equal(pedidos.length, 2)
    responder = okRutina
    await revisarAvisos(T0 + 5 * MIN)
    assert.equal(pedidos.length, 2, 'el segundo fallo espera 2 minutos')
    assert.equal((await revisarAvisos(T0 + 6 * MIN)).enviado, true)
})

test('un 429 respeta Retry-After', async () => {
    llega(GRUPO, CLIENTE, 'no anda', T0)
    responder = errorRutina(429, 'rate_limit_error', { 'retry-after': '1200' })
    await revisarAvisos(T0 + 3 * MIN)
    responder = okRutina
    await revisarAvisos(T0 + 22 * MIN)
    assert.equal(pedidos.length, 1)
    await revisarAvisos(T0 + 23 * MIN)
    assert.equal(pedidos.length, 2)
})

test('pasado el tope por hora no dispara más; lo pendiente sale cuando se libera', async () => {
    process.env.AVISO_MAX_POR_HORA = '1'
    llega(GRUPO, CLIENTE, 'no anda', T0)
    await revisarAvisos(T0 + 3 * MIN)
    llega(OTRO, CLIENTE, 'una consulta', T0 + 5 * MIN)
    await revisarAvisos(T0 + 9 * MIN)
    await revisarAvisos(T0 + 40 * MIN)
    assert.equal(pedidos.length, 1)
    await revisarAvisos(T0 + 63 * MIN)
    assert.equal(pedidos.length, 2)
})

test('el token no aparece en ningún log, ni cuando falla', async (t) => {
    const lineas = []
    for (const nivel of ['log', 'warn', 'error']) t.mock.method(console, nivel, (...a) => lineas.push(a.join(' ')))
    clearInterval(arrancarAvisos(() => ({ isConnected: true })))
    llega(GRUPO, CLIENTE, 'no anda', T0)
    responder = errorRutina(401, 'authentication_error')
    await revisarAvisos(T0 + 3 * MIN)
    delete process.env.AVISO_RUTINA_ID
    assert.equal(arrancarAvisos(() => null), null)
    assert.ok(lineas.some((l) => l.includes('401 authentication_error')))
    assert.ok(lineas.some((l) => l.includes('falta AVISO_RUTINA_ID')))
    assert.ok(!lineas.join('\n').includes(TOKEN))
})

test('apagado sin configurar, a medias o con una sesión que el MCP no lee', async () => {
    const casos = [
        { AVISO_ORG_ID: 'otra-sesion' },
        { AVISO_GRUPOS: '595981000001@s.whatsapp.net' },
        { AVISO_GRUPOS: '' },
        { AVISO_RUTINA_ID: 'trig_x/../../otra' },
        { AVISO_RUTINA_TOKEN: '' },
        { AVISO_EQUIPO: '0981000002' },
        { AVISO_HORARIO: '22-6' },
        { AVISO_MAX_POR_HORA: '0' },
        { AVISO_ESPERA_S: 'tres' },
        { MCP_TIMEZONE: 'America/Capiata' },
    ]
    for (const env of casos) {
        Object.assign(process.env, envBase, env)
        assert.ok(configAviso().falta, JSON.stringify(env))
        llega(GRUPO, CLIENTE, 'no anda', T0)
        await revisarAvisos(T0 + 10 * MIN)
        for (const k of Object.keys(env)) delete process.env[k]
    }
    process.env.MCP_TIMEZONE = 'America/Asuncion'
    for (const k of Object.keys(envBase)) delete process.env[k]
    assert.deepEqual(configAviso(), { falta: null })
    assert.equal(arrancarAvisos(() => null), null)
    assert.equal(pedidos.length, 0)
})
