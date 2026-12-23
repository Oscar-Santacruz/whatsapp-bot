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
    AVISO_RUTINA_ID: 'trig_01PRUEBA',
    AVISO_RUTINA_TOKEN: TOKEN,
}

const { db } = await import('../lib/db.js')
const { saveMessage, saveHistoryMessages } = await import('../lib/store.js')
const { guardarLidDeLaKey } = await import('../lib/nombres.js')
const { chatsVigilados, agregarALista, quitarDeLista, verLista } = await import('../lib/aviso-lista.js')
const { atenderMensaje } = await import('../lib/mcp.js')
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
let preguntas = []
let responderJev
let conectada = true
globalThis.fetch = async (url, init) => {
    if (String(url) === 'https://api.typesafe.ai/v1/systemone') {
        preguntas.push({ init, cuerpo: JSON.parse(init.body) })
        return responderJev(JSON.parse(init.body))
    }
    pedidos.push({ url: String(url), init, texto: JSON.parse(init.body).text })
    return responder()
}
const jevDice = (p) => () => Response.json({ model: 'jev-1.14.0', answers: { espera_respuesta: { type: 'noul', noul: p } } })
const okRutina = () => Response.json({ type: 'routine_fire', claude_code_session_id: 'session_x' })
const errorRutina = (status, type, headers = {}) => () => Response.json({ type: 'error', error: { type } }, { status, headers })

// Lo que WhatsApp dice de los grupos: `{ [jid]: { participants } }`, o una función que falla.
let metas = {}
let lecturas = 0
const sock = {
    user: { id: '595981000099:3@s.whatsapp.net', lid: '999999999999999:3@lid' },
    groupFetchAllParticipating: async () => {
        lecturas++
        return typeof metas === 'function' ? metas() : metas
    },
}
const enGrupo = (...ids) => ({ participants: ids.map((id) => (typeof id === 'string' ? { id } : id)) })

