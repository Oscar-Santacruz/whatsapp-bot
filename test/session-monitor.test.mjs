// Monitor de sesiones y alertas, sin Baileys ni red: sesiones, reloj, fetch y exit falsos.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSessionMonitor, monitorConfig } from '../lib/session-monitor.js'
import { sendAlert, configuredChannels } from '../lib/alerts.js'

const MIN = 60_000

function armar({ n = 10, env = {} } = {}) {
    let t = 1_000_000
    const sessions = new Map()
    for (let i = 0; i < n; i++) sessions.set(`org${i}`, { isConnected: true })
    const alerts = []
    const exits = []
    const config = monitorConfig({ DATA_DIR: mkdtempSync(join(tmpdir(), 'mon-')), ...env })
    const mon = createSessionMonitor({
        getSessions: () => sessions,
        isLinked: () => true,
        sendAlert: async (a) => { alerts.push(a); return { sent: [], failed: [] } },
        now: () => t,
        exit: (c) => exits.push(c),
        config,
    })
    return { mon, sessions, alerts, exits, avanzar: (ms) => { t += ms } }
}

function caer(ctx, orgs, code) {
    for (const o of orgs) {
        ctx.sessions.get(o).isConnected = false
        ctx.mon.recordClose(o, code)
    }
}

test('todo conectado: ok y sin alertas', async () => {
    const ctx = armar()
    const snap = await ctx.mon.tick()
    assert.equal(snap.level, 'ok')
    assert.equal(snap.connected, 10)
    assert.equal(ctx.alerts.length, 0)
})

test('una sesión caída avisa recién pasados los 5 min, como warning', async () => {
    const ctx = armar()
    caer(ctx, ['org1'], 428)
    ctx.avanzar(4 * MIN)
    assert.equal((await ctx.mon.tick()).level, 'ok')
    ctx.avanzar(2 * MIN)
    const snap = await ctx.mon.tick()
    assert.equal(snap.level, 'warning')
    assert.equal(ctx.alerts.length, 1)
    assert.equal(ctx.alerts[0].level, 'warning')
})

test('tormenta de 405 en varias sesiones: crítico al toque, sin esperar los 5 min', async () => {
    const ctx = armar()
    caer(ctx, ['org1', 'org2', 'org3'], 405)
    const snap = await ctx.mon.tick()
    assert.equal(snap.level, 'critical')
    assert.deepEqual(snap.storms, [{ code: 405, orgs: 3 }])
    assert.equal(ctx.alerts[0].level, 'critical')
    assert.match(ctx.alerts[0].body, /versión de WhatsApp Web/)
})

test('crítico se repite cada 10 min y al volver manda resolved', async () => {
    const ctx = armar()
    caer(ctx, ['org1', 'org2', 'org3', 'org4'], 405)
    ctx.avanzar(6 * MIN)
    await ctx.mon.tick()
    assert.equal(ctx.alerts.length, 1)
    ctx.avanzar(1 * MIN)
    await ctx.mon.tick()
    assert.equal(ctx.alerts.length, 1, 'no repite antes de tiempo')
    ctx.avanzar(10 * MIN)
    await ctx.mon.tick()
    assert.equal(ctx.alerts.length, 2)
    for (const o of ['org1', 'org2', 'org3', 'org4']) {
        ctx.sessions.get(o).isConnected = true
        ctx.mon.recordOpen(o)
    }
    ctx.avanzar(6 * MIN) // que la tormenta salga de la ventana
    const snap = await ctx.mon.tick()
    assert.equal(snap.level, 'ok')
    assert.equal(ctx.alerts.at(-1).level, 'resolved')
})

test('401 avisa en el momento aunque la sesión ya no exista', async () => {
    const ctx = armar()
    ctx.mon.recordClose('org5', 401)
    await new Promise((r) => setImmediate(r))
    assert.equal(ctx.alerts.length, 1)
    assert.match(ctx.alerts[0].title, /desvinculada/)
})

test('sesiones no vinculadas (esperando QR) no cuentan', async () => {
    const ctx = armar({ n: 3 })
    ctx.sessions.set('nueva', { isConnected: false })
    const mon = createSessionMonitor({
        getSessions: () => ctx.sessions,
        isLinked: (o) => o !== 'nueva',
        sendAlert: async () => {},
        config: monitorConfig({ SESSION_DOWN_ALERT_MS: '0' }),
    })
    const snap = await mon.tick()
    assert.equal(snap.linked, 3)
    assert.equal(snap.level, 'ok')
})

test('auto-restart apagado por defecto: nunca sale', async () => {
    const ctx = armar()
    caer(ctx, [...ctx.sessions.keys()], 405)
    for (let i = 0; i < 10; i++) { ctx.avanzar(5 * MIN); await ctx.mon.tick() }
    assert.equal(ctx.exits.length, 0)
})

test('auto-restart: sale tras 10 min con más de la mitad caída, con tope por hora', async () => {
    const ctx = armar({ env: { AUTO_RESTART_ON_OUTAGE: 'true', AUTO_RESTART_MAX_PER_HOUR: '1' } })
    caer(ctx, ['org0', 'org1', 'org2', 'org3', 'org4', 'org5'], 405)
    ctx.avanzar(5 * MIN)
    await ctx.mon.tick()
    assert.equal(ctx.exits.length, 0)
    ctx.avanzar(11 * MIN)
    await ctx.mon.tick()
    assert.deepEqual(ctx.exits, [1])
    assert.match(ctx.alerts.at(-1).title, /Reiniciando/)
})

test('alerts: arma solo los canales con env y uno caído no frena a los otros', async () => {
    const env = {
        TELEGRAM_BOT_TOKEN: 'tok', TELEGRAM_CHAT_IDS: '1,2',
        NTFY_URL: 'https://ntfy.example/topic',
        ALERT_DISCORD_WEBHOOK_URL: 'https://discord.example/hook',
    }
    assert.deepEqual(configuredChannels(env).map((c) => c.name), ['telegram', 'ntfy', 'discord'])
    assert.deepEqual(configuredChannels({}).map((c) => c.name), [])

    const original = globalThis.fetch
    const llamadas = []
    globalThis.fetch = async (url, init) => {
        llamadas.push({ url, init })
        if (String(url).includes('discord')) return new Response('nope', { status: 500 })
        return new Response('ok')
    }
    try {
        const r = await sendAlert({ level: 'critical', title: 'Caída', body: 'detalle' }, env)
        assert.deepEqual(r.sent.sort(), ['ntfy', 'telegram'])
        assert.deepEqual(r.failed, ['discord'])
        assert.equal(llamadas.filter((l) => String(l.url).includes('telegram')).length, 2)
        const ntfy = llamadas.find((l) => String(l.url).includes('ntfy'))
        assert.equal(ntfy.init.headers.Priority, '5')
    } finally {
        globalThis.fetch = original
    }
})
