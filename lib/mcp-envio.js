// Envío de mensajes desde el MCP: texto (`enviar_mensaje`) y archivos (`enviar_archivo`, lib/mcp.js).
//
// Son las únicas herramientas del MCP que escriben: mandan un mensaje REAL desde el número de la sesión. Por eso:
//   - Solo existe para las sesiones habilitadas (ver `envioHabilitado`). Sin ninguna, la herramienta ni
//     aparece en tools/list.
//   - Pasa por la cola de la sesión (lib/queue.js): misma pausa anti-ban y simulación de tipeo que /send.
//   - Tiene su propio tope por sesión (por minuto y por hora), aparte del de /mcp. Textos y archivos
//     comparten el mismo tope.
//   - Cada envío queda registrado en `mcp_envios` (destino, tipo, largo del texto, bytes, jobId; no el texto
//     ni el archivo, que ya están en la cola) y en el log.
//
// Configuración:
//   MCP_ENVIO            — `off` lo apaga para todas las sesiones, sin tocar nada más.
//   MCP_ENVIO_ORG_IDS    — orgIds que pueden mandar. Si no está, puede mandar cada sesión que esté a la vez
//                          en MCP_ORG_IDS y en PRIVATE_ORG_IDS (las de un número personal que se lee por el
//                          MCP). Definida y vacía = ninguna.
//   MCP_ENVIO_POR_MIN    — default 3.
//   MCP_ENVIO_POR_HORA   — default 20.

import crypto from 'crypto'
import { db, now } from './db.js'
import { parseLista } from './private-orgs.js'

db.exec(`
CREATE TABLE IF NOT EXISTS mcp_envios (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    org_id     TEXT    NOT NULL,
    destino    TEXT    NOT NULL,
    job_id     INTEGER,
    caracteres INTEGER NOT NULL,
    hash       TEXT,                        -- sha256 del texto: para no mandar dos veces el mismo mensaje
    created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_mcp_envios_org ON mcp_envios(org_id, created_at);
`)
// enviar_archivo (19/12/2026): qué se mandó (texto, imagen, video, audio, documento) y cuántos bytes.
{
    const columnas = new Set(db.prepare(`PRAGMA table_info(mcp_envios)`).all().map((c) => c.name))
    if (!columnas.has('tipo')) db.exec(`ALTER TABLE mcp_envios ADD COLUMN tipo TEXT`)
    if (!columnas.has('bytes')) db.exec(`ALTER TABLE mcp_envios ADD COLUMN bytes INTEGER`)
}
const registrarStmt = db.prepare(`
    INSERT INTO mcp_envios (org_id, destino, caracteres, hash, created_at, tipo, bytes) VALUES (?, ?, ?, ?, ?, ?, ?)
`)
const jobDelRegistroStmt = db.prepare(`UPDATE mcp_envios SET job_id = ? WHERE id = ?`)
const borrarRegistroStmt = db.prepare(`DELETE FROM mcp_envios WHERE id = ?`)
const repetidoStmt = db.prepare(`
    SELECT job_id FROM mcp_envios
    WHERE org_id = ? AND destino = ? AND hash = ? AND created_at >= ? AND job_id IS NOT NULL
    ORDER BY id DESC LIMIT 1
`)

/** Un mismo texto al mismo destino dentro de esta ventana no sale de nuevo (un reintento del cliente). */
export const VENTANA_REPETIDO_MS = 2 * 60 * 1000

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
        return { motivo: `Tope de ${porMin} mensajes por minuto desde el MCP.`, esperaS: Number.isFinite(espera) ? espera : 60 }
    }
    if (lista.length >= porHora) {
        const espera = Math.ceil((3600_000 - (ahora - lista[0])) / 1000)
        return { motivo: `Tope de ${porHora} mensajes por hora desde el MCP.`, esperaS: Number.isFinite(espera) ? espera : 3600 }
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

/**
 * `encolar({ orgId, phone, message })` para texto; `encolarArchivo({ orgId, phone, tipo, file, mimetype,
 * fileName, caption })` para enviar_archivo (`file` en base64); `estado(orgId, jobId)`.
 */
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
    // Sale tal cual lo aprobó el usuario; solo se rechaza si no tiene nada.
    const t = typeof texto === 'string' ? texto : ''
    if (!t.trim()) throw new Error('El mensaje está vacío.')
    if (t.length > MAX_TEXTO_ENVIO) throw new Error(`El mensaje es muy largo (máximo ${MAX_TEXTO_ENVIO} caracteres).`)
    const hash = crypto.createHash('sha256').update(t).digest('hex')
    return encolarYEsperar({
        orgId, jid, hash, caracteres: t.length, tipo: 'texto', bytes: null, esperaMs, cadaMs,
        encolar: () => cola.encolar({ orgId, phone: jid, message: t }),
        detalleLog: `${t.length} caracteres`,
    })
}