beforeEach(async () => {
    for (const k of Object.keys(process.env)) if (k.startsWith('AVISO_')) delete process.env[k]
    delete process.env.TYPESAFE_API_KEY
    Object.assign(process.env, envBase)
    db.exec('DELETE FROM message_store')
    db.exec('DELETE FROM outgoing_queue')
    db.exec('DELETE FROM avisos_lista')
    db.exec('DELETE FROM avisos_miembros')
    metas = { [AJENO]: enGrupo('595981000099@s.whatsapp.net') }
    lecturas = 0
    agregarALista('personal', [GRUPO, OTRO], 'cliente', T0 - 3 * MIN)
    agregarALista('personal', ['595981000002'], 'equipo')
    agregarALista('personal', ['595981000003'], 'ignorar')
    db.exec('DELETE FROM mcp_transcripciones')
    preguntas = []
    responderJev = jevDice(0.9)
    __reiniciarAvisosParaTests()
    pedidos = []
    responder = okRutina
    db.exec('DELETE FROM chat_names')
    conectada = true
    clearInterval(arrancarAvisos(() => ({ isConnected: conectada, sock })))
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
    guardarLidDeLaKey('personal', { participant: SECRETARIA_LID, participantAlt: SECRETARIA })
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

test('un privado de la lista avisa, esté guardado con el número o con su @lid; los demás privados no existen', async () => {
    const LID = '333333333333333@lid'
    quitarDeLista('personal', [GRUPO, OTRO])
    agregarALista('personal', ['+595 981 000001'], 'cliente', T0 - 3 * MIN)
    process.env.TYPESAFE_API_KEY = 'clave-jev'
    __reiniciarAvisosParaTests()
    guardarLidDeLaKey('personal', { remoteJid: LID, remoteJidAlt: CLIENTE })
    await prender()
    llega('595981000099@s.whatsapp.net', '595981000099@s.whatsapp.net', 'ma, comprás pan?', T0)
    await revisarAvisos(T0 + 5 * MIN)
    assert.equal(pedidos.length + preguntas.length, 0, 'un chat que no está en la lista no va ni a Jev')

    insertar.run(LID, 'P1', 0, JSON.stringify({ conversation: 'cuánto te debo?' }), null, T0 + 6 * MIN, T0 + 6 * MIN)
    await revisarAvisos(T0 + 9 * MIN)
    assert.deepEqual(JSON.parse(pedidos[0].texto).chats, [{ chat: CLIENTE, sinResponder: 1, desde: '11:06' }])
    assert.ok(!preguntas[0].init.body.includes('595981000001') && !preguntas[0].init.body.includes(LID.split('@')[0]))

    insertar.run(CLIENTE, 'P2', 0, JSON.stringify({ imageMessage: {} }), null, T0 + 30 * MIN, T0 + 30 * MIN)
    insertar.run(LID, 'P3', 1, JSON.stringify({ conversation: 'recibido!' }), null, T0 + 31 * MIN, T0 + 31 * MIN)
    await revisarAvisos(T0 + 40 * MIN)
    assert.equal(pedidos.length, 1, 'contestado por el otro jid del mismo chat')
})

test('la lista se cambia por el MCP, con el ok del usuario, y vale desde ese momento', async (t) => {
    let reloj = T0 + MIN
    t.mock.method(Date, 'now', () => reloj)
    const llamar = async (args) => (await atenderMensaje({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'clientes_aviso', arguments: args } })).result
    const herramientas = async () => (await atenderMensaje({ jsonrpc: '2.0', id: 1, method: 'tools/list' })).result.tools.map((t) => t.name)

    assert.equal((await llamar({ accion: 'agregar', chats: [AJENO] })).isError, true, 'sin confirmación no cambia')
    llega(AJENO, CLIENTE, 'de antes de agregarlo', T0)
    assert.equal(JSON.parse((await llamar({ accion: 'agregar', chats: [AJENO], confirmadoPorElUsuario: true })).content[0].text).cambios, 1)
    await revisarAvisos(T0 + 10 * MIN)
    await revisarAvisos(T0 + 20 * MIN)
    assert.equal(pedidos.length, 0, 'lo que ya estaba no avisa')
    llega(AJENO, CLIENTE, 'no anda', T0 + 21 * MIN)
    await revisarAvisos(T0 + 24 * MIN)
    assert.equal(pedidos.length, 1)

    await llamar({ accion: 'quitar', chats: [AJENO], confirmadoPorElUsuario: true })
    llega(AJENO, CLIENTE, 'sigue sin andar', T0 + 50 * MIN)
    await revisarAvisos(T0 + 60 * MIN)
    assert.equal(pedidos.length, 1, 'fuera de la lista no se mira más')

    // Uno mal escrito no deja la mitad cargada.
    const antes = verLista('personal')
    for (const args of [{ chats: ['595981000055', '0981000056'] }, { chats: ['222222222222222@lid'] }, { chats: ['222222222222222'] }, { chats: ['5950981000001'] }, { chats: [] }, { chats: [OTRO], rol: 'equipo' }, { chats: ['595981000055'], rol: 'jefe' }]) {
        assert.equal((await llamar({ accion: 'agregar', confirmadoPorElUsuario: true, ...args })).isError, true, JSON.stringify(args))
    }
    assert.deepEqual(verLista('personal'), antes)
    assert.ok((await herramientas()).includes('clientes_aviso'))
    process.env.AVISO_ORG_ID = 'otra-sesion'
    assert.ok(!(await herramientas()).includes('clientes_aviso'), 'sin una sesión que el MCP lea, no existe')
})

test('un cliente agregado durante una pausa o con la sesión caída no pierde lo que escribe en el medio', async () => {
    process.env.AVISO_MAX_POR_HORA = '1'
    llega(GRUPO, CLIENTE, 'no anda', T0)
    await revisarAvisos(T0 + 3 * MIN)
    llega(OTRO, CLIENTE, 'una consulta', T0 + 4 * MIN)
    await revisarAvisos(T0 + 9 * MIN) // tope cumplido: pausa hasta pasada la hora
    agregarALista('personal', [AJENO], 'cliente', T0 + 10 * MIN)
    llega(AJENO, CLIENTE, 'no puedo facturar', T0 + 15 * MIN)
    await revisarAvisos(T0 + 64 * MIN)
    assert.deepEqual(JSON.parse(pedidos.at(-1).texto).chats.map((c) => c.chat), [OTRO, AJENO])
})

test('un mensaje propio no mezcla el chat del cliente con las notas del dueño', async () => {
    const [LID, LID_DUENO, DUENO] = ['333333333333333@lid', '444444444444444@lid', '595981000009@s.whatsapp.net']
    quitarDeLista('personal', [GRUPO, OTRO])
    agregarALista('personal', ['595981000001'], 'cliente', T0 - 3 * MIN)
    guardarLidDeLaKey('personal', { remoteJid: LID, remoteJidAlt: CLIENTE, fromMe: false })
    // Ecos de lo que el dueño manda desde el teléfono: el alternativo es el suyo, no el del cliente.
    guardarLidDeLaKey('personal', { remoteJid: CLIENTE, remoteJidAlt: LID_DUENO, fromMe: true })
    guardarLidDeLaKey('personal', { remoteJid: LID, remoteJidAlt: DUENO, fromMe: true })
    process.env.TYPESAFE_API_KEY = 'clave-jev'
    insertar.run(LID, 'P1', 0, JSON.stringify({ conversation: 'no me deja cobrar' }), null, T0, T0)
    insertar.run(LID_DUENO, 'P2', 1, JSON.stringify({ conversation: 'NOTA MIA' }), null, T0 + MIN, T0 + MIN)
    assert.equal((await revisarAvisos(T0 + 5 * MIN)).enviado, true)
    assert.ok(!preguntas[0].init.body.includes('NOTA MIA'))
})

test('un mensaje tardío no hereda el no que Jev dio por otro', async () => {
    process.env.TYPESAFE_API_KEY = 'clave-jev'
    llega(GRUPO, CLIENTE, 'quedó perfecto', T0 + 5000)
    responderJev = jevDice(0.01)
    await revisarAvisos(T0 + 4 * MIN)
    responderJev = jevDice(0.99)
    llega(GRUPO, CLIENTE, 'URGENTE no puedo facturar', T0, T0 + 6 * MIN)
    await revisarAvisos(T0 + 10 * MIN)
    assert.equal(pedidos.length, 1)
    assert.equal(preguntas.length, 2)
})

test('dos chats con el mismo id de mensaje: el no de uno no pisa el sí del otro', async () => {
    process.env.TYPESAFE_API_KEY = 'clave-jev'
    const poner = (chat, texto) => insertar.run(chat, 'REPETIDO', 0, JSON.stringify({ conversation: texto }), CLIENTE, T0, T0)
    poner(GRUPO, 'no puedo facturar')
    poner(OTRO, 'quedó perfecto')
    responderJev = () => jevDice(preguntas.at(-1).init.body.includes('no puedo facturar') ? 0.99 : 0.01)()
    await revisarAvisos(T0 + 3 * MIN)
    assert.deepEqual(JSON.parse(pedidos[0].texto).chats.map((c) => c.chat), [GRUPO])
})

test('un mensaje ya decidido que WhatsApp reentrega no avisa de nuevo', async () => {
    llega(GRUPO, CLIENTE, 'no anda', T0)
    await revisarAvisos(T0 + 3 * MIN)
    for (const min of [20, 40, 60]) {
        db.prepare(`UPDATE message_store SET created_at = ? WHERE message_id = ?`).run(T0 + min * MIN, `M${n}`)
        await revisarAvisos(T0 + (min + 10) * MIN)
    }
    assert.equal(pedidos.length, 1)
})

test('si el equipo contesta mientras se le pregunta a Jev, la señal no sale', async () => {
    process.env.TYPESAFE_API_KEY = 'clave-jev'
    llega(GRUPO, CLIENTE, 'no anda', T0)
    responderJev = () => {
        llega(GRUPO, 'yo', 'ya lo veo', T0 + 3 * MIN)
        return jevDice(0.99)()
    }
    assert.equal((await revisarAvisos(T0 + 3 * MIN)).enviado, false)
    assert.equal(pedidos.length, 0)
})

test('de un contacto, una ubicación o un documento, a Jev le llega solo el tipo', async () => {
    process.env.TYPESAFE_API_KEY = 'clave-jev'
    llega(GRUPO, CLIENTE, { contactMessage: { displayName: 'María Inventada' } }, T0 - 30_000)
    llega(GRUPO, CLIENTE, { documentMessage: { fileName: 'Cédula Inventada.pdf' } }, T0 - 29_000)
    llega(GRUPO, CLIENTE, { locationMessage: { name: 'Casa Inventada' } }, T0 - 28_000)
    llega(GRUPO, 'yo', 'recibido', T0 - 20_000)
    llega(GRUPO, CLIENTE, 'y cuándo está?', T0)
    await revisarAvisos(T0 + 3 * MIN)
    assert.deepEqual(preguntas[0].cuerpo.state.charla_previa.map((m) => m.texto), ['[contacto]', '[documento]', '[ubicación]', 'recibido'])
})

test('clientes_aviso dice si el aviso anda: apagado, con Jev y con la última falla', async () => {
    const ver = async () => JSON.parse((await atenderMensaje({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'clientes_aviso', arguments: {} } })).result.content[0].text).aviso
    delete process.env.AVISO_RUTINA_TOKEN
    arrancarAvisos(() => ({ isConnected: true }))
    const { gruposLeidos, ...apagado } = await ver()
    assert.ok(gruposLeidos)
    assert.deepEqual(apagado, { activo: false, motivo: 'falta AVISO_RUTINA_TOKEN', conJev: false, sesionConectada: true, ultimaSenal: null, ultimaFalla: null, ultimaFallaJev: null, miembrosSinNumero: 0 })
    process.env.AVISO_RUTINA_TOKEN = TOKEN
    process.env.TYPESAFE_API_KEY = 'clave-jev'
    clearInterval(arrancarAvisos(() => ({ isConnected: true })))
    llega(GRUPO, CLIENTE, 'no anda', T0)
    responder = errorRutina(404, 'not_found_error')
    await revisarAvisos(T0 + 3 * MIN)
    const estado = await ver()
    assert.equal(estado.activo && estado.conJev, true)
    assert.match(estado.ultimaFalla.motivo, /404 not_found_error/)
    responder = okRutina
    await revisarAvisos(T0 + 5 * MIN)
    assert.equal((await ver()).ultimaFalla, null)
})

