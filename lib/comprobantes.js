// Respuesta automática a un comprobante de pago (pedido del dueño del número personal, 23/12/2026).
//
// Un cliente le manda al dueño, en su chat privado, la foto o el PDF de una transferencia: Jev mira si es la constancia de
// un pago hecho y si es para el dueño y, con las dos cosas claras, el bot contesta TEXTO. Nada más: no registra el cobro
// ni el recibo, y la señal a Claude (lib/aviso-clientes.js) sale igual, porque el pago todavía hay que revisarlo.
//
// Nace apagado y se prende chat por chat, con `clientes_aviso` (MCP) y el ok del dueño:
//   prueba    — mira y anota qué habría hecho; no manda nada.
//   responder — contesta.
// Solo privados de la lista con rol cliente. En un grupo no se puede: ahí llegan comprobantes de los clientes del cliente.
//
// Ante cualquier duda se calla: sin clave, con Jev caído, con una foto que no se puede leer, si alguien del equipo ya
// contestó o si pasó demasiado tiempo. Lo peor de no contestar es que conteste el dueño; lo peor de contestar mal es
// decirle a un cliente "recibí tu comprobante" por otra cosa.
//
// Cada mensaje se decide una sola vez: se anota en `avisos_comprobantes` ANTES de mirarlo, así un reinicio en el medio
// deja uno sin contestar y nunca contesta dos veces. Y se vuelve a mirar al salir de la cola (`motivoParaCallar`).
//
// Config: AVISO_ORG_ID, TYPESAFE_API_KEY y COMPROBANTES_TITULAR (a nombre de quién tiene que estar el pago, como lo
// muestra el banco, separados por coma; va en el entorno porque este repo es público). Usa el horario AVISO_HORARIO.

import crypto from 'crypto'
import { db, now } from './db.js'
import { parseLista } from './private-orgs.js'
import { desenvolver, descargarConTope, mediaDe, MAX_IMAGEN_BYTES } from './mcp-adjuntos.js'
import { extraerTextoAislado, prepararImagenAislada, LecturaFallida } from './documentos-proceso.js'
import { controlarAntesDeMandar, enqueueText } from './queue.js'
import {
    CONTROL_COMPROBANTE, ES_AUTOMATICO, anotarComprobante, borrarComprobantesViejos, chatsConComprobantes, estadoComprobantes, tomarComprobante,
} from './aviso-lista.js'
import { aMensaje, jidsDelChat, enHorario, horarioEnv, sesionAlDia } from './aviso-clientes.js'
import { preguntarPorComprobante } from './aviso-jev.js'

/** El texto que aprobó el dueño el 24/12/2026. No cambiarlo sin que lo pida. */
export const TEXTO = 'Recibí tu comprobante, gracias. Lo reviso y te paso el recibo.'
/** Las dos respuestas de Jev tienen que llegar acá. Alto a propósito: esto le escribe a un cliente. */
export const UMBRAL_COMPROBANTE = 0.9

const CADA_MS = 30_000
/** Se deja pasar un momento: con varias fotos seguidas se contesta una vez, y el dueño puede ganar de mano. */
const ESPERA_MS = 45_000
/** Más viejo que esto (el bot estuvo caído, llegó de noche) ya no se contesta solo. */
const EDAD_MAX_MS = 30 * 60_000
/** Un comprobante partido en varias fotos, o varios juntos: una sola respuesta. */
const PAUSA_CHAT_MS = 30 * 60_000
const MAX_POR_HORA = 10
const MAX_POR_PASADA = 5
/** Cuánto queda anotado qué se decidió. Se limpia al arrancar. */
const GUARDAR_MS = 30 * 24 * 3600_000
const MAX_PDF_BYTES = 5 * 1024 * 1024
const PREVIOS = 6

const entrantesStmt = db.prepare(`
    SELECT m.message_id, m.message_json, COALESCE(m.sent_at, m.created_at) AS cuando
    FROM message_store m
    WHERE m.org_id = @orgId AND m.from_me = 0 AND m.remote_jid IN (SELECT value FROM json_each(@jids))
      AND COALESCE(m.sent_at, m.created_at) > @desde AND COALESCE(m.sent_at, m.created_at) <= @hasta
      AND NOT EXISTS (SELECT 1 FROM avisos_comprobantes c WHERE c.org_id = m.org_id AND c.chat = @chat AND c.message_id = m.message_id)
    ORDER BY cuando, m.rowid
`)
const alrededorStmt = db.prepare(`
    SELECT m.message_id, m.from_me, m.participant, m.message_json, m.created_at AS llegada, COALESCE(m.sent_at, m.created_at) AS cuando,
        0 AS del_bot,
        ${ES_AUTOMATICO} AS automatico
    FROM message_store m
    WHERE m.org_id = @orgId AND m.remote_jid IN (SELECT value FROM json_each(@jids)) AND COALESCE(m.sent_at, m.created_at) > @desde
    ORDER BY cuando, m.rowid
`)
const contestadosStmt = db.prepare(`
    SELECT COUNT(*) AS n FROM avisos_comprobantes
    WHERE org_id = @orgId AND (@chat IS NULL OR chat = @chat) AND decidido_en > @desde AND resultado IN ('respondido', 'se habría respondido')
`)

