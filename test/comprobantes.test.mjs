// Esto le escribe a clientes: lo que se cuida es que no mande nada apagado, en prueba ni con dudas, y nunca dos veces.
import test, { beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'comprobantes-'))
Object.assign(process.env, {
    MCP_ORG_IDS: 'personal', PRIVATE_ORG_IDS: 'personal', AVISO_ORG_ID: 'personal', TYPESAFE_API_KEY: 'clave-jev',
    COMPROBANTES_TITULAR: 'Titular Inventado', AVISO_HORARIO: '0-24',
})

const { db } = await import('../lib/db.js')
const L = await import('../lib/aviso-lista.js')
const { arrancarAvisos, chatsPendientes, sesionAlDia, __reiniciarAvisosParaTests } = await import('../lib/aviso-clientes.js')
const { motivoParaCallar, revisarComprobantes, TEXTO, __setDepsComprobantesParaTests } = await import('../lib/comprobantes.js')

const MIN = 60_000
const T0 = Date.UTC(2026, 11, 24, 14)
const [ANA, GRUPO] = ['595981000001@s.whatsapp.net', '1200000000000001@g.us']
const FOTO = { imageMessage: { mimetype: 'image/jpeg', caption: 'ahí va' } }
const PDF = { documentMessage: { mimetype: 'application/pdf', fileName: 'x.pdf' } }
const insertar = db.prepare(`INSERT INTO message_store (org_id, remote_jid, message_id, from_me, message_json, created_at, sent_at) VALUES ('personal', ?, ?, ?, ?, ?, ?)`)
const llega = (id, message, cuando, mio = 0, chat = ANA) => insertar.run(chat, id, mio, JSON.stringify(message), cuando, cuando)

let enviados, preguntas, jev, conectada
beforeEach(() => {
    for (const t of ['message_store', 'outgoing_queue', 'avisos_lista', 'avisos_miembros', 'avisos_comprobantes']) db.exec(`DELETE FROM ${t}`)
    __reiniciarAvisosParaTests()
    conectada = true
    arrancarAvisos(() => ({ isConnected: conectada }))
    sesionAlDia('personal', T0 - 5 * MIN)
    enviados = []
    preguntas = []
    jev = () => ({ esComprobante: 0.99, esParaElTitular: 0.99 })
    __setDepsComprobantesParaTests({
        descargar: async () => Buffer.from('archivo'),
        preparar: async (b) => b,
        extraer: async () => ({ texto: 'Transferencia realizada' }),
        preguntar: async (p) => { preguntas.push(p); return jev() },
        encolar: (m) => {
            enviados.push(m)
            return db.prepare(`INSERT INTO outgoing_queue (org_id, phone, kind, message, metadata_json, status, created_at) VALUES (?, ?, 'text', ?, ?, 'pending', ?)`).run(m.orgId, m.phone, m.message, JSON.stringify(m.metadata), T0).lastInsertRowid
        },
    })
    L.agregarALista('personal', [ANA, GRUPO], 'cliente', T0 - 60 * MIN)
})
const prender = (modo) => L.cambiarComprobantes('personal', [ANA], modo, T0 - MIN)
const resultados = () => L.ultimosComprobantes('personal').map((r) => r.resultado)

test('apagado no mira nada, y en prueba anota pero no manda', async () => {
    llega('F1', FOTO, T0)
    await revisarComprobantes(T0 + MIN)
    assert.equal(preguntas.length, 0)
    prender('prueba')
    await revisarComprobantes(T0 + MIN)
    assert.deepEqual(resultados(), ['se habría respondido'])
    assert.equal(enviados.length, 0)
})