test('clientes_aviso muestra la sesión caída, a Jev fallando y un error interno', async (t) => {
    const { estado } = await import('../lib/aviso-lista.js')
    process.env.TYPESAFE_API_KEY = 'clave-jev'
    llega(GRUPO, CLIENTE, 'no anda', T0)
    responderJev = () => new Response('no', { status: 401 })
    await revisarAvisos(T0 + 3 * MIN)
    assert.equal(estado.sesionConectada, true)
    assert.match(estado.ultimaFallaJev.motivo, /401/)
    t.mock.method(JSON, 'stringify', () => { throw new Error('roto') })
    await revisarAvisos(T0 + 30 * MIN)
    t.mock.restoreAll()
    assert.match(estado.ultimaFalla.motivo, /error interno \(roto\)/)
    clearInterval(arrancarAvisos(() => null))
    await revisarAvisos(T0 + 31 * MIN)
    assert.equal(estado.sesionConectada, false)
})

test('se mira el privado de quien está en un grupo de clientes, no el de los nuestros ni el del dueño', async () => {
    const [NUEVA, NUESTRA, DUENO] = ['595981000050@s.whatsapp.net', '595981000002@s.whatsapp.net', '595981000099@s.whatsapp.net']
    metas = {
        [GRUPO]: enGrupo({ id: '555555555555555@lid', phoneNumber: NUEVA }, NUESTRA, '595981000003@s.whatsapp.net', { id: '999999999999999@lid', phoneNumber: DUENO }),
        [AJENO]: enGrupo('595981000060@s.whatsapp.net'), // un grupo que no está en la lista
    }
    await revisarAvisos(T0 + 60 * MIN)
    assert.deepEqual(chatsVigilados('personal'), [GRUPO, OTRO, NUEVA].sort())
    for (const chat of [NUEVA, NUESTRA, DUENO, '595981000003@s.whatsapp.net', '595981000060@s.whatsapp.net']) llega(chat, null, 'no anda', T0 + 61 * MIN)
    await revisarAvisos(T0 + 65 * MIN)
    assert.deepEqual(JSON.parse(pedidos[0].texto).chats.map((c) => c.chat), [NUEVA])
})

