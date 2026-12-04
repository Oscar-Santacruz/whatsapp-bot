// Reinicio por sesión y watchdog de conexión: una sesión colgada se cura sin tocar las demás ni las
// credenciales. Baileys va con un socket falso (setBaileysForTest). Corre con `npm test`.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, mkdirSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dataDir = mkdtempSync(join(tmpdir(), 'bot-session-restart-'))
process.env.DATA_DIR = dataDir
process.env.LOAD_OPEN_TIMEOUT_MS = '300'
process.env.WA_CONNECT_TIMEOUT_MS = '5000'

const wa = await import('../lib/whatsapp.js')

const sockets = []
const logouts = []
// Si `abrir` es false el socket queda colgado: nunca emite 'open' ni 'close' (el caso de Rowill).
let abrir = true
wa.setBaileysForTest({
    fetchLatestWaWebVersion: async () => ({ version: [2, 3000, 0], isLatest: true }),
    fetchLatestBaileysVersion: async () => ({ version: [2, 3000, 0], isLatest: true }),
    useMultiFileAuthState: async () => ({ state: {}, saveCreds: async () => {} }),
    makeWASocket: () => {
        const ev = new EventEmitter()
        const sock = {
            ev,
            ended: false,
            logout: async () => { logouts.push(sock) },
            end: () => {
                sock.ended = true
                queueMicrotask(() => ev.emit('connection.update', {
                    connection: 'close',
                    lastDisconnect: { error: { output: { statusCode: 428 } } },
                }))
            },
        }
        sockets.push(sock)
        if (abrir) queueMicrotask(() => ev.emit('connection.update', { connection: 'open' }))
        return sock
    },
})

const CREDS = JSON.stringify({ me: { id: '595981000000:1@s.whatsapp.net' }, noiseKey: 'x' })
const authDir = (orgId) => join(dataDir, `auth_info_baileys_${orgId}`)
const vincular = (orgId) => {
    mkdirSync(authDir(orgId), { recursive: true })
    writeFileSync(join(authDir(orgId), 'creds.json'), CREDS)
}
const esperar = (ms) => new Promise((r) => setTimeout(r, ms))

test('restartSession cura una sesión colgada en "conectando": socket nuevo, sin logout ni borrar credenciales', async () => {
    vincular('colgada')
    abrir = false
    await wa.connectToWhatsApp('colgada')
    const viejo = wa.getSession('colgada').sock
    assert.equal(wa.getSession('colgada').isConnected, false)

    abrir = true
    const r = await wa.restartSession('colgada')

    assert.equal(r.connected, true)
    assert.equal(viejo.ended, true)
    assert.notEqual(wa.getSession('colgada').sock, viejo)
    assert.equal(logouts.length, 0)
    assert.equal(existsSync(join(authDir('colgada'), 'creds.json')), true)
})

test('restartSession no toca las otras sesiones', async () => {
    vincular('vecina')
    abrir = true
    await wa.connectToWhatsApp('vecina')
    const sockVecina = wa.getSession('vecina').sock
    await wa.restartSession('colgada')
    assert.equal(wa.getSession('vecina').sock, sockVecina)
    assert.equal(sockVecina.ended, false)
    assert.equal(wa.getSession('vecina').isConnected, true)
})

test('restartSession: sin número vinculado → NO_AUTH; reinicio en curso → BUSY', async () => {
    await assert.rejects(() => wa.restartSession('sinCreds'), { code: 'NO_AUTH' })
    abrir = false
    const a = wa.restartSession('colgada')
    await assert.rejects(() => wa.restartSession('colgada'), { code: 'BUSY' })
    abrir = true
    await a
    // Que no quede colgada: su watchdog dispararía durante los tests siguientes y crearía sockets ajenos.
    await wa.restartSession('colgada')
    assert.equal(wa.getSession('colgada').isConnected, true)
})

test('watchdog: una conexión que no llega a open ni a close se cierra y se reintenta sola', async () => {
    vincular('rowill')
    abrir = false
    await wa.connectToWhatsApp('rowill')
    const colgado = wa.getSession('rowill').sock
    const antes = sockets.length
    abrir = true
    // Plazo del watchdog (5 s) + backoff del reintento (~1 s).
    for (let i = 0; i < 100 && !wa.getSession('rowill').isConnected; i++) await esperar(100)
    assert.equal(colgado.ended, true)
    assert.equal(wa.getSession('rowill').isConnected, true)
    assert.equal(sockets.length - antes, 1, 'un solo socket nuevo: el close del end() no duplica el reconnect')
    assert.equal(logouts.length, 0)
})
