// Nombres de chats para el MCP de solo lectura (lib/mcp.js).
//
// En Baileys 7 la mayoría de los chats privados llegan como `@lid` y la agenda (`contacts`) solo guarda
// números reales (@s.whatsapp.net), porque alimenta la audiencia de los estados. Así, el MCP mostraba los
// chats sin nombre ni número. Esta tabla guarda, por cualquier jid (@lid, número o grupo), el nombre que
// WhatsApp nos dio y, para un @lid, el número que le corresponde.
//
// Se llena desde los eventos del socket (history sync, contactos, chats, grupos, lid-mapping) y solo para las
// sesiones que se leen por el MCP o son privadas: una sesión de negocio con decenas de miles de contactos no
// tiene por qué cargarla.

import { db, now } from './db.js'
import { parseLista } from './private-orgs.js'

db.exec(`
CREATE TABLE IF NOT EXISTS chat_names (
    org_id     TEXT    NOT NULL,
    jid        TEXT    NOT NULL,            -- @lid, @s.whatsapp.net o @g.us
    name       TEXT,                        -- agenda del teléfono, o el título del grupo
    notify     TEXT,                        -- nombre que se puso el contacto (pushName)
    pn         TEXT,                        -- para un @lid: su número (@s.whatsapp.net)
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (org_id, jid)
);
`)

const upsertStmt = db.prepare(`
    INSERT INTO chat_names (org_id, jid, name, notify, pn, updated_at)
    VALUES (@orgId, @jid, @name, @notify, @pn, @ahora)
    ON CONFLICT(org_id, jid) DO UPDATE SET
        name       = COALESCE(excluded.name, chat_names.name),
        notify     = COALESCE(excluded.notify, chat_names.notify),
        pn         = COALESCE(excluded.pn, chat_names.pn),
        updated_at = excluded.updated_at
`)
const getStmt = db.prepare(`SELECT name, notify, pn FROM chat_names WHERE org_id = ? AND jid = ?`)

/** Las sesiones para las que vale la pena guardar nombres: las del MCP y las privadas. */
export function guardaNombres(orgId) {
    if (!orgId) return false
    return parseLista(process.env.MCP_ORG_IDS).has(orgId) || parseLista(process.env.PRIVATE_ORG_IDS).has(orgId)
}

/** `5959xxx:12@s.whatsapp.net` → `5959xxx@s.whatsapp.net`. null si no es un jid. */
export function jidSinDispositivo(jid) {
    if (typeof jid !== 'string' || !jid.includes('@')) return null
    const [usuario, servidor] = jid.split('@')
    const base = usuario.split(':')[0]
    if (!base || !servidor) return null
    return `${base}@${servidor}`
}

const esLid = (j) => typeof j === 'string' && j.endsWith('@lid')
const esPn = (j) => typeof j === 'string' && j.endsWith('@s.whatsapp.net')
const texto = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null)

function filasDeContacto(c) {
    if (!c || typeof c !== 'object') return []
    const name = texto(c.name) ?? texto(c.verifiedName)
    const notify = texto(c.notify)
    const ids = [c.id, c.lid, c.phoneNumber].map(jidSinDispositivo).filter(Boolean)
    const lid = ids.find(esLid) ?? null
    const pn = ids.find(esPn) ?? null
    return [...new Set(ids)]
        .filter((jid) => !jid.endsWith('@broadcast') && !jid.endsWith('@newsletter'))
        .map((jid) => ({ jid, name, notify, pn: jid === lid ? pn : null }))
}

const guardarTx = db.transaction((orgId, filas) => {
    let n = 0
    for (const f of filas) {
        if (!f.name && !f.notify && !f.pn) continue
        upsertStmt.run({ orgId, jid: f.jid, name: f.name ?? null, notify: f.notify ?? null, pn: f.pn ?? null, ahora: now() })
        n++
    }
    return n
})

