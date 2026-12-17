// MCP de solo lectura sobre `message_store`.
//
// Sirve para que un asistente (Claude, como conector propio) lea las conversaciones de una o más sesiones y
// las resuma, sin poder hacer nada en WhatsApp: no hay herramienta que mande, marque como leído, borre ni
// cambie nada. Todo sale de la base local del bot; ni siquiera se le pregunta a WhatsApp.
//
// Transporte: "streamable HTTP" de MCP en su forma sin estado. Cada POST trae un mensaje JSON-RPC y vuelve
// la respuesta como application/json (o 202 sin cuerpo si era una notificación). No hay SSE ni sesión.
//
// Configuración (las dos son obligatorias; sin cualquiera de ellas el endpoint responde 404):
//   MCP_TOKEN    — token propio, distinto de API_TOKEN. Va como `Authorization: Bearer <token>` o en la
//                  ruta (`/mcp/<token>`), para clientes que no dejan poner headers (los conectores propios
//                  de Claude piden solo la URL). En ese caso la URL entera es la contraseña.
//   MCP_ORG_IDS  — orgIds separados por coma que el MCP puede leer. Cualquier otra sesión no existe para él.
//   MCP_TIMEZONE — zona para mostrar las horas (default America/Asuncion).

import crypto from 'crypto'
import { db } from './db.js'
import { parseLista } from './private-orgs.js'
import { getGroupMeta } from './group-cache.js'
import { pasaLimite } from './rate-limit.js'

const NOMBRE = 'whatsapp-solo-lectura'
const VERSION = '1.0.0'
const VERSIONES_PROTOCOLO = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']
const MAX_TEXTO = 2000

export function orgsMcp() {
    return [...parseLista(process.env.MCP_ORG_IDS)]
}

function mcpHabilitado() {
    return Boolean(process.env.MCP_TOKEN) && orgsMcp().length > 0
}

function hash(v) {
    return crypto.createHash('sha256').update(String(v)).digest()
}

/** Compara el token en tiempo constante (sobre hashes, para no filtrar el largo). */
export function tokenValido(recibido) {
    const esperado = process.env.MCP_TOKEN
    if (!esperado || typeof recibido !== 'string' || !recibido) return false
    return crypto.timingSafeEqual(hash(recibido), hash(esperado))
}

// ── Texto de un mensaje ──────────────────────────────────────────────────────

const ENVOLTORIOS = [
    'ephemeralMessage',
    'viewOnceMessage',
    'viewOnceMessageV2',
    'viewOnceMessageV2Extension',
    'documentWithCaptionMessage',
    'editedMessage',
]

function desenvolver(message) {
    let m = message
    for (let i = 0; i < 5 && m; i++) {
        const clave = ENVOLTORIOS.find((k) => m[k]?.message)
        if (!clave) break
        m = m[clave].message
    }
    return m
}

const IGNORADOS = new Set(['protocolMessage', 'senderKeyDistributionMessage', 'messageContextInfo', 'reactionMessage'])

/**
 * Tipo y texto legible de un mensaje de Baileys. `null` para lo que no es conversación (protocolo,
 * distribución de claves, reacciones).
 */
