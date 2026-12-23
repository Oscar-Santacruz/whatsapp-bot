// ¿Qué tan bien decide Jev si un mensaje de cliente espera respuesta? Repasa lo guardado (7 días) como si llegara
// ahora y muestra, para cada momento en que el bot habría avisado, la probabilidad que da cada versión de Jev.
//
//   docker exec <contenedor del bot> node scripts/medir-jev.mjs > medicion.txt
//
// Usa la lista de clientes, AVISO_ORG_ID y TYPESAFE_API_KEY del bot. Imprime ids de mensajes, horas y probabilidades, sin
// textos ni nombres (un privado se muestra por su número). No manda ninguna señal ni nada por WhatsApp.
//
// NUNCA importar lib/ sobre la base real desde otro proceso: lib/queue.js, al cargar, vuelve a encolar lo que el bot
// está mandando en ese momento y saldría dos veces. Por eso acá se copia lo necesario a una base temporal, con la
// real abierta en solo lectura, y recién ahí se carga lib/.

import Database from 'better-sqlite3'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const MODELOS = process.argv.slice(2).length ? process.argv.slice(2) : ['jev-1.13.0', 'jev-1.14.0', 'jev-1.16.0']
const PASO_MS = 60_000

const real = new Database(path.join(process.env.DATA_DIR || path.join(process.cwd(), 'data'), 'bot.db'), { readonly: true, fileMustExist: true })
const temporal = fs.mkdtempSync(path.join(os.tmpdir(), 'medir-jev-'))
process.env.DATA_DIR = temporal
// La copia tiene los textos de los chats: se borra termine como termine.
process.on('exit', () => fs.rmSync(temporal, { recursive: true, force: true }))
for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(s, () => process.exit(1))
// Para medir no hace falta la rutina: si todavía no está, van valores de relleno que no se usan.
process.env.AVISO_RUTINA_ID ||= 'trig_medicion'
process.env.AVISO_RUTINA_TOKEN ||= 'sin-uso'

const { db } = await import('../lib/db.js')
const { configAviso, chatsPendientes, charlaParaJev, jidsDelChat, marcarDecididos, __reiniciarAvisosParaTests } = await import('../lib/aviso-clientes.js')
const { guardarLids } = await import('../lib/nombres.js')
const { MODELO, UMBRAL, esLegible, probabilidadDeEsperar } = await import('../lib/aviso-jev.js')

/** Copia las filas que da `sql` en la base real a la misma tabla de la temporal. */
function copiar(tabla, sql, ...params) {
    const filas = real.prepare(sql).all(...params)
    if (filas.length === 0) return filas
    const cols = Object.keys(filas[0])
    const ins = db.prepare(`INSERT OR IGNORE INTO ${tabla} (${cols.join(', ')}) VALUES (${cols.map((c) => `@${c}`).join(', ')})`)
    db.transaction(() => filas.forEach((f) => ins.run(f)))()
    return filas
}
copiar('avisos_lista', `SELECT * FROM avisos_lista`)
copiar('avisos_miembros', `SELECT * FROM avisos_miembros`)
const cfg = configAviso()
if (cfg.falta !== undefined || !cfg.jevKey) {
    console.error(`No se puede medir: falta ${cfg.falta ?? (cfg.orgId ? 'TYPESAFE_API_KEY' : 'AVISO_ORG_ID')}`)
    process.exit(1)
}

copiar('chat_names', `SELECT org_id, jid, name, notify, pn, updated_at FROM chat_names WHERE org_id = ?`, cfg.orgId)
copiar('mcp_transcripciones', `SELECT * FROM mcp_transcripciones WHERE org_id = ?`, cfg.orgId)
guardarLids(
    cfg.orgId,
    real.prepare(`SELECT DISTINCT remote_jid AS lid, remote_jid_alt AS pn FROM message_store WHERE org_id = ? AND remote_jid LIKE '%@lid' AND remote_jid_alt IS NOT NULL AND from_me = 0`).all(cfg.orgId)
)
const jids = cfg.chats.flatMap((c) => JSON.parse(jidsDelChat(cfg, c)))
const mensajes = real
    .prepare(
        `SELECT org_id, remote_jid, message_id, from_me, message_json, participant,
                COALESCE(sent_at, created_at) AS created_at, COALESCE(sent_at, created_at) AS sent_at
         FROM message_store WHERE org_id = ? AND remote_jid IN (SELECT value FROM json_each(?)) ORDER BY 7`
    )
    .all(cfg.orgId, JSON.stringify(jids))
