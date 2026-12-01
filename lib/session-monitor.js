// Monitor de sesiones: detecta caídas, avisa por todos los canales (lib/alerts.js) y, si se habilita,
// reinicia el proceso para que Docker lo levante de nuevo.
//
// Por qué existe: el 30/11/2026 21:17 (PY) las 24 sesiones cayeron con 405 (versión de WA Web vieja).
// El reconnect de lib/whatsapp.js reintentaba para siempre, `/health` seguía en 200 y nadie se enteró.
//
// Qué mira, cada `MONITOR_INTERVAL_MS`:
// - Sesiones vinculadas (con `creds.me`) que llevan más de `SESSION_DOWN_ALERT_MS` desconectadas.
// - Tormentas de cierres: varias sesiones distintas cerrando con el mismo código en pocos minutos
//   (405 versión vieja, 440 otra instancia con la misma sesión, 403/500…). Avisa antes de los 5 min.
// - 401 (loggedOut): la sesión se desvincula y lib/whatsapp.js borra la carpeta, así que deja de contar
//   como vinculada. Se avisa en el momento: hay que volver a vincular a mano.
//
// El módulo no importa lib/whatsapp.js: recibe cómo leer las sesiones en `startSessionMonitor`, así se
// prueba sin Baileys.

import fs from 'node:fs'
import path from 'node:path'
import { sendAlert as defaultSendAlert } from './alerts.js'

const num = (v, d) => (v != null && v !== '' && Number.isFinite(Number(v)) ? Number(v) : d)

export function monitorConfig(env = process.env) {
    return {
        intervalMs: num(env.MONITOR_INTERVAL_MS, 30_000),
        sessionDownAlertMs: num(env.SESSION_DOWN_ALERT_MS, 5 * 60_000),
        criticalMinDown: num(env.CRITICAL_MIN_DOWN, 3),
        criticalRatio: num(env.CRITICAL_DOWN_RATIO, 0.2),
        stormWindowMs: num(env.CLOSE_STORM_WINDOW_MS, 5 * 60_000),
        stormMinOrgs: num(env.CLOSE_STORM_MIN_ORGS, 3),
        repeatCriticalMs: num(env.ALERT_REPEAT_CRITICAL_MS, 10 * 60_000),
        repeatWarningMs: num(env.ALERT_REPEAT_WARNING_MS, 30 * 60_000),
        heartbeatUrl: env.HEARTBEAT_URL || '',
        heartbeatMs: num(env.HEARTBEAT_INTERVAL_MS, 60_000),
        autoRestart: env.AUTO_RESTART_ON_OUTAGE === 'true',
        autoRestartAfterMs: num(env.AUTO_RESTART_AFTER_MS, 10 * 60_000),
        autoRestartRatio: num(env.AUTO_RESTART_DOWN_RATIO, 0.5),
        autoRestartMaxPerHour: num(env.AUTO_RESTART_MAX_PER_HOUR, 3),
        dataDir: env.DATA_DIR || process.cwd(),
    }
}

// Códigos de Baileys/WhatsApp con su explicación, para que la alerta diga qué hacer.
const CODE_HINTS = {
    401: 'loggedOut: el número desvinculó el dispositivo. Hay que volver a vincular.',
    403: 'forbidden: WhatsApp bloqueó la conexión (posible ban).',
    405: 'versión de WhatsApp Web rechazada: hay que actualizar la versión de Baileys/WA Web.',
    408: 'timeout de conexión: red o WhatsApp lento.',
    428: 'connectionClosed: WhatsApp cerró la conexión.',
    440: 'connectionReplaced: otra instancia abrió la misma sesión (¿dos bots corriendo?).',
    500: 'badSession: sesión corrupta.',
    503: 'WhatsApp no disponible.',
    515: 'restartRequired: normal después de vincular.',
}
// 515 es parte del flujo normal (después de escanear el QR) y no cuenta para tormentas.
const IGNORED_STORM_CODES = new Set([515])