export function resumirMensaje(message) {
    const m = desenvolver(message)
    if (!m || typeof m !== 'object') return null
    const corto = (t) => (typeof t === 'string' && t.trim() ? t.trim() : null)

    if (corto(m.conversation)) return { tipo: 'texto', texto: m.conversation.trim() }
    if (corto(m.extendedTextMessage?.text)) return { tipo: 'texto', texto: m.extendedTextMessage.text.trim() }
    if (m.imageMessage) return { tipo: 'imagen', texto: corto(m.imageMessage.caption) }
    if (m.videoMessage) return { tipo: m.videoMessage.gifPlayback ? 'gif' : 'video', texto: corto(m.videoMessage.caption) }
    if (m.audioMessage) {
        const seg = Number(m.audioMessage.seconds) || null
        return { tipo: m.audioMessage.ptt ? 'nota de voz' : 'audio', texto: seg ? `(${seg} s, sin transcribir)` : '(sin transcribir)' }
    }
    if (m.documentMessage) {
        const nombre = corto(m.documentMessage.fileName)
        const caption = corto(m.documentMessage.caption)
        return { tipo: 'documento', texto: [nombre, caption].filter(Boolean).join(' — ') || null }
    }
    if (m.stickerMessage) return { tipo: 'sticker', texto: null }
    if (m.locationMessage || m.liveLocationMessage) {
        const l = m.locationMessage ?? m.liveLocationMessage
        const nombre = corto(l.name) || corto(l.address)
        return { tipo: 'ubicación', texto: nombre ?? `${l.degreesLatitude}, ${l.degreesLongitude}` }
    }
    if (m.contactMessage) return { tipo: 'contacto', texto: corto(m.contactMessage.displayName) }
    if (m.contactsArrayMessage) return { tipo: 'contactos', texto: corto(m.contactsArrayMessage.displayName) }
    if (m.pollCreationMessage || m.pollCreationMessageV3) {
        const p = m.pollCreationMessage ?? m.pollCreationMessageV3
        return { tipo: 'encuesta', texto: corto(p.name) }
    }
    if (corto(m.buttonsResponseMessage?.selectedDisplayText)) return { tipo: 'respuesta', texto: m.buttonsResponseMessage.selectedDisplayText }
    if (corto(m.listResponseMessage?.title)) return { tipo: 'respuesta', texto: m.listResponseMessage.title }
    if (corto(m.templateButtonReplyMessage?.selectedDisplayText)) return { tipo: 'respuesta', texto: m.templateButtonReplyMessage.selectedDisplayText }

    const claves = Object.keys(m).filter((k) => !IGNORADOS.has(k))
    if (claves.length === 0) return null
    return { tipo: claves[0].replace(/Message$/, ''), texto: null }
}

function recortar(t) {
    if (typeof t !== 'string') return t
    return t.length > MAX_TEXTO ? `${t.slice(0, MAX_TEXTO)}… (recortado)` : t
}

// ── Horas ────────────────────────────────────────────────────────────────────

function zona() {
    return process.env.MCP_TIMEZONE || 'America/Asuncion'
}

function horaLocal(ms) {
    if (!ms) return null
    try {
        return new Intl.DateTimeFormat('es-PY', {
            timeZone: zona(),
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
            hour12: false,
        }).format(new Date(ms))
    } catch {
        return new Date(ms).toISOString()
    }
}

// ── Chats y nombres ──────────────────────────────────────────────────────────

const esGrupo = (jid) => typeof jid === 'string' && jid.endsWith('@g.us')
const esLid = (jid) => typeof jid === 'string' && jid.endsWith('@lid')
const numeroDe = (jid) => (typeof jid === 'string' && jid.endsWith('@s.whatsapp.net') ? jid.split('@')[0].split(':')[0] : null)

const nombreAgendaStmt = db.prepare(`SELECT name, notify FROM contacts WHERE org_id = ? AND jid = ?`)
const altsStmt = db.prepare(`
    SELECT remote_jid, remote_jid_alt FROM message_store
    WHERE org_id = ? AND remote_jid LIKE '%@lid' AND remote_jid_alt IS NOT NULL
    GROUP BY remote_jid
`)
const pushNameStmt = db.prepare(`
    SELECT push_name FROM message_store
    WHERE org_id = ? AND remote_jid = ? AND from_me = 0 AND push_name IS NOT NULL
    ORDER BY created_at DESC LIMIT 1
`)

/** Mapa @lid → número (@s.whatsapp.net) con lo que guardó el store. */
function mapaLids(orgId) {
    const mapa = new Map()
    for (const r of altsStmt.all(orgId)) {
        if (r.remote_jid_alt?.endsWith('@s.whatsapp.net')) mapa.set(r.remote_jid, r.remote_jid_alt)
    }
    return mapa
}

function nombreDelChat(orgId, jid, jidsDelChat) {
    if (esGrupo(jid)) return getGroupMeta(orgId, jid)?.subject ?? null
    const agenda = nombreAgendaStmt.get(orgId, jid)
    if (agenda?.name) return agenda.name
    for (const j of jidsDelChat) {
        const r = pushNameStmt.get(orgId, j)
        if (r?.push_name) return r.push_name
    }
    return agenda?.notify ?? null
}

// ── Consultas ────────────────────────────────────────────────────────────────

