// Señal a Claude cuando un cliente queda sin respuesta (pedido del dueño del número personal, 23/12/2026).
//
// Reemplaza un repaso por hora de los grupos de clientes. Cada 30 s mira en `message_store` los grupos de
// AVISO_GRUPOS; si un cliente escribió algo que espera respuesta y pasaron AVISO_ESPERA_S sin que conteste nadie
// del equipo, dispara una rutina de Claude por su API. Claude lee el chat por el MCP y le deja al dueño una
// respuesta sugerida. Acá no se le escribe a nadie por WhatsApp.
//
// Es la única excepción a PRIVATE_ORG_IDS y es angosta: sale el nombre de la sesión, el jid del grupo, cuántos
// mensajes hay y desde qué hora. Nunca el texto, el nombre ni el número de quien escribió. El destino está fijo en
// el código (api.anthropic.com): una env mal puesta no puede mandar la señal a otro lado.
//
// Apagado si falta alguna de las cuatro obligatorias o si cualquiera no se entiende (el log dice cuál):
//   AVISO_ORG_ID        — sesión que se mira. Tiene que estar en MCP_ORG_IDS (si no, Claude no podría leerla).
//   AVISO_GRUPOS        — jids de grupos (…@g.us) separados por coma. Los demás chats no existen para esto.
//   AVISO_RUTINA_ID     — `trig_…`, la rutina que se dispara.
//   AVISO_RUTINA_TOKEN  — token de esa rutina; solo sirve para dispararla. No se loguea.
// Opcionales:
//   AVISO_EQUIPO        — números con código de país (o @lid) que cuentan como respuesta, además de lo que manda la propia sesión.
//   AVISO_IGNORAR       — números (o @lid) que ni preguntan ni responden: los avisos automáticos en los grupos.
//   AVISO_ESPERA_S      — segundos sin respuesta antes de avisar (180).
//   AVISO_HORARIO       — horas locales en que se avisa, `8-21`. Lo de la noche sale junto a la mañana.
//   AVISO_MAX_POR_HORA  — tope de señales por hora, de 1 a 30 (10). Cada una abre una sesión de Claude, que gasta del plan.

import { db, now } from './db.js'
import { parseLista } from './private-orgs.js'
import { nombreGuardado, jidSinDispositivo } from './nombres.js'
import { resumirMensaje } from './mcp.js'
import { desenvolver } from './mcp-adjuntos.js'
import { pendienteDe, tocaAvisar } from './aviso-regla.js'

const CADA_MS = 30_000
const TIMEOUT_MS = 15_000
const HORA_MS = 3600_000
/** Recién conectada, la sesión todavía recibe lo que se contestó desde el teléfono mientras estaba caída. */
const ASENTAR_MS = 60_000
/** Espera tras un disparo fallido: 1, 2, 4, 8 y como mucho 10 minutos. */
const REINTENTO_MAX_MS = 10 * 60_000

db.exec(`
-- Hasta qué mensaje se avisó en cada chat: un reinicio no repite la señal.
CREATE TABLE IF NOT EXISTS avisos_clientes (
    org_id     TEXT    NOT NULL,
    chat       TEXT    NOT NULL,
    hasta      INTEGER NOT NULL,            -- hora de envío (ms) del último mensaje ya avisado
    avisado_en INTEGER,                     -- null = solo la marca de cuando se empezó a mirar
    PRIMARY KEY (org_id, chat)
);
`)

const marcaStmt = db.prepare(`SELECT hasta, avisado_en FROM avisos_clientes WHERE org_id = ? AND chat = ?`)
const marcarStmt = db.prepare(`
    INSERT INTO avisos_clientes (org_id, chat, hasta, avisado_en) VALUES (@orgId, @chat, @hasta, @avisadoEn)
    ON CONFLICT(org_id, chat) DO UPDATE SET hasta = excluded.hasta, avisado_en = excluded.avisado_en
`)
const mensajesStmt = db.prepare(`
    SELECT from_me, participant, message_json, created_at AS llegada, COALESCE(sent_at, created_at) AS cuando
    FROM message_store
    WHERE org_id = @orgId AND remote_jid = @chat
      -- Lo segundo es un mensaje viejo que entró tarde (WhatsApp lo reenvía con su hora original).
      AND (COALESCE(sent_at, created_at) > @hasta OR created_at > @avisadoEn)
    ORDER BY cuando, rowid
`)
const marcarTodos = db.transaction((filas) => filas.forEach((f) => marcarStmt.run(f)))

function numeroEnv(nombre, def, min, max) {
    const crudo = process.env[nombre]?.trim()
    if (!crudo) return def
    const n = Number(crudo)
    return Number.isFinite(n) && n >= min && n <= max ? n : null
}

/** `8-21` → avisa desde las 8:00 hasta las 20:59. null si no se entiende. */
function horarioEnv() {
    const m = /^(\d{1,2})\s*-\s*(\d{1,2})$/.exec(process.env.AVISO_HORARIO?.trim() || '8-21')
    if (!m) return null
    const [desde, hasta] = [Number(m[1]), Number(m[2])]
    return desde < hasta && hasta <= 24 ? { desde, hasta } : null
}

