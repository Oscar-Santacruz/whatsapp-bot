// Señal a Claude cuando un cliente queda sin respuesta (pedido del dueño del número personal, 23/12/2026).
//
// Reemplaza un repaso por hora de los grupos de clientes. Cada 30 s mira en `message_store` los
// chats (grupos y privados) que el dueño puso en su lista de clientes; si un cliente escribió algo que espera respuesta y pasaron AVISO_ESPERA_S sin que conteste nadie
// del equipo, dispara una rutina de Claude por su API. Claude lee el chat por el MCP y le deja al dueño una
// respuesta sugerida. Acá no se le escribe a nadie por WhatsApp.
//
// Es la única excepción a PRIVATE_ORG_IDS y es angosta. En la señal salen el nombre de la sesión, el jid del chat
// (en un privado es el número del cliente: Claude lo necesita para abrirlo), cuántos mensajes hay y desde qué hora.
// Nunca el texto, el nombre ni quién escribió en un grupo. Si está TYPESAFE_API_KEY, antes de avisar Jev lee los
// últimos mensajes de ESE chat (texto, sin nombre ni número de nadie) y descarta lo que no espera respuesta: ver
// lib/aviso-jev.js. Los dos destinos están fijos en el código: una env mal puesta no puede mandar nada a otro lado.
//
// La lista (lib/aviso-lista.js) la arma el dueño y es lo único que se mira: un chat que no está en ella (familia, amigos, un número nuevo)
// no se lee, no va a Jev y no avisa. No hay "adivinar si es cliente".
//
// Los avisos automáticos (cierres de caja, resúmenes, alertas) salen de los mismos números con los que escriben los
// clientes. Los que mandó este bot por otra sesión se reconocen por el id en su cola y no cuentan como cliente.
//
// Apagado si falta alguna de las tres obligatorias o si cualquiera no se entiende (el log dice cuál):
//   AVISO_ORG_ID        — sesión que se mira. Tiene que estar en MCP_ORG_IDS (si no, Claude no podría leerla).
//   AVISO_RUTINA_ID     — `trig_…`, la rutina que se dispara.
//   AVISO_RUTINA_TOKEN  — token de esa rutina; solo sirve para dispararla. No se loguea.
// Opcionales:
//   AVISO_ESPERA_S      — segundos sin respuesta antes de avisar (180).
//   AVISO_HORARIO       — horas locales en que se avisa, `8-21`. Lo de la noche sale junto a la mañana.
//   AVISO_MAX_POR_HORA  — tope de señales por hora, de 1 a 30 (10). Cada una abre una sesión de Claude, que gasta del plan.
//   TYPESAFE_API_KEY    — clave de Jev. Sin ella no hay filtro: avisa por todo lo que no sea un "ok" o un "gracias".

import { db, now } from './db.js'
import { parseLista } from './private-orgs.js'
import { guardarLids, nombreGuardado, jidSinDispositivo, lidsDelNumero } from './nombres.js'
import { resolvePn } from './lid.js'
import { resumirMensaje } from './mcp.js'
import { desenvolver, transcripcionGuardada } from './mcp-adjuntos.js'
import { pendienteDe, sinResponder, tocaAvisar } from './aviso-regla.js'
import { ES_AUTOMATICO, chatsVigilados, estado, guardarMiembros, verLista } from './aviso-lista.js'
import { UMBRAL, conTope, esLegible, probabilidadDeEsperar } from './aviso-jev.js'

const CADA_MS = 30_000
const TIMEOUT_MS = 15_000
const HORA_MS = 3600_000
/** Recién conectada, la sesión todavía recibe lo que se contestó desde el teléfono mientras estaba caída. */
const ASENTAR_MS = 60_000
/** Espera tras un disparo fallido: 1, 2, 4, 8 y como mucho 10 minutos. */
const REINTENTO_MAX_MS = 10 * 60_000
/** Cuántos mensajes anteriores lee Jev para entender de qué se habla. */
const PREVIOS_PARA_JEV = 20
/** Cuántos ids ya decididos se recuerdan por chat. */
const VISTOS = 200