const chatsStmt = db.prepare(`
    SELECT remote_jid,
           COUNT(*) AS total,
           SUM(CASE WHEN from_me = 0 THEN 1 ELSE 0 END) AS recibidos,
           MAX(COALESCE(sent_at, created_at)) AS ultimo
    FROM message_store
    WHERE org_id = ? AND COALESCE(sent_at, created_at) >= ?
    GROUP BY remote_jid
`)

const ultimoStmt = db.prepare(`
    SELECT from_me, message_json FROM message_store
    WHERE org_id = ? AND remote_jid = ?
    ORDER BY COALESCE(sent_at, created_at) DESC LIMIT 5
`)

function filtrarTipo(jid, tipo) {
    if (jid === 'status@broadcast' || jid.endsWith('@broadcast') || jid.endsWith('@newsletter')) return false
    if (tipo === 'grupos') return esGrupo(jid)
    if (tipo === 'todos') return true
    return !esGrupo(jid)
}

function resolverOrg(orgId) {
    const permitidas = orgsMcp()
    if (orgId == null || orgId === '') {
        if (permitidas.length === 1) return permitidas[0]
        throw new ErrorHerramienta(`Indicá la sesión (orgId). Disponibles: ${permitidas.join(', ')}`)
    }
    if (!permitidas.includes(orgId)) {
        throw new ErrorHerramienta(`La sesión "${orgId}" no está habilitada para leer. Disponibles: ${permitidas.join(', ')}`)
    }
    return orgId
}

function entero(v, def, min, max) {
    const n = Number(v)
    if (!Number.isFinite(n)) return def
    return Math.min(Math.max(Math.trunc(n), min), max)
}

/** Clave estable del chat: el número cuando se conoce, si no el jid tal cual. */
function claveChat(jid, lids) {
    return esLid(jid) && lids.has(jid) ? lids.get(jid) : jid
}

export function listarChats({ orgId, horas, tipo = 'privados', limite } = {}) {
    const org = resolverOrg(orgId)
    const desde = Date.now() - entero(horas, 72, 1, 24 * 7) * 3600 * 1000
    const lim = entero(limite, 30, 1, 200)
    const lids = mapaLids(org)

    const porChat = new Map()
    for (const r of chatsStmt.all(org, desde)) {
        if (!filtrarTipo(r.remote_jid, tipo)) continue
        const clave = claveChat(r.remote_jid, lids)
        const prev = porChat.get(clave) ?? { jids: [], total: 0, recibidos: 0, ultimo: 0 }
        prev.jids.push(r.remote_jid)
        prev.total += r.total
        prev.recibidos += r.recibidos ?? 0
        prev.ultimo = Math.max(prev.ultimo, r.ultimo)
        porChat.set(clave, prev)
    }

    const chats = [...porChat.entries()]
        .sort((a, b) => b[1].ultimo - a[1].ultimo)
        .slice(0, lim)
        .map(([clave, c]) => {
            let ultimo = null
            for (const j of c.jids) {
                for (const fila of ultimoStmt.all(org, j)) {
                    let msg = null
                    try {
                        msg = resumirMensaje(JSON.parse(fila.message_json))
                    } catch {}
                    if (msg) {
                        ultimo = { de: fila.from_me ? 'yo' : 'contacto', tipo: msg.tipo, texto: msg.texto ? msg.texto.slice(0, 200) : null }
                        break
                    }
                }
                if (ultimo) break
            }
            return {
                chat: clave,
                numero: numeroDe(clave),
                nombre: nombreDelChat(org, clave, c.jids),
                grupo: esGrupo(clave),
                mensajes: c.total,
                recibidos: c.recibidos,
                ultimaActividad: horaLocal(c.ultimo),
                ultimoMensaje: ultimo,
            }
        })

    return { sesion: org, zonaHoraria: zona(), desde: horaLocal(desde), chats }
}

/** Todos los jids del store que son ese chat: el pedido, su número y los @lid que apuntan al número. */
function jidsDelChat(org, chat) {
    const texto = String(chat ?? '').trim()
    if (!texto) throw new ErrorHerramienta('Falta el chat: un número con código de país (595981…) o el jid que devolvió listar_chats.')
    let jid = texto
    if (!texto.includes('@')) {
        const digitos = texto.replace(/\D/g, '')
        if (digitos.length < 6) throw new ErrorHerramienta('El número tiene que ir con código de país, por ejemplo 595981123456.')
        jid = `${digitos}@s.whatsapp.net`
    }
    const lids = mapaLids(org)
    const jids = new Set([jid])
    if (esLid(jid) && lids.has(jid)) jids.add(lids.get(jid))
    const numero = esLid(jid) ? lids.get(jid) : jid
    for (const [lid, pn] of lids) if (pn === numero) jids.add(lid)
    return [...jids]
}