/**
 * Encola un archivo (imagen, video, audio o documento, ya armado por lib/mcp-archivo.js) para `jid`, con
 * texto opcional abajo, y espera como enviarTexto. Mismos controles: sesión habilitada, tope compartido con
 * los textos, registro y anti-repetido.
 */
export async function enviarArchivo({ orgId, jid, archivo, texto = null, esperaMs = 30_000, cadaMs = 1000, alEncolar = null }) {
    if (!envioHabilitado(orgId)) throw new Error(`La sesión "${orgId}" no tiene habilitado el envío por el MCP.`)
    if (!cola || typeof cola.encolarArchivo !== 'function') throw new Error('El envío de archivos no está disponible en este bot.')
    const { buffer, tipo, mimetype, nombre } = archivo ?? {}
    if (!Buffer.isBuffer(buffer) || !buffer.length) throw new Error('El archivo vino vacío.')
    const caption = typeof texto === 'string' && texto.trim() ? texto : null
    if (caption && caption.length > MAX_TEXTO_ENVIO) {
        throw new Error(`El texto es muy largo (máximo ${MAX_TEXTO_ENVIO} caracteres).`)
    }
    if (caption && tipo === 'audio') {
        throw new Error('WhatsApp no deja poner texto abajo de un audio. Mandá el audio solo y el texto con enviar_mensaje.')
    }
    const hash = crypto
        .createHash('sha256')
        .update(JSON.stringify([tipo, mimetype, nombre, caption ?? '']))
        .update(buffer)
        .digest('hex')
    return encolarYEsperar({
        orgId, jid, hash, caracteres: caption?.length ?? 0, tipo, bytes: buffer.length, esperaMs, cadaMs,
        encolar: () =>
            cola.encolarArchivo({
                orgId, phone: jid, tipo, mimetype, fileName: nombre, caption, file: buffer.toString('base64'),
            }),
        detalleLog: `${tipo} ${mimetype} ${buffer.length} bytes${caption ? `, texto de ${caption.length} caracteres` : ''}`,
        alEncolar,
    })
}

async function encolarYEsperar({ orgId, jid, hash, caracteres, tipo, bytes, encolar, detalleLog, esperaMs, cadaMs, alEncolar = null }) {
    // Un cliente que se cansa de esperar y reintenta no tiene que mandarlo dos veces.
    const previo = repetidoStmt.get(orgId, jid, hash, now() - VENTANA_REPETIDO_MS)
    if (previo) {
        const e = cola.estado(orgId, previo.job_id)
        return {
            estado: e?.status === 'sent' ? 'enviado' : e?.status === 'failed' ? 'fallido' : 'en cola',
            jobId: previo.job_id,
            repetido: true,
            ...(e?.messageId ? { messageId: e.messageId } : {}),
            ...(e?.status === 'failed' ? { error: e.error ?? 'sin detalle' } : {}),
        }
    }

    const frenado = chequearTope(orgId)
    if (frenado) throw new Error(`${frenado.motivo} Probá de nuevo en ${frenado.esperaS} s.`)

    // Primero el registro: si no se puede anotar, no sale.
    let registroId
    try {
        registroId = registrarStmt.run(orgId, jid, caracteres, hash, now(), tipo, bytes).lastInsertRowid
    } catch (e) {
        console.error(`[mcp-envio ${orgId}] registro:`, e.message)
        throw new Error('No pude registrar el envío; no mandé nada.')
    }
    anotar(orgId)
    let jobId
    try {
        jobId = Number(encolar())
    } catch (e) {
        borrarRegistroStmt.run(registroId)
        throw e
    }
    jobDelRegistroStmt.run(jobId, registroId)
    console.log(`[mcp-envio ${orgId}] encolado #${jobId} a ${jid} (${detalleLog})`)
    // Ya está en la cola (y en la base): quien lo armó puede soltar lo que reservó antes de la espera.
    if (alEncolar) alEncolar()

    const hasta = Date.now() + esperaMs
    for (;;) {
        const e = cola.estado(orgId, jobId)
        if (e?.status === 'sent') return { estado: 'enviado', jobId, messageId: e.messageId ?? undefined }
        if (e?.status === 'failed') return { estado: 'fallido', jobId, error: e.error ?? 'sin detalle' }
        if (Date.now() >= hasta) return { estado: 'en cola', jobId }
        await dormir(cadaMs)
    }
}