const soloDigitos = (v) => String(v).split('@')[0].split(':')[0].replace(/\D/g, '')

/** Los números de una lista, o null si alguno no puede ser (vacío, corto o en formato local `0981…`). */
function numerosEnv(nombre) {
    const numeros = [...parseLista(process.env[nombre])].map(soloDigitos)
    return numeros.every((n) => /^[1-9]\d{7,}$/.test(n)) ? new Set(numeros) : null
}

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
    const grupos = [...parseLista(process.env.AVISO_GRUPOS)]
    if (!orgId && !rutina && !token && grupos.length === 0) return { falta: null }

    const equipo = numerosEnv('AVISO_EQUIPO')
    const ignorar = numerosEnv('AVISO_IGNORAR')
    const esperaS = numeroEnv('AVISO_ESPERA_S', 180, 30, 3600)
    const maxPorHora = numeroEnv('AVISO_MAX_POR_HORA', 10, 1, 30)
    const horario = horarioEnv()
    const problemas = [
        [!orgId, 'AVISO_ORG_ID'],
        [orgId && !parseLista(process.env.MCP_ORG_IDS).has(orgId), 'AVISO_ORG_ID en MCP_ORG_IDS'],
        [grupos.length === 0 || !grupos.every((j) => /^[\d-]+@g\.us$/.test(j)), 'AVISO_GRUPOS con jids …@g.us válidos'],
        [!/^trig_[A-Za-z0-9]+$/.test(rutina ?? ''), 'AVISO_RUTINA_ID (trig_…)'],
        [!token, 'AVISO_RUTINA_TOKEN'],
        [!equipo, 'AVISO_EQUIPO con números con código de país'],
        [!ignorar, 'AVISO_IGNORAR con números con código de país'],
        [!esperaS, 'AVISO_ESPERA_S entre 30 y 3600'],
        [!maxPorHora, 'AVISO_MAX_POR_HORA entre 1 y 30'],
        [!horario, 'AVISO_HORARIO como 8-21'],
        [!zonaValida(), 'MCP_TIMEZONE válida'],
    ]
    const problema = problemas.find(([mal]) => mal)
    if (problema) return { falta: problema[1] }
    return { orgId, rutina, token, grupos, equipo, ignorar, esperaMs: esperaS * 1000, maxPorHora, horario }
}

const zona = () => process.env.MCP_TIMEZONE || 'America/Asuncion'