function filaAMensaje(r) {
    let msg = null
    try {
        msg = resumirMensaje(JSON.parse(r.message_json))
    } catch {}
    if (!msg) return null
    return {
        id: r.message_id,
        hora: horaLocal(r.cuando),
        de: r.from_me ? 'yo' : r.push_name || (r.participant ? r.participant.split('@')[0] : 'contacto'),
        ...(r.participant && !r.from_me ? { participante: r.participant } : {}),
        tipo: msg.tipo,
        texto: recortar(msg.texto),
    }
}

export function leerChat({ orgId, chat, limite, antesDe } = {}) {
    const org = resolverOrg(orgId)
    const jids = jidsDelChat(org, chat)
    const lim = entero(limite, 50, 1, 300)
    let hasta = Number.MAX_SAFE_INTEGER
    if (antesDe != null && antesDe !== '') {
        const t = Date.parse(String(antesDe))
        if (!Number.isFinite(t)) throw new ErrorHerramienta('antesDe tiene que ser una fecha ISO, por ejemplo 2026-12-10T18:00:00-03:00.')
        hasta = t
    }
    const marcas = jids.map(() => '?').join(',')
    const filas = db
        .prepare(`
            SELECT message_id, from_me, participant, push_name, message_json,
                   COALESCE(sent_at, created_at) AS cuando
            FROM message_store
            WHERE org_id = ? AND remote_jid IN (${marcas}) AND COALESCE(sent_at, created_at) < ?
            ORDER BY cuando DESC
            LIMIT ?
        `)
        .all(org, ...jids, hasta, lim * 2)

    const mensajes = filas.map(filaAMensaje).filter(Boolean).slice(0, lim).reverse()
    const principal = jids.find((j) => !esLid(j)) ?? jids[0]
    return {
        sesion: org,
        chat: principal,
        numero: numeroDe(principal),
        nombre: nombreDelChat(org, principal, jids),
        zonaHoraria: zona(),
        cantidad: mensajes.length,
        nota: mensajes.length === 0 ? 'No hay mensajes guardados de ese chat (el bot guarda 7 días).' : undefined,
        mensajes,
    }
}

const sinAcentos = (t) =>
    String(t ?? '')
        .normalize('NFD')
        .replace(/[̀-ͯ]/g, '')
        .toLowerCase()

export function buscarMensajes({ orgId, texto, contacto, horas, limite, tipo = 'privados' } = {}) {
    const org = resolverOrg(orgId)
    const q = sinAcentos(texto).trim()
    const c = sinAcentos(contacto).trim()
    if (!q && !c) throw new ErrorHerramienta('Indicá texto, contacto o los dos.')
    const desde = Date.now() - entero(horas, 24 * 7, 1, 24 * 7) * 3600 * 1000
    const lim = entero(limite, 50, 1, 200)
    const lids = mapaLids(org)
    const cDigitos = c.replace(/\D/g, '')

    const filas = db
        .prepare(`
            SELECT remote_jid, remote_jid_alt, message_id, from_me, participant, push_name, message_json,
                   COALESCE(sent_at, created_at) AS cuando
            FROM message_store
            WHERE org_id = ? AND COALESCE(sent_at, created_at) >= ?
            ORDER BY cuando DESC
            LIMIT 20000
        `)
        .all(org, desde)

    const nombres = new Map()
    const nombreDe = (clave, jid) => {
        if (!nombres.has(clave)) nombres.set(clave, nombreDelChat(org, clave, [jid]))
        return nombres.get(clave)
    }

    const resultados = []
    for (const r of filas) {
        if (!filtrarTipo(r.remote_jid, tipo)) continue
        const clave = claveChat(r.remote_jid, lids)
        if (c) {
            const nombre = sinAcentos(nombreDe(clave, r.remote_jid))
            const push = sinAcentos(r.push_name)
            const numero = numeroDe(clave) ?? ''
            const coincide =
                (nombre && nombre.includes(c)) ||
                (push && push.includes(c)) ||
                (cDigitos.length >= 4 && (numero.includes(cDigitos) || String(r.participant ?? '').includes(cDigitos)))
            if (!coincide) continue
        }
        const msg = filaAMensaje(r)
        if (!msg) continue
        if (q && !sinAcentos(msg.texto).includes(q)) continue
        resultados.push({ chat: clave, numero: numeroDe(clave), nombre: nombreDe(clave, r.remote_jid), ...msg })
        if (resultados.length >= lim) break
    }

    return { sesion: org, zonaHoraria: zona(), desde: horaLocal(desde), cantidad: resultados.length, resultados }
}