test('los grupos se leen una vez por hora: quien entra se suma con lo que escribió desde la última lectura y quien sale deja de mirarse', async () => {
    const [ANA, BETO] = ['595981000050@s.whatsapp.net', '595981000051@s.whatsapp.net']
    metas = { [GRUPO]: enGrupo(ANA) }
    await revisarAvisos(T0 + 60 * MIN)
    const antes = lecturas
    metas = { [GRUPO]: enGrupo(BETO) }
    llega(BETO, null, 'hola, soy nuevo, no puedo entrar', T0 + 80 * MIN)
    await revisarAvisos(T0 + 90 * MIN)
    assert.equal(lecturas, antes)
    await revisarAvisos(T0 + 121 * MIN)
    assert.equal(lecturas, antes + 1)
    assert.deepEqual(JSON.parse(pedidos[0].texto).chats.map((c) => c.chat), [BETO])
    llega(ANA, null, 'ya no soy cliente', T0 + 122 * MIN)
    await revisarAvisos(T0 + 126 * MIN)
    assert.equal(pedidos.length, 1)
})

test('si los grupos no se pueden leer, o falta un número, no se deja de mirar a nadie', async (t) => {
    const ANA = '595981000050@s.whatsapp.net'
    metas = { [GRUPO]: enGrupo(ANA) }
    await revisarAvisos(T0 + 60 * MIN)
    const respuestas = [() => { throw new Error('rate-overlimit') }, () => null, () => ({}), () => ({ [AJENO]: enGrupo(ANA) }), () => ({ [GRUPO]: enGrupo() }), () => ({ [GRUPO]: enGrupo('777777777777777@lid') })]
    for (const [i, r] of respuestas.entries()) {
        metas = r
        await revisarAvisos(T0 + (125 + i * 65) * MIN)
        assert.ok(chatsVigilados('personal').includes(ANA), `caso ${i}`)
    }
    t.mock.timers.enable({ apis: ['setTimeout'] })
    metas = () => new Promise(() => {})
    const pasada = revisarAvisos(T0 + 600 * MIN)
    await new Promise(setImmediate)
    t.mock.timers.tick(15_000)
    await pasada
    assert.ok(chatsVigilados('personal').includes(ANA))
})

