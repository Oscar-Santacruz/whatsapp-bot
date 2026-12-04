// Barrido de sesiones: red de seguridad para lo que el watchdog del socket no ve (p. ej. un cuelgue ANTES
// de crear el socket: carga de auth, versión de WhatsApp Web, makeWASocket que nunca corre).
// La decisión es pura para poder probarla sin sockets.

export const SWEEP_INTERVAL_DEFAULT_MS = 90_000
// Un intento de conexión en curso que pasa de acá se da por colgado (el watchdog del socket corta a los 45 s).
export const ATTEMPT_MAX_DEFAULT_MS = 120_000
// Desconectada desde hace más que esto → aviso a Discord.
export const STUCK_ALERT_DEFAULT_MS = 5 * 60_000

const num = (v, min, def) => {
    const n = Number(v)
    return Number.isFinite(n) && n >= min ? n : def
}

export function sweepConfig(env = process.env) {
    return {
        intervalMs: num(env.WA_SWEEP_INTERVAL_MS, 1_000, SWEEP_INTERVAL_DEFAULT_MS),
        attemptMaxMs: num(env.WA_SWEEP_ATTEMPT_MAX_MS, 1_000, ATTEMPT_MAX_DEFAULT_MS),
        alertAfterMs: num(env.WA_SWEEP_ALERT_AFTER_MS, 1_000, STUCK_ALERT_DEFAULT_MS)
    }
}

/**
 * ¿Qué hace el barrido con una sesión?
 * - Conectada, abandonada o sin número vinculado: nada.
 * - Con reconnectTimer pendiente, o con un intento en curso que no pasó el tope: es un reconnect legítimo,
 *   no se pisa.
 * - Sin nada de lo anterior: está varada → reconectar.
 */
export function decidirBarrido(s, { now, attemptMaxMs, alertAfterMs, vinculada }) {
    if (!s || s.abandoned || s.isConnected || !vinculada) return { reconectar: false, avisar: false }
    const avisar = !s.stuckAlerted && s.disconnectedSince != null && now - s.disconnectedSince >= alertAfterMs
    const legitimo = Boolean(s.reconnectTimer) || (s.attemptStartedAt != null && now - s.attemptStartedAt < attemptMaxMs)
    return { reconectar: !legitimo, avisar }
}