const marcaStmt = db.prepare(`SELECT hasta, decidido_en, avisado_en, vistos FROM avisos_clientes WHERE org_id = ? AND chat = ?`)
const marcarStmt = db.prepare(`
    INSERT INTO avisos_clientes (org_id, chat, hasta, decidido_en, avisado_en, vistos) VALUES (@orgId, @chat, @hasta, @decididoEn, @avisadoEn, @vistos)
    ON CONFLICT(org_id, chat) DO UPDATE SET
        hasta = excluded.hasta, decidido_en = excluded.decidido_en, vistos = excluded.vistos,
        avisado_en = COALESCE(excluded.avisado_en, avisos_clientes.avisado_en)
`)
const COLUMNAS = `
    m.message_id, m.from_me, m.participant, m.message_json, m.created_at AS llegada, COALESCE(m.sent_at, m.created_at) AS cuando,
    EXISTS (SELECT 1 FROM outgoing_queue q WHERE q.sent_message_id = m.message_id) AS del_bot,
    ${ES_AUTOMATICO} AS automatico
`
const mensajesStmt = db.prepare(`
    SELECT ${COLUMNAS} FROM message_store m
    WHERE m.org_id = @orgId AND m.remote_jid IN (SELECT value FROM json_each(@jids))
      -- Lo segundo es un mensaje viejo que entró tarde (WhatsApp lo reenvía con su hora original).
      AND (COALESCE(m.sent_at, m.created_at) > @hasta OR m.created_at > @decididoEn)
      -- Uno ya decidido que WhatsApp reentrega vuelve a guardarse con llegada nueva: no es nuevo.
      AND m.message_id NOT IN (SELECT value FROM json_each(@vistos))
    ORDER BY cuando, m.rowid
`)
const previosStmt = db.prepare(`
    SELECT ${COLUMNAS} FROM message_store m
    WHERE m.org_id = @orgId AND m.remote_jid IN (SELECT value FROM json_each(@jids)) AND COALESCE(m.sent_at, m.created_at) < @antesDe
    ORDER BY cuando DESC, m.rowid DESC LIMIT @limite
`)
/** Anota hasta dónde se decidió en cada chat, todos o ninguno. */
export const marcarDecididos = db.transaction((cfg, pendientes, ahora, { avisado }) => {
    for (const p of pendientes) {
        marcarStmt.run({ orgId: cfg.orgId, chat: p.chat, hasta: p.hasta, decididoEn: ahora, avisadoEn: avisado ? ahora : null, vistos: p.vistos })
    }
})

function numeroEnv(nombre, def, min, max) {
    const crudo = process.env[nombre]?.trim()
    if (!crudo) return def
    const n = Number(crudo)
    return Number.isFinite(n) && n >= min && n <= max ? n : null
}

/** `8-21` → avisa desde las 8:00 hasta las 20:59. null si no se entiende. */
export function horarioEnv() {
    const m = /^(\d{1,2})\s*-\s*(\d{1,2})$/.exec(process.env.AVISO_HORARIO?.trim() || '8-21')
    if (!m) return null
    const [desde, hasta] = [Number(m[1]), Number(m[2])]
    return desde < hasta && hasta <= 24 ? { desde, hasta } : null
}

const soloDigitos = (v) => String(v).split('@')[0].split(':')[0].replace(/\D/g, '')

function zonaValida() {
    try {
        horaMinuto(0)
        return true
    } catch {
        return false
    }
}

