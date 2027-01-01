import { db, now } from './db.js'

const TTL_MS = 7 * 24 * 60 * 60 * 1000

const insertStmt = db.prepare(`
    INSERT OR REPLACE INTO message_store
        (org_id, remote_jid, message_id, from_me, message_json, participant, created_at,
         push_name, sent_at, remote_jid_alt)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`)

// El history sync no pisa lo que ya llegó en vivo (mismo mensaje, misma clave).
const insertIgnoreStmt = db.prepare(`
    INSERT OR IGNORE INTO message_store
        (org_id, remote_jid, message_id, from_me, message_json, participant, created_at,
         push_name, sent_at, remote_jid_alt)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`)

/** `messageTimestamp` de Baileys (segundos: number, string o Long) en ms, o null. */
export function sentAtMs(ts) {
    if (ts == null) return null
    const seg = typeof ts === 'object' && typeof ts.toNumber === 'function' ? ts.toNumber() : Number(ts)
    return Number.isFinite(seg) && seg > 0 ? seg * 1000 : null
}

function filaDe(orgId, waMessage) {
    const { key, message } = waMessage
    const alt = typeof key.remoteJidAlt === 'string' && key.remoteJidAlt ? key.remoteJidAlt : null
    return [
        orgId,
        key.remoteJid || '',
        key.id,
        key.fromMe ? 1 : 0,
        JSON.stringify(message),
        // En el history sync el participante puede venir fuera de la key.
        key.participant || waMessage.participant || null,
        now(),
        typeof waMessage.pushName === 'string' && waMessage.pushName ? waMessage.pushName : null,
        sentAtMs(waMessage.messageTimestamp),
        alt,
    ]
}

const selectStmt = db.prepare(`
    SELECT message_json FROM message_store
    WHERE org_id = ? AND remote_jid = ? AND message_id = ? AND from_me = ?
`)

const selectQuotedStmt = db.prepare(`
    SELECT from_me, message_json, participant FROM message_store
    WHERE org_id = ? AND remote_jid = ? AND message_id = ?
    ORDER BY from_me
    LIMIT 1
`)

const selectLidStmt = db.prepare(`
    SELECT remote_jid, from_me, message_json FROM message_store
    WHERE org_id = ? AND message_id = ? AND remote_jid LIKE '%@lid'
    ORDER BY from_me
    LIMIT 1
`)

const cleanupStmt = db.prepare(`DELETE FROM message_store WHERE created_at < ?`)

export function saveMessage(orgId, waMessage) {
    if (!waMessage?.key?.id || !waMessage?.message) return
    try {
        insertStmt.run(...filaDe(orgId, waMessage))
    } catch (e) {
        console.error('[store] saveMessage error:', e.message)
    }
}

function esChatReal(jid) {
    if (typeof jid !== 'string' || !jid) return false
    return !(jid.endsWith('@broadcast') || jid.endsWith('@newsletter'))
}

const guardarHistorialTx = db.transaction((orgId, lista) => {
    let guardados = 0
    for (const m of lista) guardados += insertIgnoreStmt.run(...filaDe(orgId, m)).changes
    return guardados
})

/**
 * Guarda en el store los mensajes del history sync (`messaging-history.set`) de una sesión privada (ver
 * lib/private-orgs.js), para que el MCP pueda leer lo que había en el teléfono al vincularlo. Solo chats
 * reales y solo lo que entra en la ventana del store (7 días, por la hora en que se mandó): lo más viejo lo
 * borraría la limpieza de todos modos. Nunca tira.
 */
export function saveHistoryMessages(orgId, messages, { ahoraMs = Date.now() } = {}) {
    if (!orgId || !Array.isArray(messages) || messages.length === 0) return 0
    const desde = ahoraMs - TTL_MS
    const lista = messages.filter((m) => {
        if (!m?.key?.id || !m.message || !esChatReal(m.key.remoteJid)) return false
        const enviado = sentAtMs(m.messageTimestamp)
        return enviado != null && enviado >= desde
    })
    if (lista.length === 0) return 0
    try {
        return guardarHistorialTx(orgId, lista)
    } catch (e) {
        console.error(`[store ${orgId}] saveHistoryMessages error:`, e.message)
        return 0
    }
}

export function getStoredMessage(orgId, remoteJid, messageId, fromMe) {
    try {
        const row = selectStmt.get(orgId, remoteJid || '', messageId, fromMe ? 1 : 0)
        if (!row) return undefined
        return JSON.parse(row.message_json)
    } catch (e) {
        console.error('[store] getStoredMessage error:', e.message)
        return undefined
    }
}

/**
 * El mensaje guardado tal como lo pide Baileys en `sendMessage(jid, content, { quoted })`: key + message.
 * En un grupo la key necesita al participante; un mensaje guardado antes de que se guardara el participante
 * no se puede citar ahí y devuelve undefined (se manda sin cita en vez de con una cita rota).
 */