// ── Protocolo ────────────────────────────────────────────────────────────────

class ErrorHerramienta extends Error {}

const SESION = {
    orgId: { type: 'string', description: 'Sesión a leer. Se puede omitir si hay una sola habilitada.' },
}
const TIPO = {
    tipo: {
        type: 'string',
        enum: ['privados', 'grupos', 'todos'],
        description: 'Qué chats incluir. Por defecto solo los privados.',
    },
}
const SOLO_LECTURA = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }

const HERRAMIENTAS = [
    {
        name: 'listar_chats',
        title: 'Listar chats recientes',
        description:
            'Lista los chats con actividad reciente, del más reciente al más viejo, con el último mensaje de cada uno. ' +
            'Solo lectura: no marca nada como leído. El bot guarda los mensajes de los últimos 7 días.',
        inputSchema: {
            type: 'object',
            properties: {
                ...SESION,
                horas: { type: 'integer', minimum: 1, maximum: 168, description: 'Ventana hacia atrás, en horas (default 72).' },
                limite: { type: 'integer', minimum: 1, maximum: 200, description: 'Máximo de chats (default 30).' },
                ...TIPO,
            },
            additionalProperties: false,
        },
        annotations: { title: 'Listar chats recientes', ...SOLO_LECTURA },
        run: (a) => listarChats({ orgId: a.orgId, horas: a.horas, limite: a.limite, tipo: a.tipo }),
    },
    {
        name: 'leer_chat',
        title: 'Leer un chat',
        description:
            'Devuelve los últimos mensajes de un chat en orden cronológico, con quién escribió y a qué hora. ' +
            'El chat se indica con el número con código de país (595981123456) o con el valor "chat" de listar_chats.',
        inputSchema: {
            type: 'object',
            properties: {
                ...SESION,
                chat: { type: 'string', description: 'Número con código de país o jid del chat.' },
                limite: { type: 'integer', minimum: 1, maximum: 300, description: 'Cantidad de mensajes (default 50).' },
                antesDe: { type: 'string', description: 'Fecha ISO opcional: trae los mensajes anteriores a ese momento.' },
            },
            required: ['chat'],
            additionalProperties: false,
        },
        annotations: { title: 'Leer un chat', ...SOLO_LECTURA },
        run: (a) => leerChat({ orgId: a.orgId, chat: a.chat, limite: a.limite, antesDe: a.antesDe }),
    },
    {
        name: 'buscar_mensajes',
        title: 'Buscar mensajes',
        description:
            'Busca mensajes por palabra (sin distinguir acentos ni mayúsculas) y/o por contacto (nombre o parte del número). ' +
            'Devuelve los más recientes primero.',
        inputSchema: {
            type: 'object',
            properties: {
                ...SESION,
                texto: { type: 'string', description: 'Palabra o frase a buscar en el texto del mensaje.' },
                contacto: { type: 'string', description: 'Nombre del contacto o parte de su número.' },
                horas: { type: 'integer', minimum: 1, maximum: 168, description: 'Ventana hacia atrás, en horas (default 168).' },
                limite: { type: 'integer', minimum: 1, maximum: 200, description: 'Máximo de resultados (default 50).' },
                ...TIPO,
            },
            additionalProperties: false,
        },
        annotations: { title: 'Buscar mensajes', ...SOLO_LECTURA },
        run: (a) => buscarMensajes(a),
    },
]

const INSTRUCCIONES =
    'Acceso de solo lectura a los chats de WhatsApp guardados por el bot (últimos 7 días). ' +
    'Ninguna herramienta envía mensajes, marca como leído ni cambia nada. ' +
    'Empezá con listar_chats y abrí con leer_chat los que te interesen. Las horas van en la zona indicada en cada respuesta.'

