// Watchdog de conexión: un socket que ya existe pero no llega a 'open' ni a 'close' en `ms` se da por
// colgado. Pasó el 04/12/2026 a las 01:30 UTC: tras un `stream:error 503` la sesión de una org
// registró la versión de WhatsApp Web y nunca más emitió un evento, o sea nunca reintentó.

export const CONNECT_TIMEOUT_DEFAULT_MS = 45_000

export function connectTimeoutMs(env = process.env) {
    const n = Number(env.WA_CONNECT_TIMEOUT_MS)
    return Number.isFinite(n) && n >= 5_000 ? n : CONNECT_TIMEOUT_DEFAULT_MS
}

/** Arma el timer. `cancel()` es idempotente y se llama en cuanto llega 'open' o 'close'. */
export function armConnectWatchdog({ ms, onTimeout }) {
    let timer = setTimeout(() => {
        timer = null
        onTimeout()
    }, ms)
    timer.unref?.()
    return {
        cancel() {
            if (timer) clearTimeout(timer)
            timer = null
        }
    }
}
