// Nivel de log de Baileys por sesión.
//
// `BAILEYS_LOG_LEVEL` (por defecto `warn`) vale para todas las sesiones. Para diagnosticar una sesión
// sorda sin inundar los logs de las otras 20 (el nivel `debug` loguea cada nodo que entra y sale de
// WhatsApp), `BAILEYS_DEBUG_ORGS` lista los ids de las sesiones que sí suben a `debug`
// (`BAILEYS_DEBUG_LEVEL` cambia ese nivel, por ejemplo a `trace`). El resto sigue en el nivel base.

import path from 'path'
import pino from 'pino'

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

/** Archivo donde va el log de una sesión en diagnóstico: `<dataDir>/debug-logs/<orgId>.log`. */
export function archivoDeDebug(orgId, dataDir) {
    return path.join(dataDir, 'debug-logs', `${orgId}.log`)
}

/**
 * Logger de pino de la sesión `orgId`. Las sesiones normales escriben a stdout como siempre. Las de
 * `BAILEYS_DEBUG_ORGS` escriben a un archivo en el volumen de datos (no a stdout): así el volumen del
 * nivel `debug` no inunda `docker logs` ni el logging driver (Seq), y el archivo sobrevive al recreate
 * del contenedor. La rotación/tope de tamaño es del host (logrotate con copytruncate).
 */
export function crearLogger(orgId, { env = process.env, dataDir = env.DATA_DIR || process.cwd() } = {}) {
    const opciones = { level: nivelDeLog(orgId, env), base: { org: orgId } }
    if (!orgsEnDebug(env).includes(orgId)) return pino(opciones)
    return pino(opciones, pino.destination({ dest: archivoDeDebug(orgId, dataDir), mkdir: true, sync: false }))
}