/** La configuración, o `{ falta }` con el motivo por el que está apagado (nunca incluye el token). */
export function configAviso() {
    const orgId = process.env.AVISO_ORG_ID?.trim()
    const rutina = process.env.AVISO_RUTINA_ID?.trim()
    const token = process.env.AVISO_RUTINA_TOKEN?.trim()
    if (!orgId && !rutina && !token) return { falta: null }

    const esperaS = numeroEnv('AVISO_ESPERA_S', 180, 30, 3600)
    const maxPorHora = numeroEnv('AVISO_MAX_POR_HORA', 10, 1, 30)
    const horario = horarioEnv()
    const problemas = [
        [!orgId, 'AVISO_ORG_ID'],
        [orgId && !parseLista(process.env.MCP_ORG_IDS).has(orgId), 'AVISO_ORG_ID en MCP_ORG_IDS'],
        [!/^trig_[A-Za-z0-9]+$/.test(rutina ?? ''), 'AVISO_RUTINA_ID (trig_…)'],
        [!token, 'AVISO_RUTINA_TOKEN'],
        [!esperaS, 'AVISO_ESPERA_S entre 30 y 3600'],
        [!maxPorHora, 'AVISO_MAX_POR_HORA entre 1 y 30'],
        [!horario, 'AVISO_HORARIO como 8-21'],
        [!zonaValida(), 'MCP_TIMEZONE válida'],
    ]
    const problema = problemas.find(([mal]) => mal)
    if (problema) return { falta: problema[1] }
    const jevKey = process.env.TYPESAFE_API_KEY?.trim() || null
    const lista = verLista(orgId)
    const numeros = (rol) => new Set(lista.filter((l) => l.rol === rol).map((l) => soloDigitos(l.chat)))
    return {
        orgId,
        rutina,
        token,
        jevKey,
        chats: chatsVigilados(orgId),
        grupos: lista.filter((l) => l.rol === 'cliente' && l.chat.endsWith('@g.us')).map((l) => l.chat),
        equipo: numeros('equipo'),
        ignorar: numeros('ignorar'),
        esperaMs: esperaS * 1000,
        maxPorHora,
        horario,
    }
}

const zona = () => process.env.MCP_TIMEZONE || 'America/Asuncion'