function respuesta(id, result) {
    return { jsonrpc: '2.0', id, result }
}

function error(id, code, message) {
    return { jsonrpc: '2.0', id: id ?? null, error: { code, message } }
}

/**
 * Atiende un mensaje JSON-RPC. Devuelve la respuesta, o `null` si era una notificación o una respuesta
 * (no llevan contestación).
 */
export function atenderMensaje(msg) {
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') return error(null, -32600, 'Invalid Request')
    const esNotificacion = !Object.prototype.hasOwnProperty.call(msg, 'id')
    if (typeof msg.method !== 'string') return esNotificacion ? null : error(msg.id, -32600, 'Invalid Request')
    if (esNotificacion) return null

    const { id, method, params = {} } = msg
    switch (method) {
        case 'initialize': {
            const pedida = params?.protocolVersion
            const version = VERSIONES_PROTOCOLO.includes(pedida) ? pedida : VERSIONES_PROTOCOLO[1]
            return respuesta(id, {
                protocolVersion: version,
                capabilities: { tools: { listChanged: false } },
                serverInfo: { name: NOMBRE, title: 'WhatsApp (solo lectura)', version: VERSION },
                instructions: INSTRUCCIONES,
            })
        }
        case 'ping':
            return respuesta(id, {})
        case 'tools/list':
            return respuesta(id, {
                tools: HERRAMIENTAS.map(({ run, ...h }) => h),
            })
        case 'tools/call': {
            const h = HERRAMIENTAS.find((x) => x.name === params?.name)
            if (!h) return error(id, -32602, `Herramienta desconocida: ${params?.name}`)
            const args = params?.arguments && typeof params.arguments === 'object' ? params.arguments : {}
            try {
                const datos = h.run(args)
                return respuesta(id, { content: [{ type: 'text', text: JSON.stringify(datos, null, 1) }], isError: false })
            } catch (e) {
                if (e instanceof ErrorHerramienta) {
                    return respuesta(id, { content: [{ type: 'text', text: e.message }], isError: true })
                }
                console.error(`[mcp] ${h.name}: ${e?.message ?? e}`)
                return respuesta(id, { content: [{ type: 'text', text: 'Error interno al leer la base.' }], isError: true })
            }
        }
        case 'resources/list':
            return respuesta(id, { resources: [] })
        case 'prompts/list':
            return respuesta(id, { prompts: [] })
        default:
            return error(id, -32601, `Method not found: ${method}`)
    }
}

function tokenDelPedido(req) {
    const auth = req.headers.authorization
    if (typeof auth === 'string' && auth.startsWith('Bearer ')) return auth.slice(7).trim()
    return req.params?.token ?? null
}

/**
 * Monta `POST /mcp` y `POST /mcp/:token`. Sin MCP_TOKEN o sin MCP_ORG_IDS responde 404, como si no existiera.
 * La ruta con token nunca se loguea (en el bot no hay logger de pedidos; no agregar uno que la escriba).
 */
export function montarMcp(app) {
    const manejar = (req, res) => {
        if (!mcpHabilitado()) return res.status(404).json({ error: 'Not found' })
        // Un 401 cuenta para el bloqueo por IP (lib/rate-limit.js, montado antes en index.js).
        if (!tokenValido(tokenDelPedido(req))) return res.status(401).json({ error: 'Unauthorized' })
        // Recién con el token bueno: un pedido sin token no gasta el cupo.
        if (!pasaLimite('mcp', 'mcp', res)) return
        res.set('Cache-Control', 'no-store')

        if (req.method !== 'POST') {
            // Sin SSE: el servidor no manda nada por su cuenta.
            return res.status(405).set('Allow', 'POST').json({ error: 'Method not allowed' })
        }

        const body = req.body
        if (Array.isArray(body)) {
            const respuestas = body.map(atenderMensaje).filter(Boolean)
            return respuestas.length ? res.status(200).json(respuestas) : res.status(202).end()
        }
        const r = atenderMensaje(body)
        return r ? res.status(200).json(r) : res.status(202).end()
    }
    app.all('/mcp', manejar)
    app.all('/mcp/:token', manejar)
}
