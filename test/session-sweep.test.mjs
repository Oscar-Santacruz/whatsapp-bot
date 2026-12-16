// Barrido de sesiones (lib/session-sweep.js + sweepSessions): reconecta las varadas sin tocar las demás ni
// pisar un reconnect legítimo. Baileys va con un socket falso (setBaileysForTest). Corre con `npm test`.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, mkdirSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dataDir = mkdtempSync(join(tmpdir(), 'bot-session-sweep-'))
process.env.DATA_DIR = dataDir
process.env.LOAD_OPEN_TIMEOUT_MS = '300'

const wa = await import('../lib/whatsapp.js')
const { decidirBarrido } = await import('../lib/session-sweep.js')

const sockets = []
const logouts = []
// `authGate`: si está seteado, useMultiFileAuthState espera ahí → cuelgue ANTES de crear el socket.
let authGate = null
wa.setBaileysForTest({
    fetchLatestWaWebVersion: async () => ({ version: [2, 3000, 0], isLatest: true }),
    fetchLatestBaileysVersion: async () => ({ version: [2, 3000, 0], isLatest: true }),
    useMultiFileAuthState: async () => {
        const gate = authGate
        authGate = null
        if (gate) await gate
        return { state: {}, saveCreds: async () => {} }
    },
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
        queueMicrotask(() => ev.emit('connection.update', { connection: 'open' }))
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
const hasta = async (cond, ms = 6000) => {
    for (let i = 0; i < ms / 50 && !cond(); i++) await esperar(50)
}
const CFG = { intervalMs: 90_000, attemptMaxMs: 120_000, alertAfterMs: 300_000 }
const ap = { attemptMaxMs: 120_000, alertAfterMs: 300_000, vinculada: true }

test('decidirBarrido: conectada, abandonada o sin vincular no se toca', () => {
    const base = { isConnected: false, attemptStartedAt: null, reconnectTimer: null }
    assert.equal(decidirBarrido({ ...base, isConnected: true }, { now: 1e9, ...ap }).reconectar, false)
    assert.equal(decidirBarrido({ ...base, abandoned: true }, { now: 1e9, ...ap }).reconectar, false)
    assert.equal(decidirBarrido(base, { now: 1e9, ...ap, vinculada: false }).reconectar, false)
})

test('decidirBarrido: reconnect pendiente o intento reciente es legítimo; varada → reconectar', () => {
    const now = 1_000_000
    assert.equal(decidirBarrido({ isConnected: false, reconnectTimer: {} }, { now, ...ap }).reconectar, false)
    assert.equal(decidirBarrido({ isConnected: false, attemptStartedAt: now - 30_000 }, { now, ...ap }).reconectar, false)
    assert.equal(decidirBarrido({ isConnected: false, attemptStartedAt: now - 130_000 }, { now, ...ap }).reconectar, true)
    assert.equal(decidirBarrido({ isConnected: false }, { now, ...ap }).reconectar, true)
})

test('sesión colgada ANTES del socket: el barrido la reconecta y el intento viejo, si despierta, no crea otro socket', async () => {
    vincular('trabada')
    let soltar
    authGate = new Promise((r) => { soltar = r })
    const viejo = wa.connectToWhatsApp('trabada') // queda esperando en useMultiFileAuthState
    await esperar(50)
    assert.equal(sockets.length, 0)

    const r = await wa.sweepSessions({ now: Date.now() + 200_000, notify: async () => {}, config: CFG })
    assert.deepEqual(r.reconectadas, ['trabada'])

    await hasta(() => wa.getSession('trabada')?.isConnected)
    assert.equal(wa.getSession('trabada').isConnected, true)
    const conectados = sockets.length
    assert.equal(conectados, 1)

    soltar() // despierta el intento viejo: está reemplazado, no debe crear otro socket
    await viejo
    assert.equal(sockets.length, conectados)
    assert.equal(logouts.length, 0)
    assert.equal(existsSync(join(authDir('trabada'), 'creds.json')), true)
})

test('reconnect legítimo en curso (timer de backoff) no se pisa; las conectadas tampoco', async () => {
    vincular('legit')
    vincular('sana')
    const sock = await wa.connectToWhatsApp('legit')
    await wa.connectToWhatsApp('sana')
    const sockSana = wa.getSession('sana').sock
    await hasta(() => wa.getSession('legit').isConnected && wa.getSession('sana').isConnected)

    sock.ev.emit('connection.update', { connection: 'close', lastDisconnect: { error: { output: { statusCode: 503 } } } })
    const timer = wa.getSession('legit').reconnectTimer
    assert.ok(timer, 'el cierre programó el reconnect')

    const antes = sockets.length
    const r = await wa.sweepSessions({ now: Date.now() + 200_000, notify: async () => {}, config: CFG })
    assert.deepEqual(r.reconectadas, [])
    assert.equal(wa.getSession('legit').reconnectTimer, timer)
    assert.equal(sockets.length, antes)
    assert.equal(wa.getSession('sana').sock, sockSana)
    assert.equal(sockSana.ended, false)

    await hasta(() => wa.getSession('legit').isConnected)
    assert.equal(wa.getSession('legit').isConnected, true)
})

test('aviso a Discord: una sola vez cuando lleva más del tope sin conectar', async () => {
    vincular('muda')
    await wa.connectToWhatsApp('muda')
    await hasta(() => wa.getSession('muda').isConnected)
    wa.getSession('muda').sock.ev.emit('connection.update', { connection: 'close', lastDisconnect: { error: { output: { statusCode: 503 } } } })

    const avisos = []
    const notify = async (a) => { avisos.push(a) }
    const futuro = Date.now() + 400_000
    const r1 = await wa.sweepSessions({ now: futuro, notify, config: CFG })
    const r2 = await wa.sweepSessions({ now: futuro + 1000, notify, config: CFG })
    assert.deepEqual(r1.avisadas, ['muda'])
    assert.deepEqual(r2.avisadas, [])
    assert.equal(avisos.length, 1)
    assert.equal(avisos[0].orgId, 'muda')
})

test('un aviso a Discord colgado no demora la reconexión: se reconecta primero y el aviso va sin esperarse', async () => {
    vincular('lenta')
    await wa.connectToWhatsApp('lenta')
    await hasta(() => wa.getSession('lenta').isConnected)
    wa.getSession('lenta').sock.ev.emit('connection.update', { connection: 'close', lastDisconnect: { error: { output: { statusCode: 503 } } } })
    // Sin reconnect pendiente y con la caída ya vieja: el barrido la reconecta y además avisa.
    clearTimeout(wa.getSession('lenta').reconnectTimer)
    wa.getSession('lenta').reconnectTimer = null

    let avisoLlamado = false
    const colgado = () => { avisoLlamado = true; return new Promise(() => {}) } // Discord que nunca responde
    const r = await Promise.race([
        wa.sweepSessions({ now: Date.now() + 400_000, notify: colgado, config: CFG }),
        esperar(1000).then(() => 'bloqueado'),
    ])
    assert.notEqual(r, 'bloqueado', 'sweepSessions no puede esperar al aviso')
    assert.deepEqual(r.reconectadas, ['lenta'])
    assert.equal(avisoLlamado, true)
    assert.ok(wa.getSession('lenta').reconnectTimer, 'el reintento quedó programado')
    await hasta(() => wa.getSession('lenta').isConnected)
    assert.equal(wa.getSession('lenta').isConnected, true)
})