test('quien sale del grupo deja de mirarse aunque quede otro sin número, solo el dueño, o el dueño ya no esté', async () => {
    const ANA = '595981000050@s.whatsapp.net'
    const conLid = { id: '555555555555555@lid', phoneNumber: ANA }
    const otras = { [AJENO]: enGrupo('595981000099@s.whatsapp.net') }
    const salidas = [
        [{ [GRUPO]: enGrupo('777777777777777@lid') }, 1],
        [{ [GRUPO]: enGrupo('595981000099@s.whatsapp.net') }, 1],
        [otras, 3],
    ]
    let min = 60
    for (const [despues, veces] of salidas) {
        metas = { [GRUPO]: enGrupo(conLid) }
        await revisarAvisos(T0 + min * MIN)
        assert.ok(chatsVigilados('personal').includes(ANA))
        metas = despues
        for (let i = 0; i < veces; i++) await revisarAvisos(T0 + (min += 61) * MIN)
        assert.ok(!chatsVigilados('personal').includes(ANA), JSON.stringify(despues))
        min += 61
    }
})

test('quien pasa de un grupo de clientes a otro conserva lo pendiente y no repite lo avisado', async () => {
    const ANA = '595981000050@s.whatsapp.net'
    metas = { [GRUPO]: enGrupo(ANA), [OTRO]: enGrupo('595981000099@s.whatsapp.net') }
    await revisarAvisos(T0 + 60 * MIN)
    llega(ANA, null, 'ya avisado', T0 + 62 * MIN)
    await revisarAvisos(T0 + 66 * MIN)
    assert.equal(pedidos.length, 1)
    llega(ANA, null, 'pendiente', T0 + 119 * MIN)
    metas = { [GRUPO]: enGrupo('595981000099@s.whatsapp.net'), [OTRO]: enGrupo(ANA) }
    await revisarAvisos(T0 + 121 * MIN)
    await revisarAvisos(T0 + 123 * MIN)
    assert.equal(pedidos.length, 2)
    assert.equal(JSON.parse(pedidos[1].texto).chats[0].sinResponder, 1)
})

