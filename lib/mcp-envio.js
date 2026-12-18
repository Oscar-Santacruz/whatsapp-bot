// Envío de mensajes de texto desde el MCP (herramienta `enviar_mensaje` de lib/mcp.js).
//
// Es la única herramienta del MCP que escribe: manda un mensaje REAL desde el número de la sesión. Por eso:
//   - Solo existe para las sesiones habilitadas (ver `envioHabilitado`). Sin ninguna, la herramienta ni
//     aparece en tools/list.
//   - Pasa por la cola de la sesión (lib/queue.js): misma pausa anti-ban y simulación de tipeo que /send.
//   - Tiene su propio tope por sesión (por minuto y por hora), aparte del de /mcp.
//   - Cada envío queda registrado en `mcp_envios` (destino, largo, jobId; no el texto, que ya está en la
//     cola) y en el log.
//
// Configuración:
//   MCP_ENVIO            — `off` lo apaga para todas las sesiones, sin tocar nada más.
//   MCP_ENVIO_ORG_IDS    — orgIds que pueden mandar. Si no está, puede mandar cada sesión que esté a la vez
//                          en MCP_ORG_IDS y en PRIVATE_ORG_IDS (las de un número personal que se lee por el
//                          MCP). Definida y vacía = ninguna.
//   MCP_ENVIO_POR_MIN    — default 3.
//   MCP_ENVIO_POR_HORA   — default 20.

import { db, now } from './db.js'
import { parseLista } from './private-orgs.js'

db.exec(`
CREATE TABLE IF NOT EXISTS mcp_envios (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    org_id     TEXT    NOT NULL,
    destino    TEXT    NOT NULL,
    job_id     INTEGER,
    caracteres INTEGER NOT NULL,
    created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_mcp_envios_org ON mcp_envios(org_id, created_at);
`)
const registrarStmt = db.prepare(`
    INSERT INTO mcp_envios (org_id, destino, job_id, caracteres, created_at) VALUES (?, ?, ?, ?, ?)
`)

export const MAX_TEXTO_ENVIO = 4000

/** ¿Puede esta sesión mandar mensajes por el MCP? */
export function envioHabilitado(orgId) {
    if (!orgId) return false
    if (String(process.env.MCP_ENVIO ?? '').trim().toLowerCase() === 'off') return false
    if (process.env.MCP_ENVIO_ORG_IDS !== undefined) return parseLista(process.env.MCP_ENVIO_ORG_IDS).has(orgId)
    return parseLista(process.env.MCP_ORG_IDS).has(orgId) && parseLista(process.env.PRIVATE_ORG_IDS).has(orgId)
}

function tope(nombre, def) {
    const n = Number(process.env[nombre])
    return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : def
}

// orgId → marcas de tiempo (ms) de los envíos de la última hora. En memoria, como lib/rate-limit.js.
const envios = new Map()

/** null si puede mandar; si no, el mensaje de por qué no y cuántos segundos esperar. */
export function chequearTope(orgId, ahora = Date.now()) {
    const lista = (envios.get(orgId) ?? []).filter((t) => ahora - t < 3600_000)
    envios.set(orgId, lista)
    const porMin = tope('MCP_ENVIO_POR_MIN', 3)
    const porHora = tope('MCP_ENVIO_POR_HORA', 20)
    const ultimoMin = lista.filter((t) => ahora - t < 60_000)
    if (ultimoMin.length >= porMin) {
        const espera = Math.ceil((60_000 - (ahora - ultimoMin[0])) / 1000)
        return { motivo: `Tope de ${porMin} mensajes por minuto desde el MCP.`, esperaS: espera }
    }
    if (lista.length >= porHora) {
        const espera = Math.ceil((3600_000 - (ahora - lista[0])) / 1000)
        return { motivo: `Tope de ${porHora} mensajes por hora desde el MCP.`, esperaS: espera }
    }
    return null
}

function anotar(orgId, ahora = Date.now()) {
    const lista = envios.get(orgId) ?? []
    lista.push(ahora)
    envios.set(orgId, lista)
}

/** Solo para tests: vacía los contadores. */
export function __reiniciarTopesEnvio() {
    envios.clear()
}

// ── Cola (index.js pasa enqueueText y getJobStatus de lib/queue.js; los tests, falsos) ─────────

let cola = null

export function setColaEnvio(c) {
    cola = c && typeof c.encolar === 'function' && typeof c.estado === 'function' ? c : null
}

const dormir = (ms) => new Promise((r) => setTimeout(r, ms))

/**
 * Encola el texto para `jid` (grupo, número o @lid) y espera hasta `esperaMs` a saber si salió.
 * Devuelve `{ estado: 'enviado' | 'fallido' | 'en cola', jobId, messageId?, error? }`.
 * Tira `Error` con el motivo si no se puede mandar (deshabilitada, tope, sin cola).
 */
export async function enviarTexto({ orgId, jid, texto, esperaMs = 30_000, cadaMs = 1000 }) {
    if (!envioHabilitado(orgId)) throw new Error(`La sesión "${orgId}" no tiene habilitado el envío por el MCP.`)
    if (!cola) throw new Error('El envío no está disponible en este bot.')
    const t = typeof texto === 'string' ? texto.trim() : ''
    if (!t) throw new Error('El mensaje está vacío.')
    if (t.length > MAX_TEXTO_ENVIO) throw new Error(`El mensaje es muy largo (máximo ${MAX_TEXTO_ENVIO} caracteres).`)
    const frenado = chequearTope(orgId)
    if (frenado) throw new Error(`${frenado.motivo} Probá de nuevo en ${frenado.esperaS} s.`)

    anotar(orgId)
    const jobId = Number(cola.encolar({ orgId, phone: jid, message: t }))
    try {
        registrarStmt.run(orgId, jid, jobId, t.length, now())
    } catch (e) {
        console.error(`[mcp-envio ${orgId}] registro:`, e.message)
    }
    console.log(`[mcp-envio ${orgId}] encolado #${jobId} a ${jid} (${t.length} caracteres)`)

    const hasta = Date.now() + esperaMs
    for (;;) {
        const e = cola.estado(orgId, jobId)
        if (e?.status === 'sent') return { estado: 'enviado', jobId, messageId: e.messageId ?? undefined }
        if (e?.status === 'failed') return { estado: 'fallido', jobId, error: e.error ?? 'sin detalle' }
        if (Date.now() >= hasta) return { estado: 'en cola', jobId }
        await dormir(cadaMs)
    }
}
