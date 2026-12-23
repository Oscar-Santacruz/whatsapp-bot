// Quién es cliente para la señal a Claude (lib/aviso-clientes.js). Lo designa el dueño y se cambia en el momento, sin
// deploy, con la herramienta `clientes_aviso` del MCP. Lo que no está en la lista no se mira, no va a Jev y no avisa.
//
// Roles:
//   cliente — un grupo (jid …@g.us) o un número: ese chat se mira.
//   equipo  — un número: lo que manda en un grupo cuenta como respuesta (la propia sesión siempre cuenta).
//   ignorar — un número que en los grupos ni pregunta ni responde (avisos automáticos que no salen por este bot).

import { db, now } from './db.js'

export const ROLES = ['cliente', 'equipo', 'ignorar']
const MAX_POR_VEZ = 100

db.exec(`
CREATE TABLE IF NOT EXISTS avisos_lista (
    org_id      TEXT    NOT NULL,
    chat        TEXT    NOT NULL,           -- …@g.us, o <número>@s.whatsapp.net
    rol         TEXT    NOT NULL,
    agregado_en INTEGER NOT NULL,
    PRIMARY KEY (org_id, chat)
);
-- Hasta qué mensaje se decidió en cada chat (se avisó, o Jev dijo que no hacía falta): un reinicio no repite.
CREATE TABLE IF NOT EXISTS avisos_clientes (
    org_id      TEXT    NOT NULL,
    chat        TEXT    NOT NULL,
    hasta       INTEGER NOT NULL,           -- hora de envío (ms) del último mensaje ya decidido
    decidido_en INTEGER,                    -- null = solo la marca de cuando se empezó a mirar
    avisado_en  INTEGER,                    -- última señal que salió por este chat
    PRIMARY KEY (org_id, chat)
);
`)

const verStmt = db.prepare(`SELECT chat, rol FROM avisos_lista WHERE org_id = ? ORDER BY agregado_en, chat`)
const agregarStmt = db.prepare(`
    INSERT INTO avisos_lista (org_id, chat, rol, agregado_en) VALUES (?, ?, ?, ?)
    ON CONFLICT(org_id, chat) DO UPDATE SET rol = excluded.rol, agregado_en = excluded.agregado_en
    WHERE rol <> excluded.rol
`)
const quitarStmt = db.prepare(`DELETE FROM avisos_lista WHERE org_id = ? AND chat = ?`)
const olvidarMarcaStmt = db.prepare(`DELETE FROM avisos_clientes WHERE org_id = ? AND chat = ?`)

/** `595981…`, `+595 981 …` o un jid → el jid con el que se guarda. null si no se entiende (también un @lid o un `0981…`). */
export function normalizarChat(valor) {
    const v = String(valor ?? '').trim()
    if (/^[\d-]+@g\.us$/.test(v)) return v
    const m = /^\+?([1-9][\d\s-]{7,20})(@s\.whatsapp\.net)?$/.exec(v)
    const digitos = m?.[1].replace(/\D/g, '')
    return digitos && digitos.length >= 8 && digitos.length <= 15 ? `${digitos}@s.whatsapp.net` : null
}

/** `[{ chat, rol }]` */
export const verLista = (orgId) => verStmt.all(orgId)

/** Todos o ninguno: con uno que no se entiende no cambia nada y tira un Error con cuál. */
function normalizarTodos(valores) {
    if (!Array.isArray(valores) || valores.length === 0) throw new Error('Falta la lista de chats.')
    if (valores.length > MAX_POR_VEZ) throw new Error(`Como mucho ${MAX_POR_VEZ} por vez.`)
    const mal = valores.filter((v) => !normalizarChat(v))
    if (mal.length) throw new Error(`No se entiende: ${mal.join(', ')}. Va el número con código de país (595981…) o el jid del grupo (…@g.us).`)
    return [...new Set(valores.map(normalizarChat))]
}

export const agregarALista = db.transaction((orgId, valores, rol = 'cliente') => {
    if (!ROLES.includes(rol)) throw new Error(`El rol tiene que ser ${ROLES.join(', ')}.`)
    const chats = normalizarTodos(valores)
    if (rol !== 'cliente' && chats.some((c) => c.endsWith('@g.us'))) throw new Error(`Un grupo solo puede ser cliente, no ${rol}.`)
    let cambios = 0
    for (const chat of chats) {
        const n = agregarStmt.run(orgId, chat, rol, now()).changes
        // Nuevo en la lista: se mira desde ahora, no desde donde había quedado si alguna vez estuvo.
        if (n) olvidarMarcaStmt.run(orgId, chat)
        cambios += n
    }
    return cambios
})

export const quitarDeLista = db.transaction((orgId, valores) => {
    let cambios = 0
    for (const chat of normalizarTodos(valores)) {
        cambios += quitarStmt.run(orgId, chat).changes
        olvidarMarcaStmt.run(orgId, chat)
    }
    return cambios
})