function horaMinuto(ms) {
    return new Intl.DateTimeFormat('es-PY', { timeZone: zona(), hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(ms)
}

export function enHorario(ms, { desde, hasta }) {
    const h = Number(horaMinuto(ms).slice(0, 2))
    return h >= desde && h < hasta
}

/** De qué lado está quien escribió. Un @lid se compara por él mismo y por su número, si se conoce. */
function ladoDe(fila, cfg) {
    // La respuesta automática a un comprobante (lib/comprobantes.js) no cuenta: el pago todavía hay que mirarlo.
    if (fila.from_me) return fila.automatico ? 'ignorado' : 'equipo'
    // Lo mandó este bot por la sesión de un cliente: un cierre de caja, un resumen, una alerta.
    if (fila.del_bot) return 'ignorado'
    const jid = jidSinDispositivo(fila.participant)
    if (!jid) return 'cliente'
    const pn = jid.endsWith('@lid') ? nombreGuardado(cfg.orgId, jid)?.pn : null
    const ids = [jid, pn].filter(Boolean).map(soloDigitos)
    if (ids.some((i) => cfg.equipo.has(i))) return 'equipo'
    if (ids.some((i) => cfg.ignorar.has(i))) return 'ignorado'
    return 'cliente'
}

/** Fila del store → lo que mira la regla. null para lo que no es ni mensaje ni reacción del equipo. */
export function aMensaje(fila, cfg) {
    let message
    try {
        message = JSON.parse(fila.message_json)
    } catch {
        return null
    }
    const de = ladoDe(fila, cfg)
    const base = { id: fila.message_id, de, cuando: fila.cuando, llegada: fila.llegada }
    const m = desenvolver(message)
    // Un 👍 nuestro cuenta como respuesta; sacar la reacción (texto vacío) no.
    if (m?.reactionMessage || m?.encReactionMessage) {
        return de === 'equipo' && m.reactionMessage?.text !== '' ? { ...base, tipo: 'reacción', texto: null } : null
    }
    const r = resumirMensaje(message)
    if (!r) return null
    const transcripto = r.tipo === 'nota de voz' || r.tipo === 'audio' ? transcripcionGuardada(cfg.orgId, fila.message_id) : null
    return { ...base, tipo: r.tipo, texto: transcripto || r.texto }
}

/** Con qué jids puede estar guardado un chat: un privado, con el número o con su @lid. En JSON, para la consulta. */
export function jidsDelChat(cfg, chat) {
    return JSON.stringify(chat.endsWith('@g.us') ? [chat] : [chat, ...lidsDelNumero(cfg.orgId, chat)])
}

/** Los chats que ya toca avisar, el que espera hace más tiempo primero. */
export function chatsPendientes(cfg, ahora = now()) {
    const listos = []
    for (const chat of cfg.chats) {
        const marca = marcaStmt.get(cfg.orgId, chat)
        if (!marca) {
            // Primera vez que se mira este chat: lo que ya estaba no se avisa.
            marcarStmt.run({ orgId: cfg.orgId, chat, hasta: ahora, decididoEn: null, avisadoEn: null, vistos: '[]' })
            continue
        }
        // Recién avisado: Claude lee el chat entero, así que lo que siga entrando se junta en la próxima.
        if (marca.avisado_en && ahora - marca.avisado_en < cfg.esperaMs * 3) continue
        const mensajes = mensajesStmt
            .all({
                orgId: cfg.orgId,
                jids: jidsDelChat(cfg, chat),
                hasta: marca.hasta,
                decididoEn: marca.decidido_en ?? Number.MAX_SAFE_INTEGER,
                vistos: marca.vistos,
            })
            .map((f) => aMensaje(f, cfg))
            .filter(Boolean)
        if (mensajes.length === 0) continue
        const pendiente = pendienteDe(mensajes)
        // Un mensaje que entró tarde es más viejo que la marca: nunca se la corre para atrás.
        const hasta = Math.max(marca.hasta, mensajes.at(-1).cuando)
        const vistos = JSON.stringify([...JSON.parse(marca.vistos), ...mensajes.map((m) => m.id)].slice(-VISTOS))
        if (!pendiente && mensajes.length >= VISTOS / 2) {
            // Todo contestado: se corre la marca para no releer la semana entera en cada pasada.
            marcarStmt.run({ orgId: cfg.orgId, chat, hasta, decididoEn: ahora, avisadoEn: null, vistos })
            continue
        }
        if (!tocaAvisar(pendiente, ahora, cfg.esperaMs)) continue
        listos.push({ chat, cantidad: pendiente.cantidad, desde: pendiente.desde, hasta, vistos, mensajes: sinResponder(mensajes) })
    }
    return listos.sort((a, b) => a.desde - b.desde)
}

/** Lo que Jev necesita leer de un chat: lo que quedó sin responder y lo que se venía hablando. */
export function charlaParaJev(cfg, pendiente) {
    const previos = previosStmt
        .all({ orgId: cfg.orgId, jids: jidsDelChat(cfg, pendiente.chat), antesDe: pendiente.desde, limite: PREVIOS_PARA_JEV })
        .reverse()
        .map((f) => aMensaje(f, cfg))
        .filter(Boolean)
    return { previos, sinResponder: pendiente.mensajes }
}

/** Qué mensajes exactos de qué chat se decidieron: el id lo elige el teléfono, dos chats pueden repetirlo. */
const claveDe = (pendiente) => [pendiente.chat, ...pendiente.mensajes.map((m) => m.id)].join()

/** Lo que ya contestó Jev, por chat: si la señal falla, el reintento no vuelve a preguntar. */
let respondido = new Map()

/** ¿Hay que avisar por este chat? Solo un "no" firme de Jev, habiendo leído todo, lo descarta. */
async function esperaRespuesta(cfg, pendiente) {
    if (!cfg.jevKey || !pendiente.mensajes.every(esLegible)) return true
    const previa = respondido.get(pendiente.chat)
    if (previa?.clave === claveDe(pendiente)) return previa.espera
    let espera = true
    try {
        espera = (await probabilidadDeEsperar(charlaParaJev(cfg, pendiente), { apiKey: cfg.jevKey })) >= UMBRAL
    } catch (e) {
        estado.ultimaFallaJev = { cuando: now(), motivo: e.message }
        console.warn(`[aviso ${cfg.orgId}] Jev no contestó (${e.message}): se avisa igual`)
    }
    respondido.set(pendiente.chat, { clave: claveDe(pendiente), espera })
    return espera
}

/** Lo único que sale en la señal. Sin texto de mensajes ni nombres. */
export function textoDeLaSenal(cfg, pendientes) {
    return JSON.stringify({
        sesion: cfg.orgId,
        zonaHoraria: zona(),
        chats: pendientes.map((p) => ({ chat: p.chat, sinResponder: p.cantidad, desde: horaMinuto(p.desde) })),
    })
}

function disparar(cfg, texto) {
    return conTope(TIMEOUT_MS, async (signal) => {
        const res = await fetch(`https://api.anthropic.com/v1/claude_code/routines/${cfg.rutina}/fire`, {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${cfg.token}`,
                'anthropic-version': '2026-10-21',
                'Content-Type': 'application/json',
            },
            body: JSON.stringify({ text: texto }),
            redirect: 'error',
            signal,
        })
        if (res.ok) {
            // Ya entró: un corte al descartar el cuerpo no puede hacer que se mande de nuevo.
            await res.body?.cancel().catch(() => {})
            return { ok: true }
        }
        const cuerpo = await res.json().catch(() => null)
        const espera = Number(res.headers.get('retry-after'))
        return {
            ok: false,
            // Un 4xx es un no: seguro que no abrió una sesión. Con un 5xx no se sabe.
            rechazada: res.status < 500,
            motivo: `${res.status} ${cuerpo?.error?.type ?? ''}`.trim(),
            esperaMs: Number.isFinite(espera) && espera > 0 ? Math.min(espera * 1000, HORA_MS) : null,
        }
    })
}

let senales = []
let fallos = 0
let noAntesDe = 0
let enCurso = false
let conectadaDesde = null
let sesionDe = () => null

/** ¿La sesión está conectada y ya recibió lo que se perdió? Caída, no ve lo que se contesta desde el teléfono. */
export function sesionAlDia(orgId, ahora) {
    estado.sesionConectada = Boolean(sesionDe(orgId)?.isConnected)
    if (!estado.sesionConectada) {
        conectadaDesde = null
        return false
    }
    conectadaDesde ??= ahora
    return ahora - conectadaDesde >= ASENTAR_MS
}

/** Cada cuánto se vuelve a leer quién está en los grupos de clientes. */
const GRUPOS_CADA_MS = HORA_MS
const GRUPOS_REINTENTO_MS = 10 * 60_000
const GRUPOS_TIMEOUT_MS = 15_000
/** Lecturas seguidas sin que un grupo venga, para dar por hecho que el dueño ya no está en él. */
const GRUPOS_FALTAS = 3
let grupos = { proxima: 0, clave: '', faltas: new Map() }

const conPlazo = (promesa, ms) => {
    let reloj
    return Promise.race([promesa, new Promise((_, no) => { reloj = setTimeout(() => no(new Error('sin respuesta a tiempo')), ms) })]).finally(() => clearTimeout(reloj))
}

/** El número de alguien de un grupo, como jid. null si WhatsApp solo mandó su @lid y el bot todavía no sabe de quién es. */
async function numeroDeMiembro(sock, orgId, p) {
    const ids = [p?.id, p?.phoneNumber].map(jidSinDispositivo)
    const lid = ids.find((j) => j?.endsWith('@lid'))
    const directo = ids.find((j) => j?.endsWith('@s.whatsapp.net'))
    const pn = directo ?? nombreGuardado(orgId, lid)?.pn ?? (await conPlazo(resolvePn(sock, lid), 2000).catch(() => null))
    if (lid && pn) guardarLids(orgId, { lid, pn })
    return pn ?? null
}

/**
 * Lee quién está en los grupos de clientes, para mirar también su privado. Una sola consulta por hora, o apenas cambian
 * los grupos de la lista. Si falla queda lo que había. Nunca tira.
 */
async function actualizarMiembros(cfg, ahora) {
    const clave = cfg.grupos.join()
    if (!clave || (ahora < grupos.proxima && clave === grupos.clave)) return
    grupos = { ...grupos, proxima: ahora + GRUPOS_REINTENTO_MS, clave }
    try {
        const sock = sesionDe(cfg.orgId)?.sock
        if (!sock?.groupFetchAllParticipating) return
        const metas = await conPlazo(sock.groupFetchAllParticipating(), GRUPOS_TIMEOUT_MS)
        if (!metas || Object.keys(metas).length === 0) throw new Error('no vino ninguno')
        const propios = new Set([sock.user?.id, sock.user?.lid, sock.user?.phoneNumber].map(jidSinDispositivo).filter(Boolean))
        const esPropio = (p) => [p?.id, p?.phoneNumber].some((j) => propios.has(jidSinDispositivo(j)))
        const lecturas = []
        let sinNumero = 0
        for (const grupo of cfg.grupos) {
            if (!metas[grupo]) {
                // Uno que no vino puede ser una respuesta incompleta; si falta varias veces, el dueño ya no está ahí.
                const faltas = (grupos.faltas.get(grupo) ?? 0) + 1
                grupos.faltas.set(grupo, faltas)
                if (faltas >= GRUPOS_FALTAS) lecturas.push({ grupo, chats: [] })
                continue
            }
            grupos.faltas.delete(grupo)
            const gente = metas[grupo].participants
            if (!Array.isArray(gente) || gente.length === 0) continue
            const chats = []
            let sinResolver = 0
            for (const p of gente) {
                if (esPropio(p)) continue
                const pn = await numeroDeMiembro(sock, cfg.orgId, p)
                if (!pn) sinResolver++
                else if (!propios.has(pn)) chats.push(pn)
            }
            sinNumero += sinResolver
            // Uno que ya no figura puede ser el que vino sin número, salvo que su @lid ya se conozca.
            lecturas.push({ grupo, chats, puedeSeguir: (chat) => sinResolver > 0 && lidsDelNumero(cfg.orgId, chat).length === 0 })
        }
        guardarMiembros(cfg.orgId, lecturas, ahora)
        grupos.proxima = ahora + GRUPOS_CADA_MS
        Object.assign(estado, { gruposLeidos: ahora, miembrosSinNumero: sinNumero })
    } catch (e) {
        console.warn(`[aviso ${cfg.orgId}] no se pudo leer quién está en los grupos (${e?.message ?? e}): sigue lo que había`)
    }
}

/** Una pasada: junta lo pendiente de todos los chats en una sola señal. Nunca tira. */
export async function revisarAvisos(ahora = now()) {
    if (enCurso) return { enviado: false }
    enCurso = true
    try {
        let cfg = configAviso()
        if (!cfg.rutina || !sesionAlDia(cfg.orgId, ahora)) return { enviado: false }
        await actualizarMiembros(cfg, ahora)
        // La lectura puede tardar: si mientras tanto se cayó la sesión, no se ve lo que se contesta.
        if (ahora < noAntesDe || !sesionAlDia(cfg.orgId, ahora)) return { enviado: false }
        cfg = configAviso()
        let pendientes = chatsPendientes(cfg, ahora)
        if (pendientes.length === 0 || !enHorario(ahora, cfg.horario)) return { enviado: false }
        senales = senales.filter((t) => ahora - t < HORA_MS)
        if (senales.length >= cfg.maxPorHora) {
            console.warn(`[aviso ${cfg.orgId}] tope de ${cfg.maxPorHora} señales por hora: ${pendientes.length} chats esperan`)
            noAntesDe = senales[0] + HORA_MS
            return { enviado: false }
        }

        const esperan = new Map(await Promise.all(pendientes.map(async (p) => [claveDe(p), await esperaRespuesta(cfg, p)])))
        // Mientras Jev contestaba pudo responder el equipo, escribir de nuevo el cliente o cambiar la lista: se vuelve a
        // mirar, y lo que cambió queda para la próxima pasada.
        pendientes = chatsPendientes(configAviso(), ahora).filter((p) => esperan.has(claveDe(p)))
        const descartados = pendientes.filter((p) => !esperan.get(claveDe(p)))
        const avisar = pendientes.filter((p) => esperan.get(claveDe(p)))
        if (descartados.length > 0) {
            console.log(`[aviso ${cfg.orgId}] Jev: ${descartados.length} de ${pendientes.length} chats no esperan respuesta`)
            try {
                marcarDecididos(cfg, descartados, ahora, { avisado: false })
            } catch (e) {
                // Sin la marca se vuelve a mirar, pero `respondido` evita preguntarle de nuevo a Jev. Lo demás sale igual.
                console.error(`[aviso ${cfg.orgId}] no se pudo anotar lo descartado (${e?.message})`)
            }
        }
        if (avisar.length === 0) return { enviado: false }

        let r
        try {
            r = await disparar(cfg, textoDeLaSenal(cfg, avisar))
        } catch (e) {
            r = { ok: false, motivo: e?.name === 'TimeoutError' ? 'sin respuesta a tiempo' : 'error de red', esperaMs: null }
        }
        // El tope cuenta todo lo que pudo abrir una sesión, también lo que no se sabe si entró.
        if (!r.rechazada) senales.push(ahora)
        if (!r.ok) {
            // No se marca: lo pendiente sale en el próximo intento. Tras un timeout la señal pudo haber entrado y se
            // repetiría (la API no tiene clave de idempotencia); un aviso doble es mejor que un cliente perdido.
            fallos++
            noAntesDe = ahora + (r.esperaMs ?? Math.min(60_000 * 2 ** (fallos - 1), REINTENTO_MAX_MS))
            estado.ultimaFalla = { cuando: ahora, motivo: `la señal no salió (${r.motivo})`, seguidas: fallos }
            console.error(`[aviso ${cfg.orgId}] la señal no salió (${r.motivo}), intento ${fallos}, ${avisar.length} chats esperan`)
            return { enviado: false }
        }
        fallos = 0
        estado.ultimaSenal = ahora
        estado.ultimaFalla = null
        try {
            marcarDecididos(cfg, avisar, ahora, { avisado: true })
        } catch (e) {
            // Sin la marca la misma señal saldría cada 30 s: pausa larga.
            noAntesDe = ahora + HORA_MS
            console.error(`[aviso ${cfg.orgId}] la señal salió pero no se pudo anotar (${e?.message}): pausa de una hora`)
        }
        console.log(`[aviso ${cfg.orgId}] señal enviada: ${avisar.length} chats`)
        return { enviado: true, chats: avisar.length }
    } catch (e) {
        estado.ultimaFalla = { cuando: ahora, motivo: `error interno (${e?.message ?? e})` }
        console.error(`[aviso] error inesperado: ${e?.message ?? e}`)
        return { enviado: false }
    } finally {
        enCurso = false
    }
}

/** Arranca la revisión periódica si está configurada; si está a medias, dice qué falta. index.js pasa `getSession`. */
export function arrancarAvisos(proveedorSesion) {
    sesionDe = proveedorSesion
    // Si la base falla (disco lleno) queda apagado el aviso, no el bot.
    let cfg
    try {
        cfg = configAviso()
        Object.assign(estado, { activo: false, motivo: `falta ${cfg.falta ?? 'configurarlo'}`, conJev: Boolean(cfg.jevKey) })
        if (!cfg.rutina) {
            if (cfg.falta) console.warn(`[aviso] apagado: falta ${cfg.falta}`)
            return null
        }
        // Para reconocer lo que mandó el propio bot. Se crea acá y no al abrir la base: con el aviso apagado no hace falta.
        db.exec(`CREATE INDEX IF NOT EXISTS idx_queue_sent_message ON outgoing_queue(sent_message_id) WHERE sent_message_id IS NOT NULL`)
        // En cada pasada se buscan los @lid de cada privado que se mira.
        db.exec(`CREATE INDEX IF NOT EXISTS idx_chat_names_pn ON chat_names(org_id, pn) WHERE pn IS NOT NULL`)
    } catch (e) {
        Object.assign(estado, { activo: false, motivo: `no se pudo preparar la base (${e?.message})` })
        console.error(`[aviso] apagado: ${estado.motivo}`)
        return null
    }
    Object.assign(estado, { activo: true, motivo: null })
    const { desde, hasta } = cfg.horario
    console.log(
        `[aviso ${cfg.orgId}] mirando ${cfg.chats.length} chats, de ${desde} a ${hasta} h, señal a los ${cfg.esperaMs / 1000} s sin respuesta, ${cfg.jevKey ? 'con' : 'SIN'} Jev`
    )
    const timer = setInterval(() => revisarAvisos(), CADA_MS)
    timer.unref()
    return timer
}

export function __reiniciarAvisosParaTests() {
    senales = []
    fallos = 0
    noAntesDe = 0
    enCurso = false
    conectadaDesde = null
    respondido = new Map()
    Object.assign(estado, { sesionConectada: null, ultimaSenal: null, ultimaFalla: null, ultimaFallaJev: null, gruposLeidos: null, miembrosSinNumero: 0 })
    grupos = { proxima: 0, clave: '', faltas: new Map() }
    db.exec('DELETE FROM avisos_clientes')
}