function horaMinuto(ms) {
    return new Intl.DateTimeFormat('es-PY', { timeZone: zona(), hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(ms)
}

function enHorario(ms, { desde, hasta }) {
    const h = Number(horaMinuto(ms).slice(0, 2))
    return h >= desde && h < hasta
}

/** De qué lado está quien escribió. Un @lid se compara por él mismo y por su número, si se conoce. */
function ladoDe(fila, cfg) {
    if (fila.from_me) return 'equipo'
    const jid = jidSinDispositivo(fila.participant)
    if (!jid) return 'cliente'
    const pn = jid.endsWith('@lid') ? nombreGuardado(cfg.orgId, jid)?.pn : null
    const ids = [jid, pn].filter(Boolean).map(soloDigitos)
    if (ids.some((i) => cfg.equipo.has(i))) return 'equipo'
    if (ids.some((i) => cfg.ignorar.has(i))) return 'ignorado'
    return 'cliente'
}

/** Fila del store → lo que mira la regla. null para lo que no es ni mensaje ni reacción del equipo. */
function aMensaje(fila, cfg) {
    let message
    try {
        message = JSON.parse(fila.message_json)
    } catch {
        return null
    }
    const de = ladoDe(fila, cfg)
    const base = { de, cuando: fila.cuando, llegada: fila.llegada }
    const m = desenvolver(message)
    // Un 👍 nuestro cuenta como respuesta; sacar la reacción (texto vacío) no.
    if (m?.reactionMessage || m?.encReactionMessage) {
        return de === 'equipo' && m.reactionMessage?.text !== '' ? { ...base, tipo: 'reacción', texto: null } : null
    }
    const r = resumirMensaje(message)
    return r ? { ...base, tipo: r.tipo, texto: r.texto } : null
}

/** Los chats que ya toca avisar, el que espera hace más tiempo primero. */
export function chatsPendientes(cfg, ahora = now()) {
    const listos = []
    for (const chat of cfg.grupos) {
        const marca = marcaStmt.get(cfg.orgId, chat)
        if (!marca) {
            // Primera vez que se mira este grupo: lo que ya estaba no se avisa.
            marcarStmt.run({ orgId: cfg.orgId, chat, hasta: ahora, avisadoEn: null })
            continue
        }
        // Recién avisado: Claude lee el chat entero, así que lo que siga entrando se junta en la próxima.
        if (marca.avisado_en && ahora - marca.avisado_en < cfg.esperaMs * 3) continue
        const mensajes = mensajesStmt
            .all({
                orgId: cfg.orgId,
                chat,
                hasta: marca.hasta,
                avisadoEn: marca.avisado_en ?? Number.MAX_SAFE_INTEGER,
            })
            .map((f) => aMensaje(f, cfg))
            .filter(Boolean)
        const pendiente = pendienteDe(mensajes)
        if (!tocaAvisar(pendiente, ahora, cfg.esperaMs)) continue
        // Un mensaje que entró tarde es más viejo que la marca: nunca se la corre para atrás.
        const hasta = Math.max(marca.hasta, mensajes.at(-1).cuando)
        listos.push({ chat, cantidad: pendiente.cantidad, desde: pendiente.desde, hasta })
    }
    return listos.sort((a, b) => a.desde - b.desde)
}

/** Lo único que sale del bot. Sin texto de mensajes, nombres ni números. */
export function textoDeLaSenal(cfg, pendientes) {
    return JSON.stringify({
        sesion: cfg.orgId,
        zonaHoraria: zona(),
        chats: pendientes.map((p) => ({ chat: p.chat, sinResponder: p.cantidad, desde: horaMinuto(p.desde) })),
    })
}

async function disparar(cfg, texto) {
    const res = await fetch(`https://api.anthropic.com/v1/claude_code/routines/${cfg.rutina}/fire`, {
        method: 'POST',
        headers: {
            Authorization: `Bearer ${cfg.token}`,
            'anthropic-version': '2026-10-21',
            'Content-Type': 'application/json',
        },
        body: JSON.stringify({ text: texto }),
        redirect: 'error',
        signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    if (res.ok) {
        await res.body?.cancel()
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
}

let senales = []
let fallos = 0
let noAntesDe = 0
let enCurso = false
let conectadaDesde = null
let sesionDe = () => null

/** ¿La sesión está conectada y ya recibió lo que se perdió? Caída, no ve lo que se contesta desde el teléfono. */
function sesionAlDia(orgId, ahora) {
    if (!sesionDe(orgId)?.isConnected) {
        conectadaDesde = null
        return false
    }
    conectadaDesde ??= ahora
    return ahora - conectadaDesde >= ASENTAR_MS
}

/** Una pasada: junta lo pendiente de todos los grupos en una sola señal. Nunca tira. */
export async function revisarAvisos(ahora = now()) {
    if (enCurso) return { enviado: false }
    enCurso = true
    try {
        const cfg = configAviso()
        if (!cfg.rutina || !sesionAlDia(cfg.orgId, ahora) || ahora < noAntesDe) return { enviado: false }
        const pendientes = chatsPendientes(cfg, ahora)
        if (pendientes.length === 0 || !enHorario(ahora, cfg.horario)) return { enviado: false }
        senales = senales.filter((t) => ahora - t < HORA_MS)
        if (senales.length >= cfg.maxPorHora) {
            console.warn(`[aviso ${cfg.orgId}] tope de ${cfg.maxPorHora} señales por hora: ${pendientes.length} chats esperan`)
            noAntesDe = senales[0] + HORA_MS
            return { enviado: false }
        }

        let r
        try {
            r = await disparar(cfg, textoDeLaSenal(cfg, pendientes))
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
            console.error(`[aviso ${cfg.orgId}] la señal no salió (${r.motivo}), intento ${fallos}, ${pendientes.length} chats esperan`)
            return { enviado: false }
        }
        fallos = 0
        try {
            marcarTodos(pendientes.map((p) => ({ orgId: cfg.orgId, chat: p.chat, hasta: p.hasta, avisadoEn: ahora })))
        } catch (e) {
            // Sin la marca la misma señal saldría cada 30 s: pausa larga.
            noAntesDe = ahora + HORA_MS
            console.error(`[aviso ${cfg.orgId}] la señal salió pero no se pudo anotar (${e?.message}): pausa de una hora`)
        }
        console.log(`[aviso ${cfg.orgId}] señal enviada: ${pendientes.length} chats`)
        return { enviado: true, chats: pendientes.length }
    } catch (e) {
        console.error(`[aviso] error inesperado: ${e?.message ?? e}`)
        return { enviado: false }
    } finally {
        enCurso = false
    }
}

/** Arranca la revisión periódica si está configurada; si está a medias, dice qué falta. index.js pasa `getSession`. */
export function arrancarAvisos(proveedorSesion) {
    sesionDe = proveedorSesion
    const cfg = configAviso()
    if (!cfg.rutina) {
        if (cfg.falta) console.warn(`[aviso] apagado: falta ${cfg.falta}`)
        return null
    }
    const { desde, hasta } = cfg.horario
    console.log(
        `[aviso ${cfg.orgId}] mirando ${cfg.grupos.length} grupos, de ${desde} a ${hasta} h, señal a los ${cfg.esperaMs / 1000} s sin respuesta`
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
    db.exec('DELETE FROM avisos_clientes')
}
