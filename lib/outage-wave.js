// Detector de OLA de caídas: muchas sesiones cerrando con 503 en pocos minutos es WhatsApp, no algo local.
// Solo observa y avisa: no toca sesiones ni la reconexión. La lógica es pura (notificadores y reloj
// inyectados) para poder probarla sin red.

const num = (v, min, def) => {
    const n = Number(v)
    return Number.isFinite(n) && n >= min ? n : def
}

export function waveConfig(env = process.env) {
    return {
        minSessions: num(env.WA_WAVE_MIN_SESSIONS, 1, 5),
        windowMs: num(env.WA_WAVE_WINDOW_MS, 1_000, 5 * 60_000),
        quietMs: num(env.WA_WAVE_QUIET_MS, 1_000, 10 * 60_000)
    }
}

/**
 * - `registrar(orgId, now)`: una sesión cerró con 503. Si hay MÁS de `minSessions` sesiones distintas en la
 *   ventana, avisa UNA vez (inicio de la ola).
 * - `revisar(now)`: si la ola está activa y pasó `quietMs` sin cortes, avisa el fin y rearma.
 * `estaConectada(orgId)` sirve para contar cuántas reconectaron al cerrar la ola.
 */
export function createWaveDetector({ minSessions, windowMs, quietMs, notifyStart, notifyEnd, estaConectada = () => false }) {
    let eventos = [] // { orgId, ts } dentro de la ventana
    let activa = false
    let inicio = 0
    let ultimoCorte = 0
    let afectadas = new Set()

    const avisar = (fn, payload) => {
        Promise.resolve()
            .then(() => fn(payload))
            .catch((e) => console.error('[WA] Falló el aviso de ola de caídas:', e?.message ?? e))
    }

    return {
        registrar(orgId, now = Date.now()) {
            eventos = eventos.filter((e) => now - e.ts <= windowMs)
            eventos.push({ orgId, ts: now })
            ultimoCorte = now
            if (activa) {
                afectadas.add(orgId)
                return
            }
            const orgs = new Set(eventos.map((e) => e.orgId))
            if (orgs.size > minSessions) {
                activa = true
                inicio = now
                afectadas = orgs
                avisar(notifyStart, { count: orgs.size, orgIds: [...orgs], at: now, windowMs })
            }
        },
        revisar(now = Date.now()) {
            if (!activa || now - ultimoCorte < quietMs) return
            activa = false
            const orgIds = [...afectadas]
            const reconectadas = orgIds.filter((o) => estaConectada(o)).length
            avisar(notifyEnd, { count: orgIds.length, reconectadas, caidas: orgIds.length - reconectadas, startedAt: inicio, endedAt: ultimoCorte })
            eventos = []
            afectadas = new Set()
        },
        get activa() {
            return activa
        }
    }
}
