// Detector de ola de caídas 503 (lib/outage-wave.js). Sin red: reloj y avisos inyectados. Corre con `npm test`.

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { createWaveDetector, waveConfig } = await import('../lib/outage-wave.js')

const MIN = 60_000
const crear = (conectadas = new Set()) => {
    const inicios = []
    const fines = []
    const d = createWaveDetector({
        minSessions: 5,
        windowMs: 5 * MIN,
        quietMs: 10 * MIN,
        notifyStart: async (p) => { inicios.push(p) },
        notifyEnd: async (p) => { fines.push(p) },
        estaConectada: (o) => conectadas.has(o)
    })
    return { d, inicios, fines }
}
const flush = () => new Promise((r) => setImmediate(r))

test('no avisa hasta superar el umbral (más de N sesiones distintas)', async () => {
    const { d, inicios } = crear()
    for (let i = 1; i <= 5; i++) d.registrar(`org${i}`, i * 1000)
    await flush()
    assert.equal(inicios.length, 0)
    assert.equal(d.activa, false)
    d.registrar('org6', 6000)
    await flush()
    assert.equal(inicios.length, 1)
    assert.equal(inicios[0].count, 6)
    assert.equal(d.activa, true)
})

test('la misma sesión cortando varias veces cuenta una sola vez', async () => {
    const { d, inicios } = crear()
    for (let i = 0; i < 20; i++) d.registrar('orgX', i * 1000)
    await flush()
    assert.equal(inicios.length, 0)
})

test('cortes fuera de la ventana de 5 min no suman', async () => {
    const { d, inicios } = crear()
    for (let i = 1; i <= 4; i++) d.registrar(`org${i}`, i * 1000)
    d.registrar('org5', 6 * MIN)
    d.registrar('org6', 6 * MIN + 1000)
    await flush()
    assert.equal(inicios.length, 0)
})

test('una sola alerta por ola aunque sigan cortando sesiones', async () => {
    const { d, inicios } = crear()
    for (let i = 1; i <= 6; i++) d.registrar(`org${i}`, i * 1000)
    for (let i = 7; i <= 20; i++) d.registrar(`org${i}`, i * 1000)
    await flush()
    assert.equal(inicios.length, 1)
})

test('el fin se avisa tras 10 min sin cortes, con cuántas reconectaron y cuántas siguen caídas; luego rearma', async () => {
    const conectadas = new Set(['org1', 'org2', 'org3', 'org4', 'org5'])
    const { d, inicios, fines } = crear(conectadas)
    for (let i = 1; i <= 6; i++) d.registrar(`org${i}`, i * 1000)
    d.revisar(5 * MIN) // todavía hay actividad reciente
    await flush()
    assert.equal(fines.length, 0)

    d.revisar(6_000 + 10 * MIN)
    await flush()
    assert.equal(fines.length, 1)
    assert.equal(fines[0].count, 6)
    assert.equal(fines[0].reconectadas, 5)
    assert.equal(fines[0].caidas, 1)
    assert.equal(d.activa, false)

    d.revisar(6_000 + 20 * MIN)
    await flush()
    assert.equal(fines.length, 1, 'no repite el aviso de fin')

    // Rearmado: una ola nueva vuelve a avisar.
    const t = 100 * MIN
    for (let i = 1; i <= 6; i++) d.registrar(`nueva${i}`, t + i * 1000)
    await flush()
    assert.equal(inicios.length, 2)
})

test('un notificador que falla no rompe al detector', async () => {
    const d = createWaveDetector({
        minSessions: 1, windowMs: MIN, quietMs: MIN,
        notifyStart: async () => { throw new Error('discord caído') },
        notifyEnd: async () => { throw new Error('discord caído') }
    })
    d.registrar('a', 1000)
    d.registrar('b', 2000)
    d.revisar(2000 + MIN)
    await flush()
    assert.equal(d.activa, false)
})

test('waveConfig: defaults y env', () => {
    assert.deepEqual(waveConfig({}), { minSessions: 5, windowMs: 300_000, quietMs: 600_000 })
    assert.equal(waveConfig({ WA_WAVE_MIN_SESSIONS: '8' }).minSessions, 8)
    assert.equal(waveConfig({ WA_WAVE_MIN_SESSIONS: 'x' }).minSessions, 5)
})
