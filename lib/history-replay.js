// Reenvío al SAAS de los mensajes que WhatsApp entrega por `messaging-history.set` (el history sync que
// llega al vincular un dispositivo o al pedir historial). Hasta ahora esos mensajes se ignoraban: si una
// sesión estuvo sorda, lo que el teléfono sí recibió no llegaba nunca a Flota.
//
// Sale por el mismo camino que `POST /api/admin/replay` (`replayStoredMessage`): webhook omnichannel
// marcado `replay`, que el SAAS guarda sin contestar y de forma idempotente por (org, messageId). Por eso
// reenviar de más es inocuo y un mensaje que ya había llegado en vivo no se duplica.

const HISTORY_REPLAY = (process.env.HISTORY_REPLAY ?? 'on').toLowerCase()
const MAX_AGE_HOURS = Number(process.env.HISTORY_REPLAY_MAX_AGE_H) || 72
const MAX_MESSAGES = Number(process.env.HISTORY_REPLAY_MAX) || 2000
const PAUSE_MS = Number(process.env.HISTORY_REPLAY_PAUSE_MS ?? 150)

/** Tipos que el webhook omnichannel descarta igual: ni vale la pena reenviarlos. */
const TIPOS_IGNORADOS = new Set(['reactionMessage', 'protocolMessage', 'senderKeyDistributionMessage'])

function esDeChat(jid) {
    if (typeof jid !== 'string' || !jid) return false
    return !(jid.endsWith('@broadcast') || jid === 'status@broadcast' || jid.endsWith('@newsletter'))
}

function tipoUtil(message) {
    const claves = Object.keys(message ?? {}).filter((k) => k !== 'messageContextInfo')
    return claves.length > 0 && !claves.every((k) => TIPOS_IGNORADOS.has(k))
}

function segundos(ts) {
    // messageTimestamp puede ser number, string o Long ({ low, high }).
    if (ts == null) return 0
    if (typeof ts === 'object' && typeof ts.toNumber === 'function') return ts.toNumber()
    return Number(ts) || 0
}

/**
 * Se queda con los mensajes ENTRANTES de chats reales, recientes y de un tipo que el SAAS use, del más viejo
 * al más nuevo y con tope. Lo que ya llegó en vivo igual se reenvía: el SAAS lo deduplica.
 */
export function seleccionarHistorial(messages, { ahoraMs = Date.now(), maxAgeHours = MAX_AGE_HOURS, max = MAX_MESSAGES } = {}) {
    if (!Array.isArray(messages)) return []
    const desde = ahoraMs / 1000 - maxAgeHours * 3600
    return messages
        .filter((m) => m?.key?.id && m.message && !m.key.fromMe && esDeChat(m.key.remoteJid))
        .filter((m) => tipoUtil(m.message))
        .filter((m) => segundos(m.messageTimestamp) >= desde)
        .sort((a, b) => segundos(a.messageTimestamp) - segundos(b.messageTimestamp))
        .slice(-max)
}

// Un solo reenvío a la vez por org: dos history sync seguidos no deben pisarse ni duplicar la carga.
const enCurso = new Map()

/**
 * Reenvía el historial recibido. `replay(orgId, waMessage)` es `replayStoredMessage`. Devuelve un resumen
 * y nunca tira: un fallo de entrega no tiene que tirar abajo el handler del socket.
 */
export function reenviarHistorial(orgId, messages, { replay, log = console, pausaMs = PAUSE_MS, ...opts } = {}) {
    if (HISTORY_REPLAY === 'off' || HISTORY_REPLAY === 'false' || HISTORY_REPLAY === '0') {
        return Promise.resolve({ enviados: 0, fallidos: 0, omitidos: 0, desactivado: true })
    }
    const lista = seleccionarHistorial(messages, opts)
    if (lista.length === 0) return Promise.resolve({ enviados: 0, fallidos: 0, omitidos: 0 })

    const previo = enCurso.get(orgId) ?? Promise.resolve()
    const trabajo = previo.then(async () => {
        let enviados = 0
        let fallidos = 0
        let omitidos = 0
        log.log(`[history-replay ${orgId}] reenviando ${lista.length} mensajes del historial`)
        for (const msg of lista) {
            try {
                const r = await replay(orgId, msg)
                if (r?.ok) enviados++
                else if (r?.motivo === 'descartado') omitidos++
                else fallidos++
            } catch (err) {
                fallidos++
                log.warn(`[history-replay ${orgId}] ${msg.key.id}: ${err?.message ?? err}`)
            }
            if (pausaMs > 0) await new Promise((r) => setTimeout(r, pausaMs))
        }
        log.log(`[history-replay ${orgId}] listo: enviados=${enviados} fallidos=${fallidos} omitidos=${omitidos}`)
        return { enviados, fallidos, omitidos }
    })
    const cola = trabajo.catch(() => {})
    enCurso.set(orgId, cola)
    cola.then(() => {
        if (enCurso.get(orgId) === cola) enCurso.delete(orgId)
    })
    return trabajo
}
