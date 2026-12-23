// Quién es cliente para la señal a Claude (lib/aviso-clientes.js). Lo designa el dueño y se cambia en el momento, sin
// deploy, con la herramienta `clientes_aviso` del MCP. Lo que no está en la lista no se mira, no va a Jev y no avisa.
//
// Roles:
//   cliente — un grupo (jid …@g.us) o un número: ese chat se mira.
//   equipo  — un número: lo que manda en un grupo cuenta como respuesta (la propia sesión siempre cuenta).
//   ignorar — un número que en los grupos ni pregunta ni responde: avisos automáticos que no salen por este bot, o alguien
//             que está en un grupo de clientes sin ser cliente.
//
// De quien está en un grupo de clientes también se mira el privado (`avisos_miembros`, que mantiene lib/aviso-clientes.js),
// salvo que su número tenga otro rol. Si sale del grupo se lo deja de mirar.

import { db, now } from './db.js'

/** Cómo viene andando, para que `clientes_aviso` lo muestre: un aviso apagado o que falla no puede parecer sano. */
export const estado = { activo: false, motivo: 'todavía no arrancó', conJev: false, sesionConectada: null, ultimaSenal: null, ultimaFalla: null, ultimaFallaJev: null, gruposLeidos: null, miembrosSinNumero: 0 }

export const ROLES = ['cliente', 'equipo', 'ignorar']
const MAX_POR_VEZ = 100

db.exec(`
CREATE TABLE IF NOT EXISTS avisos_lista (
    org_id      TEXT    NOT NULL,
    chat        TEXT    NOT NULL,           -- …@g.us, o <número>@s.whatsapp.net
    rol         TEXT    NOT NULL,
    agregado_en INTEGER NOT NULL,
    leido_en    INTEGER,                    -- de un grupo: la última vez que se leyó quién está
    PRIMARY KEY (org_id, chat)
);
CREATE TABLE IF NOT EXISTS avisos_miembros (
    org_id      TEXT    NOT NULL,
    grupo       TEXT    NOT NULL,           -- un grupo de avisos_lista
    chat        TEXT    NOT NULL,           -- <número>@s.whatsapp.net de quien está en él
    PRIMARY KEY (org_id, grupo, chat)
);
-- Hasta qué mensaje se decidió en cada chat (se avisó, o Jev dijo que no hacía falta): un reinicio no repite.
CREATE TABLE IF NOT EXISTS avisos_clientes (
    org_id      TEXT    NOT NULL,
    chat        TEXT    NOT NULL,
    hasta       INTEGER NOT NULL,           -- hora de envío (ms) del último mensaje ya decidido
    decidido_en INTEGER,                    -- null = solo la marca de cuando se empezó a mirar
    avisado_en  INTEGER,                    -- última señal que salió por este chat
    vistos      TEXT NOT NULL DEFAULT '[]', -- ids de los últimos mensajes ya decididos: WhatsApp a veces reentrega uno
    PRIMARY KEY (org_id, chat)
);
`)

const verStmt = db.prepare(`SELECT chat, rol FROM avisos_lista WHERE org_id = ? ORDER BY agregado_en, chat`)
// Lo que se mira: los clientes designados y el privado de quien está en uno de sus grupos, si no tiene un rol propio.
const vigiladosStmt = db.prepare(`
    SELECT chat FROM avisos_lista WHERE org_id = @orgId AND rol = 'cliente'
    UNION
    SELECT m.chat FROM avisos_miembros m
    JOIN avisos_lista g ON g.org_id = m.org_id AND g.chat = m.grupo AND g.rol = 'cliente'
    WHERE m.org_id = @orgId AND m.chat NOT IN (SELECT chat FROM avisos_lista WHERE org_id = @orgId)
    ORDER BY chat
`)
const miembrosStmt = db.prepare(`SELECT chat, grupo FROM avisos_miembros WHERE org_id = ? ORDER BY grupo, chat`)
const agregarMiembroStmt = db.prepare(`INSERT OR IGNORE INTO avisos_miembros (org_id, grupo, chat) VALUES (?, ?, ?)`)
const borrarMiembrosStmt = db.prepare(`DELETE FROM avisos_miembros WHERE org_id = ? AND grupo = ?`)
const deGrupoStmt = db.prepare(`SELECT chat FROM avisos_miembros WHERE org_id = ? AND grupo = ?`)
const grupoStmt = db.prepare(`SELECT COALESCE(leido_en, agregado_en) AS desde FROM avisos_lista WHERE org_id = ? AND chat = ? AND rol = 'cliente'`)
const leidoStmt = db.prepare(`UPDATE avisos_lista SET leido_en = ? WHERE org_id = ? AND chat = ?`)
const agregarStmt = db.prepare(`
    INSERT INTO avisos_lista (org_id, chat, rol, agregado_en) VALUES (?, ?, ?, ?)
    ON CONFLICT(org_id, chat) DO UPDATE SET rol = excluded.rol, agregado_en = excluded.agregado_en
    WHERE rol <> excluded.rol
`)
const quitarStmt = db.prepare(`DELETE FROM avisos_lista WHERE org_id = ? AND chat = ?`)
// Se mira desde que se agrega, no desde la primera pasada: con el tope cumplido o la sesión caída, esa puede tardar y
// lo que el cliente escriba en el medio pasaría por viejo.
const mirarDesdeStmt = db.prepare(`INSERT OR REPLACE INTO avisos_clientes (org_id, chat, hasta, decidido_en) VALUES (@orgId, @chat, @ahora, @ahora)`)
const olvidarMarcaStmt = db.prepare(`DELETE FROM avisos_clientes WHERE org_id = ? AND chat = ?`)