if (mensajes.length === 0) {
    console.error('No hay mensajes guardados en esos chats')
    process.exit(1)
}
const ids = new Set(mensajes.map((m) => m.message_id))
const delBot = real.prepare(`SELECT sent_message_id AS id FROM outgoing_queue WHERE sent_message_id IS NOT NULL`).all().filter((f) => ids.has(f.id))
const insCola = db.prepare(`INSERT INTO outgoing_queue (org_id, phone, kind, status, created_at, sent_message_id) VALUES ('x', 'x', 'text', 'sent', 0, ?)`)
db.transaction(() => delBot.forEach((f) => insCola.run(f.id)))()
db.exec(`CREATE INDEX idx_medicion ON outgoing_queue(sent_message_id)`)
real.close()

const insMensaje = db.prepare(
    `INSERT OR REPLACE INTO message_store (org_id, remote_jid, message_id, from_me, message_json, participant, created_at, sent_at)
     VALUES (@org_id, @remote_jid, @message_id, @from_me, @message_json, @participant, @created_at, @sent_at)`
)
const hora = (ms) => new Date(ms).toLocaleString('sv-SE', { timeZone: process.env.MCP_TIMEZONE || 'America/Asuncion' }).slice(0, 16)

/** Repasa los días minuto a minuto. `decidir` contesta si se avisa. Devuelve cuántas señales salieron por día. */
async function repasar(decidir) {
    db.exec('DELETE FROM message_store')
    __reiniciarAvisosParaTests()
    const porDia = {}
    let i = 0
    const inicio = mensajes[0].created_at - PASO_MS
    const fin = mensajes.at(-1).created_at + 24 * 60 * PASO_MS
    for (let t = inicio; t <= fin; t += PASO_MS) {
        await new Promise(setImmediate) // para que Ctrl+C corte y borre la copia
        while (i < mensajes.length && mensajes[i].created_at <= t) insMensaje.run(mensajes[i++])
        const h = Number(hora(t).slice(11, 13))
        const enHora = h >= cfg.horario.desde && h < cfg.horario.hasta
        if (t !== inicio && !enHora) continue
        const pendientes = chatsPendientes(cfg, t)
        const avisar = []
        for (const p of pendientes) (await decidir(p, t)) ? avisar.push(p) : marcarDecididos(cfg, [p], t, { avisado: false })
        if (avisar.length === 0) continue
        marcarDecididos(cfg, avisar, t, { avisado: true })
        const dia = hora(t).slice(0, 10)
        porDia[dia] = (porDia[dia] ?? 0) + 1
    }
    return porDia
}

console.log(`# ${mensajes.length} mensajes en ${cfg.chats.length} chats, ${delBot.length} mandados por el propio bot. Umbral ${UMBRAL}, versión en uso ${MODELO}`)
const sinJev = await repasar(async () => true)
let fallas = 0
const conJev = await repasar(async (p, t) => {
    const ilegible = !p.mensajes.every(esLegible)
    const prob = {}
    if (!ilegible) {
        const charla = charlaParaJev(cfg, p)
        for (const modelo of MODELOS) {
            try {
                prob[modelo] = await probabilidadDeEsperar(charla, { apiKey: cfg.jevKey, modelo })
            } catch (e) {
                prob[modelo] = null
                fallas++
                console.error(`${modelo}: ${e?.message}`)
            }
        }
    }
    console.log(JSON.stringify({ hora: hora(t), chat: p.chat, mensajes: p.mensajes.map((m) => m.id), ilegible, prob }))
    return ilegible || (prob[MODELO] ?? 1) >= UMBRAL
})
console.log(`# señales por día sin Jev: ${JSON.stringify(sinJev)}`)
console.log(`# señales por día con Jev: ${JSON.stringify(conJev)}`)
console.log(`# fallas de Jev: ${fallas}`)
process.exit(0)
