// Nivel de log de Baileys por sesión.
//
// `BAILEYS_LOG_LEVEL` (por defecto `warn`) vale para todas las sesiones. Para diagnosticar una sesión
// sorda sin inundar los logs de las otras 20 (el nivel `debug` loguea cada nodo que entra y sale de
// WhatsApp), `BAILEYS_DEBUG_ORGS` lista los ids de las sesiones que sí suben a `debug`
// (`BAILEYS_DEBUG_LEVEL` cambia ese nivel, por ejemplo a `trace`). El resto sigue en el nivel base.

const NIVELES = new Set(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])

function nivelValido(valor, porDefecto) {
    const v = typeof valor === 'string' ? valor.trim().toLowerCase() : ''
    return NIVELES.has(v) ? v : porDefecto
}

/** Ids de sesión de `BAILEYS_DEBUG_ORGS` (separados por coma, sin espacios ni vacíos). */
export function orgsEnDebug(env = process.env) {
    return (env.BAILEYS_DEBUG_ORGS ?? '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
}

/** Nivel de pino para la sesión `orgId`. */
export function nivelDeLog(orgId, env = process.env) {
    const base = nivelValido(env.BAILEYS_LOG_LEVEL, 'warn')
    if (!orgsEnDebug(env).includes(orgId)) return base
    return nivelValido(env.BAILEYS_DEBUG_LEVEL, 'debug')
}