export function getStoredQuoted(orgId, remoteJid, messageId) {
    try {
        const row = selectQuotedStmt.get(orgId, remoteJid || '', messageId)
        if (!row) return undefined
        const esGrupo = (remoteJid || '').endsWith('@g.us')
        if (esGrupo && !row.from_me && !row.participant) return undefined
        return {
            key: {
                remoteJid,
                id: messageId,
                fromMe: Boolean(row.from_me),
                ...(row.participant ? { participant: row.participant } : {}),
            },
            message: JSON.parse(row.message_json),
        }
    } catch (e) {
        console.error('[store] getStoredQuoted error:', e.message)
        return undefined
    }
}

/**
 * Un mensaje de un chat privado que llegó con el jid `@lid`, buscado sólo por su id. Devuelve el jid con el
 * que llegó para que quien llama confirme que es el mismo contacto antes de usarlo (ver lib/quoted.js).
 */
export function getStoredLidMessage(orgId, messageId) {
    try {
        const row = selectLidStmt.get(orgId, messageId)
        if (!row) return undefined
        return { remoteJid: row.remote_jid, fromMe: Boolean(row.from_me), message: JSON.parse(row.message_json) }
    } catch (e) {
        console.error('[store] getStoredLidMessage error:', e.message)
        return undefined
    }
}

export function cleanupOldMessages() {
    try {
        const cutoff = now() - TTL_MS
        const result = cleanupStmt.run(cutoff)
        if (result.changes > 0) {
            console.log(`[store] Cleaned ${result.changes} old messages`)
        }
    } catch (e) {
        console.error('[store] cleanup error:', e.message)
    }
}

setInterval(cleanupOldMessages, 60 * 60 * 1000)

const byIdStmt = db.prepare(`
    SELECT remote_jid, from_me, participant, message_json, created_at
    FROM message_store WHERE org_id = ? AND message_id = ? ORDER BY from_me LIMIT 1
`)

/** Un mensaje guardado, tal como lo entregó Baileys (key + message), buscado por org e id. */
export function getStoredWaMessage(orgId, messageId) {
    const r = byIdStmt.get(orgId, messageId)
    if (!r) return undefined
    let message
    try {
        message = JSON.parse(r.message_json)
    } catch {
        return undefined
    }
    return {
        key: {
            remoteJid: r.remote_jid,
            id: messageId,
            fromMe: Boolean(r.from_me),
            ...(r.participant ? { participant: r.participant } : {}),
        },
        message,
        // No se guardó el timestamp original: sale la hora en que el mensaje llegó al bot.
        messageTimestamp: Math.floor(r.created_at / 1000),
    }
}

const listRangeStmt = db.prepare(`
    SELECT org_id, remote_jid, message_id, from_me, participant, message_json, created_at
    FROM message_store
    WHERE created_at >= ? AND created_at < ? AND (? IS NULL OR org_id = ?)
    ORDER BY created_at
    LIMIT ?
`)

/**
 * Solo lectura: los mensajes guardados cuyo `created_at` (cuando llegaron al bot, ms) cae en [fromMs, toMs).
 * Sirve para auditar qué recibió el bot en una ventana, p. ej. cuando el destino del webhook falló.
 */
export function listStoredMessages({ orgId = null, fromMs, toMs, limit = 5000 }) {
    return listRangeStmt.all(fromMs, toMs, orgId, orgId, limit).map((r) => {
        let message = null
        try {
            message = JSON.parse(r.message_json)
        } catch {}
        return {
            orgId: r.org_id,
            remoteJid: r.remote_jid,
            messageId: r.message_id,
            fromMe: Boolean(r.from_me),
            participant: r.participant,
            createdAt: r.created_at,
            message,
        }
    })
}

const candidatosStmt = db.prepare(`
    SELECT remote_jid, remote_jid_alt, from_me, participant, message_json
    FROM message_store WHERE org_id = ? AND message_id = ? ORDER BY created_at DESC
`)

/** Los mensajes guardados con ese id: el id lo elige el teléfono que manda y dos chats pueden repetirlo. */
export function getStoredCandidates(orgId, messageId) {
    return candidatosStmt.all(orgId, messageId).map((r) => ({
        // El alt de un eco propio puede ser nuestro número: no dice de quién es el chat.
        altJid: r.from_me ? null : r.remote_jid_alt,
        key: {
            remoteJid: r.remote_jid,
            id: messageId,
            fromMe: Boolean(r.from_me),
            // En uno propio la key de Baileys no lleva participante: el guardado es el nuestro, con device.
            ...(r.participant && !r.from_me ? { participant: r.participant } : {}),
        },
        messageJson: r.message_json,
    }))
}

const updateTextStmt = db.prepare(`
    UPDATE message_store SET message_json = ? WHERE org_id = ? AND remote_jid = ? AND message_id = ? AND from_me = 1
`)

/** Un mensaje propio que se editó: lo que se cite o se reenvíe después tiene que llevar el texto nuevo. */
export function updateStoredText(orgId, key, text) {
    try {
        updateTextStmt.run(JSON.stringify({ conversation: text }), orgId, key.remoteJid, key.id)
    } catch (e) {
        console.error('[store] updateStoredText error:', e.message)
    }
}
