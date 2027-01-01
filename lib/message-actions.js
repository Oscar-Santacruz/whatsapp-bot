import { isLidUser, isPnUser, jidNormalizedUser, normalizeMessageContent, proto } from '@whiskeysockets/baileys'
import { getStoredCandidates, getStoredMessage } from './store.js'
import { resolvePn } from './lid.js'

/**
 * Acciones sobre un mensaje que ya existe (POST /message-action): reaccionar, editar, borrar y reenviar.
 *
 * Quien llama conoce el chat y el id de WhatsApp del mensaje, no su key. La key exacta (jid con el que
 * llegó, `fromMe` y participante) sale del store, que guarda 7 días: con otro jid WhatsApp acepta el envío
 * y no pasa nada en los teléfonos.
 */

/** Lo que se puede reenviar. Un mensaje de grupo trae además claves de cifrado que no van a otro chat. */
const REENVIABLES = [
    'conversation',
    'extendedTextMessage',
    'imageMessage',
    'videoMessage',
    'audioMessage',
    'documentMessage',
    'stickerMessage',
    'locationMessage',
    'contactMessage',
    'contactsArrayMessage',
]

/** Lo que se puede editar: un texto. La edición de un pie de foto lleva otra forma y no está hecha. */
const EDITABLES = ['conversation', 'extendedTextMessage']

const VER_UNA_VEZ = ['viewOnceMessage', 'viewOnceMessageV2', 'viewOnceMessageV2Extension']

/**
 * El jid de teléfono de un chat privado, también si vino como `@lid` y el store de Baileys lo conoce, o
 * null. Nuestro propio número no cuenta: un eco propio puede dejarlo anotado como el de la otra persona
 * (ver `altIsSelf` en lib/lid.js) y dos chats distintos parecerían el mismo.
 */
async function telefonoDe(sock, jid) {
    if (isPnUser(jid)) return jid
    const pn = await resolvePn(sock, jid)
    return pn && pn !== jidNormalizedUser(sock?.user?.id) ? pn : null
}

/**
 * El mensaje `messageId` del chat `jid`, o undefined si no está guardado o es de otro chat. En un privado
 * el chat se puede conocer por su número y el mensaje haber llegado con el `@lid`, o al revés: se compara
 * también por teléfono (store local, sin red). `phoneJid` es el número del chat según quien llama: solo se
 * usa con un `@lid` del que acá no se sabe el número. Con `own`, si el id se repite gana el propio.
 */
export async function findChatMessage(sock, orgId, { jid, phoneJid = null, messageId, own = false }) {
    const esGrupo = jid.endsWith('@g.us')
    const delChat = new Set([jid])
    if (!esGrupo) {
        const pn = (await telefonoDe(sock, jid)) ?? (isLidUser(jid) ? phoneJid : null)
        if (pn) delChat.add(pn)
    }

    const candidatos = getStoredCandidates(orgId, messageId)
    if (own) candidatos.sort((a, b) => Number(b.key.fromMe) - Number(a.key.fromMe))
    for (const c of candidatos) {
        let coincide = delChat.has(c.key.remoteJid)
        if (!coincide && !esGrupo && !c.key.remoteJid.endsWith('@g.us')) {
            coincide = (c.altJid != null && delChat.has(c.altJid)) ||
                delChat.has(await telefonoDe(sock, c.key.remoteJid))
        }
        // Sin participante la key de un mensaje ajeno de grupo no identifica al mensaje.
        if (!coincide || (esGrupo && !c.key.fromMe && !c.key.participant)) continue
        try {
            return { key: c.key, message: JSON.parse(c.messageJson) }
        } catch {
            return undefined
        }
    }
    return undefined
}

export const getActionMessage = (orgId, key) => getStoredMessage(orgId, key.remoteJid, key.id, key.fromMe)

const contenidoDe = (message) => normalizeMessageContent(message) ?? {}

export const isEditable = (message) => EDITABLES.some((k) => contenidoDe(message)[k] != null)

/**
 * El contenido para `sendMessage(jid, { forward })`, o null si es de un tipo que no se reenvía. El store lo
 * guarda como JSON (bytes en base64, enums por nombre): `fromObject` lo devuelve a la forma de Baileys.
 */
export function contentToForward(message) {
    // Un mensaje de ver una vez no se reenvía: quien lo mandó eligió que no quede.
    // El aviso puede venir adentro de otro envoltorio (un chat con mensajes que se borran solos).
    for (let m = message, i = 0; m && i < 5; i++) {
        if (VER_UNA_VEZ.some((k) => m[k] != null)) return null
        m = Object.values(m).find((v) => v && typeof v === 'object' && v.message)?.message
    }
    const contenido = contenidoDe(message)
    const tipo = REENVIABLES.find((k) => contenido[k] != null)
    if (!tipo || contenido[tipo].viewOnce) return null
    return proto.Message.fromObject({ [tipo]: contenido[tipo] })
}