test('agregar otro grupo, o reiniciar, no pierde a quien acababa de entrar a uno que ya estaba', async () => {
    const [ANA, BETO] = ['595981000050@s.whatsapp.net', '595981000051@s.whatsapp.net']
    metas = { [GRUPO]: enGrupo('595981000099@s.whatsapp.net') }
    await revisarAvisos(T0 + 60 * MIN)
    metas = { [GRUPO]: enGrupo(ANA), [AJENO]: enGrupo(BETO) }
    llega(ANA, null, 'recién entro', T0 + 80 * MIN)
    llega(BETO, null, 'antes de ser cliente', T0 + 81 * MIN)
    agregarALista('personal', [AJENO], 'cliente', T0 + 82 * MIN)
    await revisarAvisos(T0 + 90 * MIN)
    assert.deepEqual(JSON.parse(pedidos[0].texto).chats.map((c) => c.chat), [ANA])
    // Reinicio: lo que estaba en memoria se pierde, la hora de la última lectura no.
    const CARO = '595981000052@s.whatsapp.net'
    llega(CARO, null, 'hola', T0 + 95 * MIN)
    metas = { [GRUPO]: enGrupo(ANA, CARO), [AJENO]: enGrupo(BETO) }
    const marcas = db.prepare('SELECT * FROM avisos_clientes').all()
    __reiniciarAvisosParaTests()
    for (const m of marcas) db.prepare(`INSERT INTO avisos_clientes (${Object.keys(m).join()}) VALUES (${Object.keys(m).map((k) => '@' + k).join()})`).run(m)
    clearInterval(arrancarAvisos(() => ({ isConnected: true, sock })))
    await revisarAvisos(T0 + 100 * MIN)
    await revisarAvisos(T0 + 102 * MIN)
    assert.deepEqual(JSON.parse(pedidos[1].texto).chats.map((c) => c.chat), [CARO])
})

