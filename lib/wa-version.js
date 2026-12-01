// Versión de WhatsApp Web que anuncia el socket de Baileys.
//
// Si la versión queda vieja, WhatsApp corta la conexión con `stream error 405` y la sesión no vuelve
// más. Pasó el 30/11/2026: `fetchLatestBaileysVersion` lee un archivo del repo de Baileys en GitHub,
// ese archivo estaba atrasado (2.3000.1043857760) y se cayeron las 24 sesiones a la vez.
//
// Orden de fuentes:
//   1. `waweb`: `fetchLatestWaWebVersion`, la revisión viva que publica web.whatsapp.com.
//   2. `baileys-github`: `fetchLatestBaileysVersion`, la del repo de Baileys (puede venir atrasada).
//   3. `default`: no se pasa `version` y Baileys usa la que trae adentro.
//
// Ojo: las dos funciones de Baileys NO tiran cuando fallan, devuelven `{ version: <la de adentro>,
// isLatest: false, error }`. Un resultado sólo cuenta si vino con `isLatest: true`.
//
// El resultado queda en memoria `WA_VERSION_TTL_MS` (10 min por defecto) y las consultas al mismo
// tiempo comparten la misma promesa: 24 sesiones reconectando juntas hacen un solo request.

const TTL_MS = Number(process.env.WA_VERSION_TTL_MS) || 10 * 60 * 1000
// Si fallaron todas las fuentes no guardamos el default 10 min: reintentamos al minuto.
const FAILED_TTL_MS = Number(process.env.WA_VERSION_FAILED_TTL_MS) || 60 * 1000
const FETCH_TIMEOUT_MS = Number(process.env.WA_VERSION_TIMEOUT_MS) || 5000

// Mínimo entre dos invalidaciones forzadas (por un 405): 24 sesiones cayendo juntas no martillan la fuente.
const MIN_FORCED_REFRESH_MS = Number(process.env.WA_VERSION_MIN_REFRESH_MS) || 60 * 1000

let cached = null // { result, expiresAt }
let inFlight = null
let lastInvalidatedAt = 0

function withTimeout(promise, ms) {
    let timer
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timeout tras ${ms} ms`)), ms)
    })
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

function isValidVersion(v) {
    return Array.isArray(v) && v.length === 3 && v.every((n) => Number.isInteger(n) && n >= 0)
}

async function tryFetch(fn) {
    if (typeof fn !== 'function') return { ok: false, reason: 'no disponible' }
    try {
        const res = await withTimeout(Promise.resolve().then(() => fn()), FETCH_TIMEOUT_MS)
        if (res?.isLatest && isValidVersion(res.version)) return { ok: true, version: res.version }
        const reason = res?.error?.message || res?.error || 'sin versión válida'
        return { ok: false, reason: String(reason) }
    } catch (err) {
        return { ok: false, reason: err?.message || String(err) }
    }
}

async function resolve(fetchers) {
    const waweb = await tryFetch(fetchers.fetchLatestWaWebVersion)
    if (waweb.ok) return { version: waweb.version, source: 'waweb' }
    console.warn(`[WA-VERSION] fetchLatestWaWebVersion falló (${waweb.reason}); pruebo con baileys-github`)

    const gh = await tryFetch(fetchers.fetchLatestBaileysVersion)
    if (gh.ok) return { version: gh.version, source: 'baileys-github' }
    console.warn(`[WA-VERSION] fetchLatestBaileysVersion falló (${gh.reason}); sigo con el default de Baileys`)

    return { version: undefined, source: 'default' }
}

/**
 * Devuelve `{ version, source }`. `version` es `[2, 3000, N]`, o `undefined` si hay que dejar el
 * default de Baileys. `source` es `waweb` | `baileys-github` | `default`. Nunca tira.
 *
 * @param {{ fetchLatestWaWebVersion?: Function, fetchLatestBaileysVersion?: Function }} fetchers
 */
export async function getWaVersion(fetchers) {
    if (cached && cached.expiresAt > Date.now()) return cached.result
    if (inFlight) return inFlight

    inFlight = resolve(fetchers)
        .then((result) => {
            const ttl = result.source === 'default' ? FAILED_TTL_MS : TTL_MS
            cached = { result, expiresAt: Date.now() + ttl }
            const shown = result.version ? result.version.join('.') : '(default de Baileys)'
            console.log(`[WA-VERSION] Usando WhatsApp Web ${shown} (fuente: ${result.source})`)
            return result
        })
        .finally(() => {
            inFlight = null
        })
    return inFlight
}

/**
 * Tira la versión cacheada para que el próximo `getWaVersion` la vuelva a pedir. Se llama cuando
 * WhatsApp cierra con 405 (versión vieja): sin esto las sesiones reconectarían con la misma versión
 * hasta que venza el caché. Como mucho una vez por `WA_VERSION_MIN_REFRESH_MS` (1 min); devuelve
 * `true` si invalidó.
 */
export function invalidateWaVersion() {
    const now = Date.now()
    if (now - lastInvalidatedAt < MIN_FORCED_REFRESH_MS) return false
    lastInvalidatedAt = now
    cached = null
    console.warn('[WA-VERSION] Caché invalidado (cierre 405): el próximo reconnect pide la versión de nuevo')
    return true
}

/** Para tests: olvida la versión cacheada. */
export function resetWaVersionCache() {
    cached = null
    inFlight = null
    lastInvalidatedAt = 0
}