/** `595981…`, `+595 981 …` o un jid → el jid con el que se guarda. null si no se entiende (también un @lid o un `0981…`). */
export function normalizarChat(valor) {
    const v = String(valor ?? '').trim()
    if (/^[\d-]+@g\.us$/.test(v)) return v
    const m = /^\+?([1-9][\d\s-]{7,20})(@s\.whatsapp\.net)?$/.exec(v)
    const digitos = m?.[1].replace(/\D/g, '')
    // Más de 13 dígitos es un @lid pegado sin su @lid; `5950981…`, un número local con el código adelante.
    return digitos && digitos.length >= 8 && digitos.length <= 13 && !digitos.startsWith('5950') ? `${digitos}@s.whatsapp.net` : null
}

/** `[{ chat, rol }]`, solo lo designado. */
export const verLista = (orgId) => verStmt.all(orgId)

/** Los jids de todos los chats que se miran. */
export const chatsVigilados = (orgId) => vigiladosStmt.all({ orgId }).map((f) => f.chat)

/** `[{ chat, grupo }]` de quienes se miran solo por estar en un grupo. */
export function miembrosVigilados(orgId) {
    const vigilados = new Set(chatsVigilados(orgId))
    const designados = new Set(verLista(orgId).map((l) => l.chat))
    return miembrosStmt.all(orgId).filter((m) => vigilados.has(m.chat) && !designados.has(m.chat))
}

/**
 * Hace el cambio y deja una marca en cada chat que empieza a mirarse, desde la hora que diga `desdeDe(chat)`, y ninguna
 * en los que se dejan de mirar. Todo junto: quien pasa de un grupo a otro en el mismo cambio conserva la suya.
 */
function conMarcas(orgId, desdeDe, cambio) {
    const antes = new Set(chatsVigilados(orgId))
    const resultado = cambio()
    const despues = new Set(chatsVigilados(orgId))
    for (const chat of despues) if (!antes.has(chat)) mirarDesdeStmt.run({ orgId, chat, ahora: desdeDe(chat) })
    for (const chat of antes) if (!despues.has(chat)) olvidarMarcaStmt.run(orgId, chat)
    return resultado
}

/**
 * Quiénes están hoy en los grupos de la lista: `[{ grupo, chats, puedeSeguir }]`. `puedeSeguir(chat)` dice si alguien que
 * no figura en la lectura puede ser uno de los que vinieron sin número: a ese no se lo saca.
 *
 * Quien aparece se mira desde la lectura anterior de su grupo (o desde que se agregó el grupo): pudo haber escrito apenas
 * entró. La hora queda en la base, así un reinicio en el medio no pierde nada.
 */
export const guardarMiembros = db.transaction((orgId, lecturas, ahora = now()) => {
    const desde = new Map()
    conMarcas(orgId, (chat) => desde.get(chat) ?? ahora, () => {
        for (const { grupo, chats, puedeSeguir = () => false } of lecturas) {
            // Lo pudieron sacar de la lista mientras se leía.
            const g = grupoStmt.get(orgId, grupo)
            if (!g) continue
            const siguen = deGrupoStmt.all(orgId, grupo).map((f) => f.chat).filter(puedeSeguir)
            borrarMiembrosStmt.run(orgId, grupo)
            for (const chat of new Set([...chats, ...siguen])) {
                agregarMiembroStmt.run(orgId, grupo, chat)
                desde.set(chat, Math.min(desde.get(chat) ?? ahora, g.desde))
            }
            leidoStmt.run(ahora, orgId, grupo)
        }
    })
})

/** Todos o ninguno: con uno que no se entiende no cambia nada y tira un Error con cuál. */
function normalizarTodos(valores) {
    if (!Array.isArray(valores) || valores.length === 0) throw new Error('Falta la lista de chats.')
    if (valores.length > MAX_POR_VEZ) throw new Error(`Como mucho ${MAX_POR_VEZ} por vez.`)
    const mal = valores.filter((v) => !normalizarChat(v))
    if (mal.length) throw new Error(`No se entiende: ${mal.join(', ')}. Va el número con código de país (595981…) o el jid del grupo (…@g.us).`)
    return [...new Set(valores.map(normalizarChat))]
}

export const agregarALista = db.transaction((orgId, valores, rol = 'cliente', ahora = now()) => {
    if (!ROLES.includes(rol)) throw new Error(`El rol tiene que ser ${ROLES.join(', ')}.`)
    const chats = normalizarTodos(valores)
    if (rol !== 'cliente' && chats.some((c) => c.endsWith('@g.us'))) throw new Error(`Un grupo solo puede ser cliente, no ${rol}.`)
    return conMarcas(orgId, () => ahora, () => chats.reduce((n, chat) => n + agregarStmt.run(orgId, chat, rol, ahora).changes, 0))
})

export const quitarDeLista = db.transaction((orgId, valores, ahora = now()) => {
    const chats = normalizarTodos(valores)
    const antes = new Set(chatsVigilados(orgId))
    const cambios = conMarcas(orgId, () => ahora, () =>
        chats.reduce((n, chat) => {
            borrarMiembrosStmt.run(orgId, chat)
            return n + quitarStmt.run(orgId, chat).changes
        }, 0)
    )
    // Sacarlo no alcanza si está en un grupo de clientes: decirlo en vez de contestar que ya no se mira.
    const vigilados = new Set(chatsVigilados(orgId))
    const siguen = chats.filter((c) => antes.has(c) && vigilados.has(c))
    if (siguen.length) throw new Error(`Sigue por estar en un grupo de clientes: ${siguen.join(', ')}. Para dejarlo afuera, agregalo con rol ignorar.`)
    return cambios
})