test('quitar a alguien que está en un grupo de clientes dice que sigue, y con ignorar queda afuera', async () => {
    const ANA = '595981000050@s.whatsapp.net'
    metas = { [GRUPO]: enGrupo(ANA) }
    await revisarAvisos(T0 + 60 * MIN)
    assert.throws(() => quitarDeLista('personal', [ANA]), /Sigue por estar en un grupo de clientes.*ignorar/)
    agregarALista('personal', [ANA], 'ignorar')
    assert.ok(!chatsVigilados('personal').includes(ANA))
    quitarDeLista('personal', [ANA])
    assert.ok(chatsVigilados('personal').includes(ANA))
    quitarDeLista('personal', [GRUPO])
    assert.deepEqual(chatsVigilados('personal'), [OTRO])
})

test('si no se puede preparar la base, el aviso queda apagado y el bot sigue', (t) => {
    t.mock.method(db, 'exec', () => { throw new Error('database or disk is full') })
    assert.equal(arrancarAvisos(() => null), null)
})

test('lo que mandó el propio bot por la línea del cliente no cuenta, aunque salga del número con el que escribe', async () => {
    const encolar = db.prepare(`INSERT INTO outgoing_queue (org_id, phone, kind, status, created_at, sent_message_id) VALUES ('org-del-cliente', ?, 'image', 'sent', ?, ?)`)
    llega(GRUPO, CLIENTE, { imageMessage: {} }, T0)
    encolar.run(GRUPO, T0, `M${n}`)
    await revisarAvisos(T0 + 5 * MIN)
    assert.equal(pedidos.length, 0)
    llega(GRUPO, CLIENTE, { imageMessage: {} }, T0 + 6 * MIN)
    await revisarAvisos(T0 + 10 * MIN)
    assert.equal(pedidos.length, 1, 'la misma foto escrita por la persona sí avisa')
})

test('un no firme de Jev no avisa y no se le vuelve a preguntar; lo siguiente que escribe sí se mira', async () => {
    process.env.TYPESAFE_API_KEY = 'clave-jev'
    llega(GRUPO, 'yo', 'ya quedó, fijate', T0 - 30_000)
    llega(GRUPO, CLIENTE, 'quedó perfecto el reporte', T0)
    responderJev = jevDice(0.05)
    for (const min of [3, 4, 20, 60]) await revisarAvisos(T0 + min * MIN)
    assert.equal(pedidos.length, 0)
    assert.equal(preguntas.length, 1)
    responderJev = jevDice(0.95)
    llega(GRUPO, CLIENTE, 'pero ahora no me deja imprimir', T0 + 61 * MIN)
    await revisarAvisos(T0 + 64 * MIN)
    assert.equal(pedidos.length, 1)
    assert.deepEqual(preguntas[1].cuerpo.state, {
        charla_previa: [{ de: 'equipo', texto: 'ya quedó, fijate' }, { de: 'cliente', texto: 'quedó perfecto el reporte' }],
        sin_responder: [{ de: 'cliente', texto: 'pero ahora no me deja imprimir' }],
    })
})

test('a Jev no le llegan nombres, números, menciones ni el grupo, y la señal sigue sin texto', async () => {
    process.env.TYPESAFE_API_KEY = 'clave-jev'
    llega(GRUPO, CLIENTE, '@222222222222222 no me deja cobrar', T0)
    await revisarAvisos(T0 + 3 * MIN)
    const { init } = preguntas[0]
    assert.equal(init.headers.Authorization, 'Bearer clave-jev')
    for (const privado of ['Inventado', '595981000001', '222222222222222', GRUPO.split('@')[0], 'personal']) assert.ok(!init.body.includes(privado), privado)
    assert.ok(!pedidos[0].init.body.includes('cobrar'))
})

