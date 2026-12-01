import { test } from 'node:test'
import assert from 'node:assert/strict'
import { seleccionarHistorial, reenviarHistorial } from '../lib/history-replay.js'

const AHORA = 1_800_000_000_000
const seg = (horasAtras) => Math.floor(AHORA / 1000) - horasAtras * 3600

const msg = (id, extra = {}) => ({
    key: { id, remoteJid: '595981000000@s.whatsapp.net', fromMe: false },
    message: { conversation: 'hola' },
    messageTimestamp: seg(1),
    ...extra,
})

test('seleccionarHistorial: solo entrantes de chats reales, recientes y con contenido útil', () => {
    const lista = [
        msg('ok1'),
        msg('propio', { key: { id: 'propio', remoteJid: '595981000000@s.whatsapp.net', fromMe: true } }),
        msg('estado', { key: { id: 'estado', remoteJid: 'status@broadcast', fromMe: false } }),
        msg('canal', { key: { id: 'canal', remoteJid: '1@newsletter', fromMe: false } }),
        msg('reaccion', { message: { reactionMessage: {}, messageContextInfo: {} } }),
        msg('protocolo', { message: { protocolMessage: {} } }),
        msg('vacio', { message: undefined }),
        msg('viejo', { messageTimestamp: seg(200) }),
        msg('grupo', { key: { id: 'grupo', remoteJid: '1203@g.us', fromMe: false, participant: 'x@lid' } }),
    ]
    const ids = seleccionarHistorial(lista, { ahoraMs: AHORA, maxAgeHours: 72 }).map((m) => m.key.id)
    assert.deepEqual(ids.sort(), ['grupo', 'ok1'])
})

test('seleccionarHistorial: del más viejo al más nuevo, con tope y timestamps Long', () => {
    const largo = { toNumber: () => seg(3) }
    const lista = [
        msg('b', { messageTimestamp: seg(2) }),
        msg('a', { messageTimestamp: largo }),
        msg('c', { messageTimestamp: String(seg(1)) }),
    ]
    assert.deepEqual(seleccionarHistorial(lista, { ahoraMs: AHORA }).map((m) => m.key.id), ['a', 'b', 'c'])
    assert.deepEqual(seleccionarHistorial(lista, { ahoraMs: AHORA, max: 2 }).map((m) => m.key.id), ['b', 'c'])
    assert.deepEqual(seleccionarHistorial(undefined), [])
})

test('reenviarHistorial: reenvía en orden, cuenta resultados y un fallo no corta el resto', async () => {
    const llamados = []
    const replay = async (_org, m) => {
        llamados.push(m.key.id)
        if (m.key.id === 'rota') throw new Error('boom')
        if (m.key.id === 'dup') return { ok: false, motivo: 'descartado' }
        if (m.key.id === 'mal') return { ok: false, motivo: 'entrega_fallida' }
        return { ok: true }
    }
    const log = { log() {}, warn() {} }
    const lista = [
        msg('a', { messageTimestamp: seg(5) }),
        msg('rota', { messageTimestamp: seg(4) }),
        msg('dup', { messageTimestamp: seg(3) }),
        msg('mal', { messageTimestamp: seg(2) }),
        msg('z', { messageTimestamp: seg(1) }),
    ]
    const r = await reenviarHistorial('org1', lista, { replay, log, pausaMs: 0, ahoraMs: AHORA })
    assert.deepEqual(llamados, ['a', 'rota', 'dup', 'mal', 'z'])
    assert.deepEqual(r, { enviados: 2, fallidos: 2, omitidos: 1 })
})

test('reenviarHistorial: dos history sync de la misma org no corren a la vez', async () => {
    let activos = 0
    let maxActivos = 0
    const replay = async () => {
        activos++
        maxActivos = Math.max(maxActivos, activos)
        await new Promise((r) => setTimeout(r, 5))
        activos--
        return { ok: true }
    }
    const log = { log() {}, warn() {} }
    const l = [msg('1'), msg('2')]
    await Promise.all([
        reenviarHistorial('org2', l, { replay, log, pausaMs: 0, ahoraMs: AHORA }),
        reenviarHistorial('org2', l, { replay, log, pausaMs: 0, ahoraMs: AHORA }),
    ])
    assert.equal(maxActivos, 1)
})

test('reenviarHistorial: sin mensajes útiles no llama a replay', async () => {
    let n = 0
    const r = await reenviarHistorial('org3', [], { replay: async () => { n++ }, pausaMs: 0 })
    assert.equal(n, 0)
    assert.deepEqual(r, { enviados: 0, fallidos: 0, omitidos: 0 })
})