export function createSessionMonitor({
    getSessions,
    isLinked,
    isReleased = () => false,
    sendAlert = defaultSendAlert,
    now = () => Date.now(),
    exit = (code) => process.exit(code),
    fetchImpl = (...a) => fetch(...a),
    config = monitorConfig(),
}) {
    const startedAt = now()
    /** orgId → { downSince, lastCode } */
    const orgState = new Map()
    /** cierres recientes: { orgId, code, at } */
    let closes = []
    let current = { level: 'ok', linked: 0, connected: 0, downOrgs: [], storms: [], uptimeS: 0 }
    let lastAlertAt = 0
    let lastAlertKey = ''
    let criticalSince = null
    let restarting = false

    function stateOf(orgId) {
        if (!orgState.has(orgId)) orgState.set(orgId, { downSince: null, lastCode: null })
        return orgState.get(orgId)
    }

    function recordClose(orgId, code) {
        const s = stateOf(orgId)
        s.lastCode = code ?? null
        if (s.downSince == null) s.downSince = now()
        closes.push({ orgId, code: code ?? null, at: now() })
        if (closes.length > 5000) closes = closes.slice(-2000)
        if (code === 401) {
            sendAlert({
                level: 'warning',
                title: `Sesión ${orgId} desvinculada (401)`,
                body: `${CODE_HINTS[401]}\nLa carpeta de auth se borró: no va a reconectar sola.`,
            }).catch(() => {})
        }
    }

    function recordOpen(orgId) {
        const s = stateOf(orgId)
        s.downSince = null
    }

    function forget(orgId) {
        orgState.delete(orgId)
    }

    function snapshot() {
        const t = now()
        const linked = []
        for (const [orgId, session] of getSessions()) {
            if (isReleased(orgId) || !isLinked(orgId)) continue
            const s = stateOf(orgId)
            if (session?.isConnected) {
                s.downSince = null
            } else if (s.downSince == null) {
                // Desconectada sin cierre registrado (p. ej. todavía arrancando): cuenta desde ahora.
                s.downSince = t
            }
            linked.push({
                orgId,
                connected: Boolean(session?.isConnected),
                downForMs: session?.isConnected ? 0 : t - s.downSince,
                lastCode: s.lastCode,
            })
        }

        // Una sesión que tiene cierres pero ya no está en el mapa (logout) no cuenta como caída acá.
        closes = closes.filter((c) => t - c.at <= config.stormWindowMs)
        const byCode = new Map()
        for (const c of closes) {
            if (c.code == null || IGNORED_STORM_CODES.has(c.code)) continue
            if (!byCode.has(c.code)) byCode.set(c.code, new Set())
            byCode.get(c.code).add(c.orgId)
        }
        const storms = [...byCode.entries()]
            .filter(([, orgs]) => orgs.size >= config.stormMinOrgs)
            .map(([code, orgs]) => ({ code, orgs: orgs.size }))

        const downOrgs = linked.filter((l) => !l.connected && l.downForMs >= config.sessionDownAlertMs)
        const total = linked.length
        const down = downOrgs.length
        let level = 'ok'
        if (down > 0) level = 'warning'
        if (
            (down >= config.criticalMinDown) ||
            (total > 0 && down > 0 && down / total >= config.criticalRatio) ||
            storms.length > 0
        ) level = 'critical'

        return {
            level,
            linked: total,
            connected: linked.filter((l) => l.connected).length,
            downOrgs,
            storms,
            uptimeS: Math.round((t - startedAt) / 1000),
        }
    }

    function describe(snap) {
        const lines = [`Conectadas: ${snap.connected}/${snap.linked} sesiones vinculadas.`]
        if (snap.downOrgs.length) {
            lines.push(`Caídas hace más de ${Math.round(config.sessionDownAlertMs / 60_000)} min: ${snap.downOrgs.length}`)
            for (const d of snap.downOrgs.slice(0, 15)) {
                lines.push(`• ${d.orgId}: ${Math.round(d.downForMs / 60_000)} min, último código ${d.lastCode ?? '—'}`)
            }
            if (snap.downOrgs.length > 15) lines.push(`…y ${snap.downOrgs.length - 15} más`)
        }
        for (const s of snap.storms) {
            lines.push(`Tormenta: ${s.orgs} sesiones cerraron con ${s.code} en ${Math.round(config.stormWindowMs / 60_000)} min. ${CODE_HINTS[s.code] ?? ''}`)
        }
        const codes = new Set(snap.downOrgs.map((d) => d.lastCode).filter((c) => c != null))
        for (const c of codes) if (CODE_HINTS[c] && !snap.storms.some((s) => s.code === c)) lines.push(`Código ${c}: ${CODE_HINTS[c]}`)
        return lines.join('\n')
    }

    async function maybeRestart(snap) {
        if (!config.autoRestart || restarting) return
        if (snap.level !== 'critical' || snap.linked === 0) { criticalSince = null; return }
        criticalSince ??= now()
        const ratio = snap.downOrgs.length / snap.linked
        if (now() - criticalSince < config.autoRestartAfterMs || ratio < config.autoRestartRatio) return

        // Tope de reinicios por hora, guardado en disco: un reinicio que no arregla nada no puede quedar en loop.
        const file = path.join(config.dataDir, '.monitor-restarts.json')
        let history = []
        try { history = JSON.parse(fs.readFileSync(file, 'utf-8')) } catch { /* primera vez */ }
        history = (Array.isArray(history) ? history : []).filter((t) => now() - t < 3_600_000)
        if (history.length >= config.autoRestartMaxPerHour) {
            if (!restarting) {
                restarting = true // se avisa una vez y no se insiste hasta el próximo arranque
                await sendAlert({
                    level: 'critical',
                    title: 'Auto-restart agotado: hace falta una mano',
                    body: `Ya reinicié ${history.length} veces en la última hora y sigue caído.\n${describe(snap)}`,
                })
            }
            return
        }
        restarting = true
        history.push(now())
        try { fs.writeFileSync(file, JSON.stringify(history)) } catch (e) { console.error('[monitor] no pude guardar el historial de reinicios:', e.message) }
        await sendAlert({
            level: 'critical',
            title: 'Reiniciando el bot por caída masiva',
            body: `${Math.round(ratio * 100)}% de las sesiones caídas hace ${Math.round((now() - criticalSince) / 60_000)} min. Reinicio ${history.length}/${config.autoRestartMaxPerHour} de esta hora.\n${describe(snap)}`,
        })
        console.error('[monitor] saliendo con código 1 para que Docker reinicie el contenedor')
        exit(1)
    }

    async function tick() {
        const snap = snapshot()
        const prev = current
        current = snap
        const t = now()
        const rank = { ok: 0, warning: 1, critical: 2 }
        // Una sesión nueva que cae, o una tormenta con otro código, es noticia aunque el nivel no cambie.
        const key = `${snap.level}|${snap.downOrgs.map((d) => d.orgId).sort().join(',')}|${snap.storms.map((s) => s.code).join(',')}`

        if (snap.level === 'ok') {
            if (prev.level !== 'ok') {
                lastAlertKey = ''
                await sendAlert({ level: 'resolved', title: 'Sesiones recuperadas', body: describe(snap) })
            }
        } else {
            const repeatMs = snap.level === 'critical' ? config.repeatCriticalMs : config.repeatWarningMs
            const worse = rank[snap.level] > rank[prev.level]
            const changed = key !== lastAlertKey && snap.downOrgs.length >= prev.downOrgs.length
            if (worse || changed || t - lastAlertAt >= repeatMs) {
                lastAlertAt = t
                lastAlertKey = key
                const title = snap.level === 'critical'
                    ? `CAÍDA: ${snap.downOrgs.length}/${snap.linked} sesiones desconectadas`
                    : `${snap.downOrgs.length} sesión(es) desconectada(s)`
                await sendAlert({ level: snap.level, title, body: describe(snap) })
            }
        }
        await maybeRestart(snap)
        return snap
    }

    async function heartbeat() {
        if (!config.heartbeatUrl) return
        // Healthchecks.io (y compatibles): `<url>` = vivo y bien, `<url>/fail` = vivo pero caído.
        // Si el proceso o la VM mueren, el ping deja de llegar y avisa Healthchecks.
        const url = current.level === 'critical' ? `${config.heartbeatUrl.replace(/\/$/, '')}/fail` : config.heartbeatUrl
        try {
            await fetchImpl(url, { method: 'POST', body: describe(current), signal: AbortSignal.timeout(10_000) })
        } catch (e) {
            console.warn(`[monitor] heartbeat falló: ${e?.message ?? e}`)
        }
    }

    const timers = []
    function start() {
        const safe = (fn) => () => fn().catch((e) => console.error('[monitor] error:', e?.message ?? e))
        timers.push(setInterval(safe(tick), config.intervalMs))
        if (config.heartbeatUrl) timers.push(setInterval(safe(heartbeat), config.heartbeatMs))
        for (const t of timers) t.unref?.()
    }
    function stop() {
        while (timers.length) clearInterval(timers.pop())
    }

    return {
        recordClose,
        recordOpen,
        forget,
        tick,
        heartbeat,
        start,
        stop,
        status: () => ({ ...current, config: { autoRestart: config.autoRestart, heartbeat: Boolean(config.heartbeatUrl) } }),
    }
}

// Instancia del proceso. lib/whatsapp.js registra los eventos acá aunque el monitor todavía no haya arrancado.
let instance = null
const pending = []

export function startSessionMonitor(deps) {
    instance = createSessionMonitor(deps)
    for (const [fn, args] of pending.splice(0)) instance[fn](...args)
    instance.start()
    return instance
}

function call(fn, ...args) {
    if (instance) instance[fn](...args)
    else if (pending.length < 1000) pending.push([fn, args])
}

export const monitorRecordClose = (orgId, code) => call('recordClose', orgId, code)
export const monitorRecordOpen = (orgId) => call('recordOpen', orgId)
export const monitorForget = (orgId) => call('forget', orgId)
export const monitorStatus = () => instance?.status() ?? null
