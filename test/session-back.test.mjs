// Aviso de "volvió la sesión" (debeAvisarVuelta + handler de 'open'): solo tras una caída avisada o larga, una
// vez por reconexión, y sin pisar el resumen de una ola de caídas. Baileys va con un socket falso
// (setBaileysForTest). Corre con `npm test`.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dataDir = mkdtempSync(join(tmpdir(), 'bot-session-back-'))
process.env.DATA_DIR = dataDir

const wa = await import('../lib/whatsapp.js')
const { debeAvisarVuelta } = await import('../lib/session-sweep.js')

const avisos = []
wa.setSessionBackNotifierForTest(async (a) => { avisos.push(a) })
wa.setBaileysForTest({
    fetchLatestWaWebVersion: async () => ({ version: [2, 3000, 0], isLatest: true }),
    fetchLatestBaileysVersion: async () => ({ version: [2, 3000, 0], isLatest: true }),
    useMultiFileAuthState: async () => ({ state: {}, saveCreds: async () => {} }),
    makeWASocket: () => {
        const ev = new EventEmitter()
        const sock = { ev, end: () => {}, logout: async () => {} }
        queueMicrotask(() => ev.emit('connection.update', { connection: 'open' }))
        return sock
    },
})

const CREDS = JSON.stringify({ me: { id: '595981000000:1@s.whatsapp.net' }, noiseKey: 'x' })
const vincular = (orgId) => {
    const dir = join(dataDir, `auth_info_baileys_${orgId}`)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'creds.json'), CREDS)
}
const esperar = (ms) => new Promise((r) => setTimeout(r, ms))
const hasta = async (cond, ms = 6000) => {
    for (let i = 0; i < ms / 50 && !cond(); i++) await esperar(50)
}
const caer = (orgId) => wa.getSession(orgId).sock.ev.emit('connection.update', {
    connection: 'close',
    lastDisconnect: { error: { output: { statusCode: 428 } } },
})
const UMBRAL = 5 * 60_000

test('debeAvisarVuelta: reconexión normal no avisa; caída larga o ya avisada sí; en una ola no', () => {
    const now = 10_000_000
    assert.equal(debeAvisarVuelta({ disconnectedSince: now - 2_000 }, { now, alertAfterMs: UMBRAL, olaActiva: false }).avisar, false)
    const larga = debeAvisarVuelta({ disconnectedSince: now - 6 * 60_000 }, { now, alertAfterMs: UMBRAL, olaActiva: false })
    assert.equal(larga.avisar, true)
    assert.equal(larga.caidaMs, 6 * 60_000)
    assert.equal(debeAvisarVuelta({ disconnectedSince: now - 2_000, stuckAlerted: true }, { now, alertAfterMs: UMBRAL, olaActiva: false }).avisar, true)
    assert.equal(debeAvisarVuelta({ disconnectedSince: now - 6 * 60_000, stuckAlerted: true }, { now, alertAfterMs: UMBRAL, olaActiva: true }).avisar, false)
})

test('una reconexión de 1 a 3 s no manda aviso de "volvió"', async () => {
    vincular('rapida')
    await wa.connectToWhatsApp('rapida')
    await hasta(() => wa.getSession('rapida').isConnected)
    caer('rapida')
    await hasta(() => wa.getSession('rapida').isConnected)
    assert.equal(wa.getSession('rapida').isConnected, true)
    assert.equal(avisos.filter((a) => a.orgId === 'rapida').length, 0)
})

test('tras una caída larga avisa una sola vez con el tiempo caído, y no repite en la siguiente reconexión corta', async () => {
    vincular('larga')
    await wa.connectToWhatsApp('larga')
    await hasta(() => wa.getSession('larga').isConnected)
    caer('larga')
    wa.getSession('larga').disconnectedSince = Date.now() - 10 * 60_000
    await hasta(() => wa.getSession('larga').isConnected)
    const propios = () => avisos.filter((a) => a.orgId === 'larga')
    assert.equal(propios().length, 1)
    assert.ok(propios()[0].caidaMs >= 10 * 60_000)

    caer('larga')
    await hasta(() => wa.getSession('larga').isConnected)
    assert.equal(propios().length, 1, 'una reconexión corta posterior no vuelve a avisar')
})

test('si la caída ya se había avisado (stuckAlerted), avisa que volvió aunque haya sido breve', async () => {
    vincular('avisada')
    await wa.connectToWhatsApp('avisada')
    await hasta(() => wa.getSession('avisada').isConnected)
    caer('avisada')
    wa.getSession('avisada').stuckAlerted = true
    await hasta(() => wa.getSession('avisada').isConnected)
    assert.equal(avisos.filter((a) => a.orgId === 'avisada').length, 1)
    assert.equal(wa.getSession('avisada').stuckAlerted, false, 'se rearma al reconectar')
})