test('Jev solo descarta si está seguro: en duda, caído, con una respuesta rara o sin clave, se avisa', async (t) => {
    const lineas = []
    t.mock.method(console, 'warn', (...a) => lineas.push(a.join(' ')))
    const casos = {
        duda: jevDice(0.3),
        caido: () => { throw new TypeError('fetch failed') },
        timeout: () => { throw new DOMException('t', 'TimeoutError') },
        error: () => Response.json({ eco: 'mensaje privado del cliente' }, { status: 422 }),
        raro: () => Response.json({ answers: {} }),
        fueraDeRango: jevDice(7),
        noEsJson: () => new Response('<html>'),
        claveRota: () => { throw new TypeError('Headers.append: "Bearer clave-jev\nX" is an invalid header value.') },
    }
    for (const [nombre, respuesta] of Object.entries(casos)) {
        db.exec('DELETE FROM message_store')
        __reiniciarAvisosParaTests()
        await prender()
        process.env.TYPESAFE_API_KEY = 'clave-jev'
        pedidos = []
        responderJev = respuesta
        llega(GRUPO, CLIENTE, 'quedó perfecto el reporte', T0)
        assert.equal((await revisarAvisos(T0 + 3 * MIN)).enviado, true, nombre)
    }
    assert.ok(!lineas.join('\n').includes('privado') && !lineas.join('\n').includes('clave-jev'))
})

test('lo que Jev no puede leer avisa sin preguntarle; un audio ya transcripto sí se le pregunta', async () => {
    process.env.TYPESAFE_API_KEY = 'clave-jev'
    responderJev = jevDice(0.01)
    llega(GRUPO, CLIENTE, 'quedó perfecto', T0)
    llega(GRUPO, CLIENTE, { audioMessage: { ptt: true, seconds: 9 } }, T0)
    llega(OTRO, CLIENTE, { imageMessage: {} }, T0)
    assert.equal((await revisarAvisos(T0 + 3 * MIN)).chats, 2)
    assert.equal(preguntas.length, 0)
    llega(GRUPO, CLIENTE, { audioMessage: { ptt: true, seconds: 9 } }, T0 + 20 * MIN)
    db.prepare(`INSERT INTO mcp_transcripciones (org_id, message_id, texto, created_at) VALUES ('personal', ?, 'de diez, muchas gracias', 0)`).run(`M${n}`)
    await revisarAvisos(T0 + 23 * MIN)
    assert.equal(pedidos.length, 1)
    assert.equal(preguntas[0].cuerpo.state.sin_responder[0].texto, 'de diez, muchas gracias')
})

test('con varios grupos, Jev saca uno y avisa el otro; si la señal falla el reintento no le vuelve a preguntar', async () => {
    process.env.TYPESAFE_API_KEY = 'clave-jev'
    llega(GRUPO, CLIENTE, 'quedó perfecto el reporte', T0)
    llega(OTRO, CLIENTE, 'cuándo lo tienen?', T0)
    responderJev = (cuerpo) => jevDice(cuerpo.state.sin_responder[0].texto.includes('perfecto') ? 0.02 : 0.98)()
    responder = errorRutina(500, 'api_error')
    await revisarAvisos(T0 + 3 * MIN)
    responder = okRutina
    await revisarAvisos(T0 + 5 * MIN)
    assert.equal(preguntas.length, 2)
    assert.deepEqual(JSON.parse(pedidos.at(-1).texto).chats.map((c) => c.chat), [OTRO])
})

test('de noche y con el tope cumplido no se le pregunta a Jev', async () => {
    process.env.TYPESAFE_API_KEY = 'clave-jev'
    process.env.AVISO_MAX_POR_HORA = '1'
    llega(GRUPO, CLIENTE, 'no anda', T0)
    await revisarAvisos(T0 + 3 * MIN)
    llega(OTRO, CLIENTE, 'una consulta', T0 + 5 * MIN)
    await revisarAvisos(T0 + 9 * MIN)
    llega(OTRO, CLIENTE, 'otra', T0 + 12 * 60 * MIN)
    await revisarAvisos(T0 + 13 * 60 * MIN)
    assert.equal(preguntas.length, 1)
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
        { AVISO_RUTINA_ID: 'trig_x/../../otra' },
        { AVISO_RUTINA_TOKEN: '' },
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