test('prendido contesta una sola vez el texto aprobado, y la señal a Claude sale igual', async () => {
    prender('responder')
    llega('F0', FOTO, T0 - 2 * MIN) // de antes de prenderlo
    llega('F1', FOTO, T0)
    llega('F2', PDF, T0 + 10_000)
    llega('F3', FOTO, T0, 0, GRUPO)
    for (const m of [1, 2, 20]) await revisarComprobantes(T0 + m * MIN)
    assert.deepEqual(enviados.map((e) => [e.phone, e.message]), [[ANA, 'Recibí tu comprobante, gracias. Lo reviso y te paso el recibo.']])
    assert.deepEqual(resultados().sort(), ['respondido', 'ya se contestó otro recién'])
    // Lo que mandó el bot vuelve como mensaje propio: no puede tapar que el pago hay que revisarlo.
    db.exec(`UPDATE outgoing_queue SET sent_message_id = 'R1', status = 'sent'`)
    llega('R1', { conversation: TEXTO }, T0 + MIN, 1)
    const cfg = { orgId: 'personal', chats: [ANA], equipo: new Set(), ignorar: new Set(), esperaMs: 3 * MIN }
    assert.deepEqual(chatsPendientes(cfg, T0 + 5 * MIN).map((p) => p.chat), [ANA])
})

test('el mismo mensaje guardado con el número y con el @lid se contesta una vez', async () => {
    const LID = '222222222222222@lid'
    db.prepare(`INSERT INTO chat_names (org_id, jid, pn, updated_at) VALUES ('personal', ?, ?, 1)`).run(LID, ANA)
    prender('responder')
    llega('F1', FOTO, T0, 0, LID)
    llega('F1', FOTO, T0)
    await revisarComprobantes(T0 + MIN)
    assert.equal(enviados.length, 1)
    assert.deepEqual(resultados(), ['respondido'])
})

test('lo que esperó en la cola se vuelve a mirar antes de salir', async () => {
    prender('responder')
    llega('F1', FOTO, T0)
    await revisarComprobantes(T0 + MIN)
    const job = { ...db.prepare(`SELECT * FROM outgoing_queue`).get(), attempts: 1 }
    assert.equal(motivoParaCallar(job, T0 + 2 * MIN), null)
    assert.match(motivoParaCallar({ ...job, attempts: 2 }, T0 + 2 * MIN), /se cortó/)
    assert.match(motivoParaCallar(job, T0 + 31 * MIN), /demasiado tiempo/)
    llega('MIO', { conversation: 'recibido' }, T0 + 2 * MIN, 1)
    assert.match(motivoParaCallar(job, T0 + 3 * MIN), /contestado/)
    L.cambiarComprobantes('personal', [ANA], 'apagado')
    assert.match(motivoParaCallar(job, T0 + 3 * MIN), /apagó/)
})

test('con cualquier duda se calla', async () => {
    prender('responder')
    const casos = {
        'no parece un comprobante': () => { jev = () => ({ esComprobante: 0.89, esParaElTitular: 1 }) },
        'no se ve que el pago sea para el dueño': () => { jev = () => ({ esComprobante: 1, esParaElTitular: 0.4 }) },
        'Jev no contestó (respondió 500)': () => { jev = () => { throw new Error('respondió 500') } },
        'ya lo habían contestado': (id, cuando) => { jev = () => { llega(`${id}-mio`, { conversation: 'dale, gracias' }, cuando + MIN, 1); return { esComprobante: 1, esParaElTitular: 1 } } },
        'se apagó mientras se miraba': () => { jev = () => { L.cambiarComprobantes('personal', [ANA], 'apagado'); return { esComprobante: 1, esParaElTitular: 1 } } },
    }
    let n = 0
    for (const [esperado, preparar] of Object.entries(casos)) {
        const cuando = T0 + n++ * 5 * MIN
        preparar(`C${n}`, cuando)
        llega(`C${n}`, FOTO, cuando)
        await revisarComprobantes(cuando + MIN)
        assert.equal(resultados()[0], esperado)
    }
    assert.equal(enviados.length, 0)
})

test('si la sesión estuvo caída, un comprobante viejo no se contesta tarde', async () => {
    prender('responder')
    llega('F1', FOTO, T0)
    conectada = false
    await revisarComprobantes(T0 + MIN)
    conectada = true
    await revisarComprobantes(T0 + 29 * MIN)
    await revisarComprobantes(T0 + 31 * MIN)
    assert.equal(enviados.length + preguntas.length, 0)
})

test('no se prende en un grupo ni en alguien que no es cliente', () => {
    assert.throws(() => L.cambiarComprobantes('personal', [GRUPO], 'responder'), /grupo/)
    assert.throws(() => L.cambiarComprobantes('personal', ['595981000009'], 'responder'), /agregarlos como cliente/)
})