/** `{ orgId, jevKey, titular, horario }`, o `{ falta }`. */
export function configComprobantes() {
    const orgId = process.env.AVISO_ORG_ID?.trim()
    const jevKey = process.env.TYPESAFE_API_KEY?.trim()
    const titular = process.env.COMPROBANTES_TITULAR?.trim()
    const horario = horarioEnv()
    if (!orgId || !parseLista(process.env.MCP_ORG_IDS).has(orgId)) return { falta: 'AVISO_ORG_ID (y que esté en MCP_ORG_IDS)' }
    if (!jevKey) return { falta: 'TYPESAFE_API_KEY' }
    if (!titular) return { falta: 'COMPROBANTES_TITULAR' }
    if (!horario) return { falta: 'AVISO_HORARIO como 8-21' }
    return { orgId, jevKey, titular, horario }
}

/** `'imagen'`, `'pdf'` o null: lo único que puede ser un comprobante. */
function queEs(message) {
    const d = mediaDe(message)
    if (!d) return null
    const mime = String(d.media.mimetype ?? '').split(';')[0].trim().toLowerCase()
    if (d.clave === 'imageMessage') return 'imagen'
    if (d.clave !== 'documentMessage') return null
    if (mime === 'image/jpeg') return 'imagen'
    return mime === 'application/pdf' || /\.pdf$/i.test(d.media.fileName ?? '') ? 'pdf' : null
}

/** Lo que Jev va a mirar: `{ imagen }` en base64 o `{ textoPdf }`. Tira `LecturaFallida` si no hay nada para mirar. */
async function leer(tipo, message) {
    if (tipo === 'imagen') {
        const jpeg = await deps.preparar(await deps.descargar(message, MAX_IMAGEN_BYTES))
        return { imagen: jpeg.toString('base64') }
    }
    const { texto } = await deps.extraer(await deps.descargar(message, MAX_PDF_BYTES))
    if (!texto?.trim()) throw new LecturaFallida('el PDF no tiene texto')
    return { textoPdf: texto.trim() }
}

const depsReales = {
    descargar: descargarConTope,
    preparar: prepararImagenAislada,
    extraer: extraerTextoAislado,
    preguntar: preguntarPorComprobante,
    encolar: enqueueText,
}
let deps = depsReales
let enCurso = false

/** Los mensajes de ese chat desde un día antes del comprobante, los más viejos primero. */
const alrededorDe = (cfg, chat, cuando) =>
    alrededorStmt
        .all({ orgId: cfg.orgId, jids: jidsDelChat(cfg, chat), desde: cuando - 24 * 3600_000 })
        .map((f) => aMensaje(f, { ...cfg, equipo: new Set(), ignorar: new Set() }))
        .filter(Boolean)
const yaContestado = (cfg, chat, cuando) => alrededorDe(cfg, chat, cuando).some((m) => m.de === 'equipo' && m.cuando >= cuando)
const modoDe = (orgId, chat) => chatsConComprobantes(orgId).find((c) => c.chat === chat)?.modo

/**
 * Lo último que se mira, con la respuesta ya por salir de la cola: pudo esperar minutos o quedar de antes de un reinicio.
 * Devuelve por qué no mandarla, o null. Un segundo intento tampoco sale: no se sabe si el primero llegó.
 */
export function motivoParaCallar(job, ahora = now()) {
    const { messageId, cuando } = JSON.parse(job.metadata_json)
    const cfg = configComprobantes()
    const motivo =
        (cfg.falta && `falta ${cfg.falta}`) ||
        (job.attempts > 1 && 'el primer intento se cortó') ||
        (ahora - cuando > EDAD_MAX_MS && 'pasó demasiado tiempo') ||
        // Recién reconectada puede faltar lo que el dueño contestó desde el teléfono.
        (!sesionAlDia(job.org_id, ahora) && 'la sesión recién vuelve') ||
        (modoDe(job.org_id, job.phone) !== 'responder' && 'se apagó') ||
        (yaContestado(cfg, job.phone, cuando) && 'ya lo habían contestado') ||
        null
    if (motivo) anotarComprobante({ orgId: job.org_id, chat: job.phone, messageId, resultado: `no se mandó: ${motivo}` })
    return motivo
}
controlarAntesDeMandar(CONTROL_COMPROBANTE, (job) => motivoParaCallar(job))