function guardar(orgId, filas) {
    if (!guardaNombres(orgId) || filas.length === 0) return 0
    try {
        return guardarTx(orgId, filas)
    } catch (e) {
        console.error(`[nombres ${orgId}] guardar:`, e.message)
        return 0
    }
}

/** Contactos de Baileys (contacts.upsert/update/set y los del history sync). Nunca tira. */
export function guardarContactos(orgId, contactos) {
    if (!Array.isArray(contactos)) return 0
    return guardar(orgId, contactos.flatMap(filasDeContacto))
}

/** Chats de Baileys (history sync, chats.upsert/update): el `name` de un grupo es su título. */
export function guardarChats(orgId, chats) {
    if (!Array.isArray(chats)) return 0
    const filas = []
    for (const c of chats) {
        const jid = jidSinDispositivo(c?.id)
        const name = texto(c?.name) ?? texto(c?.displayName)
        if (jid && name) filas.push({ jid, name })
        const lid = jidSinDispositivo(c?.lidJid)
        const pn = jidSinDispositivo(c?.pnJid)
        if (esLid(jid) && esPn(pn)) filas.push({ jid, pn })
        else if (esPn(jid) && esLid(lid)) filas.push({ jid: lid, pn: jid })
    }
    return guardar(orgId, filas)
}

/** Grupos (groups.upsert/update, groupFetchAllParticipating): guarda el título. */
export function guardarGrupos(orgId, grupos) {
    if (!Array.isArray(grupos)) return 0
    const filas = grupos
        .filter((g) => typeof g?.id === 'string' && g.id.endsWith('@g.us') && texto(g.subject))
        .map((g) => ({ jid: g.id, name: texto(g.subject) }))
    return guardar(orgId, filas)
}

/** Pares `{ lid, pn }` (lidPnMappings del history sync, lid-mapping.update). */
export function guardarLids(orgId, pares) {
    const lista = Array.isArray(pares) ? pares : pares ? [pares] : []
    const filas = []
    for (const p of lista) {
        const lid = jidSinDispositivo(p?.lid)
        const pn = jidSinDispositivo(p?.pn)
        if (esLid(lid) && esPn(pn)) filas.push({ jid: lid, pn })
    }
    return guardar(orgId, filas)
}

/**
 * El par @lid ↔ número que trae la key de un mensaje: de quien escribió en un grupo (`participant` y `participantAlt`)
 * o del chat privado (`remoteJid` y `remoteJidAlt`), en cualquier orden. Baileys no emite `lid-mapping.update` por
 * cada uno: sin esto, un @lid queda sin número hasta que alguien lo resuelva.
 *
 * De un mensaje propio no se toma el par del chat: ahí el alternativo puede ser el del dueño y no el del cliente (ver
 * `altIsSelf` en lib/lid.js), y uno mal guardado mezcla el chat "Tú" con el del cliente.
 */
export function guardarLidDeLaKey(orgId, key) {
    const pares = [
        [key?.participant, key?.participantAlt],
        key?.fromMe ? [] : [key?.remoteJid, key?.remoteJidAlt],
    ]
    for (const par of pares) {
        const ids = par.map(jidSinDispositivo)
        const lid = ids.find(esLid)
        const pn = ids.find(esPn)
        if (lid && pn) return guardarLids(orgId, { lid, pn })
    }
    return 0
}

const lidsDeStmt = db.prepare(`SELECT jid FROM chat_names WHERE org_id = ? AND pn = ? AND jid LIKE '%@lid'`)
/** Los @lid conocidos de un número: el mismo chat privado puede estar guardado con uno, con el otro o con los dos. */
export function lidsDelNumero(orgId, pn) {
    return lidsDeStmt.all(orgId, pn).map((f) => f.jid)
}

/** `{ name, notify, pn }` guardado para ese jid, o null. */
export function nombreGuardado(orgId, jid) {
    try {
        return getStmt.get(orgId, jid) ?? null
    } catch (e) {
        console.error(`[nombres ${orgId}] leer:`, e.message)
        return null
    }
}