/** Decide un mensaje. Devuelve `{ resultado, esComprobante?, esParaElTitular?, enviar? }`. */
async function decidir(cfg, chat, fila, message, tipo, ahora) {
    const contestado = () => yaContestado(cfg, chat.chat, fila.cuando)
    const seguidos = () => contestadosStmt.get({ orgId: cfg.orgId, chat: chat.chat, desde: ahora - PAUSA_CHAT_MS }).n > 0

    if (contestado()) return { resultado: 'ya lo habían contestado' }
    if (seguidos()) return { resultado: 'ya se contestó otro recién' }
    if (contestadosStmt.get({ orgId: cfg.orgId, chat: null, desde: ahora - 3600_000 }).n >= MAX_POR_HORA) return { resultado: 'tope por hora' }

    let leido
    try {
        leido = await leer(tipo, message)
    } catch (e) {
        return { resultado: `no se pudo leer (${e instanceof LecturaFallida ? e.message : 'no se pudo bajar'})` }
    }
    const media = mediaDe(message).media
    const previos = alrededorDe(cfg, chat.chat, fila.cuando).filter((m) => m.cuando < fila.cuando).slice(-PREVIOS)
    let p
    try {
        p = await deps.preguntar(
            { ...leido, textoJunto: media.caption ?? null, previos, titular: cfg.titular },
            { apiKey: cfg.jevKey, referencia: crypto.randomUUID() }
        )
    } catch (e) {
        return { resultado: `Jev no contestó (${e.message})` }
    }
    const probs = { esComprobante: p.esComprobante, esParaElTitular: p.esParaElTitular }
    if (!(p.esComprobante >= UMBRAL_COMPROBANTE)) return { ...probs, resultado: 'no parece un comprobante' }
    if (!(p.esParaElTitular >= UMBRAL_COMPROBANTE)) return { ...probs, resultado: 'no se ve que el pago sea para el dueño' }

    // Entre bajar la foto y Jev pasan segundos: el dueño pudo contestar, apagarlo o caerse la sesión.
    if (contestado()) return { ...probs, resultado: 'ya lo habían contestado' }
    const modo = modoDe(cfg.orgId, chat.chat)
    if (modo === 'prueba') return { ...probs, resultado: 'se habría respondido' }
    if (modo !== 'responder') return { ...probs, resultado: 'se apagó mientras se miraba' }
    if (!sesionAlDia(cfg.orgId, ahora)) return { ...probs, resultado: 'se cayó la sesión' }
    return { ...probs, resultado: 'respondido', enviar: true }
}

/** Una pasada por los chats prendidos. Nunca tira. */
export async function revisarComprobantes(ahora = now()) {
    if (enCurso) return
    enCurso = true
    try {
        const cfg = configComprobantes()
        estadoComprobantes.falta = cfg.falta ?? null
        if (cfg.falta) return
        const chats = chatsConComprobantes(cfg.orgId)
        if (chats.length === 0 || !sesionAlDia(cfg.orgId, ahora) || !enHorario(ahora, cfg.horario)) return
        let mirados = 0
        for (const chat of chats) {
            const filas = entrantesStmt.all({
                orgId: cfg.orgId,
                chat: chat.chat,
                jids: jidsDelChat(cfg, chat.chat),
                desde: Math.max(chat.desde, ahora - EDAD_MAX_MS),
                hasta: ahora - ESPERA_MS,
            })
            for (const fila of filas) {
                let message
                try {
                    message = desenvolver(JSON.parse(fila.message_json))
                } catch {
                    continue
                }
                const tipo = queEs(message)
                if (!tipo) continue
                if (mirados++ >= MAX_POR_PASADA) return
                const este = { orgId: cfg.orgId, chat: chat.chat, messageId: fila.message_id }
                // El mismo mensaje puede estar guardado dos veces, con el número y con el @lid.
                if (!tomarComprobante({ ...este, cuando: fila.cuando, ahora })) continue
                const { enviar, ...r } = await decidir(cfg, chat, fila, message, tipo, ahora)
                anotarComprobante({ ...este, ...r })
                if (enviar) {
                    const metadata = { controlDelBot: CONTROL_COMPROBANTE, messageId: fila.message_id, cuando: fila.cuando }
                    deps.encolar({ orgId: cfg.orgId, phone: chat.chat, message: TEXTO, metadata })
                }
                console.log(`[comprobantes ${cfg.orgId}] ${fila.message_id}: ${r.resultado}`)
            }
        }
    } catch (e) {
        console.error(`[comprobantes] error inesperado: ${e?.message ?? e}`)
    } finally {
        enCurso = false
    }
}

/** Arranca la revisión. Va después de `arrancarAvisos`, que es quien recibe la sesión. Con ningún chat prendido no hace nada. */
export function arrancarComprobantes() {
    try {
        estadoComprobantes.falta = configComprobantes().falta ?? null
        if (estadoComprobantes.falta) return null
        // Para reconocer la respuesta automática en el chat sin recorrer toda la cola.
        db.exec(`CREATE INDEX IF NOT EXISTS idx_queue_sent_message ON outgoing_queue(sent_message_id) WHERE sent_message_id IS NOT NULL`)
        borrarComprobantesViejos(now() - GUARDAR_MS)
    } catch (e) {
        // Si la base falla (disco lleno) queda apagado esto, no el bot.
        estadoComprobantes.falta = `poder usar la base (${e?.message})`
        console.error(`[comprobantes] apagado: falta ${estadoComprobantes.falta}`)
        return null
    }
    const timer = setInterval(() => revisarComprobantes(), CADA_MS)
    timer.unref()
    return timer
}

export function __setDepsComprobantesParaTests(otras = null) {
    deps = otras ? { ...depsReales, ...otras } : depsReales
    enCurso = false
}
