// Reaccionar, editar y reenviar un mensaje que ya existe (POST /message-action) y mandar un contacto.
//
// Corre con `npm test`.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { generateWAMessageContent, proto } from '@whiskeysockets/baileys'

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'bot-acciones-'))
process.env.SEND_DELAY_MIN_MS = '0'
process.env.SEND_DELAY_MAX_MS = '0'

const { db } = await import('../lib/db.js')
const { saveMessage, getStoredMessage } = await import('../lib/store.js')
const { contentToForward, findChatMessage, isEditable } = await import('../lib/message-actions.js')
const { enqueueMessageAction, enqueueContact, enqueueText, handleServerRejection, setSocketProvider, vcardDe } = await import('../lib/queue.js')
const { importSessionData } = await import('../lib/session-transfer.js')
const { setOrgSettings } = await import('../lib/db.js')

const GRUPO = '120363000000000000@g.us'
const NUMERO = '595981123456@s.whatsapp.net'
const LID = '107009177338054@lid'

const llamadas = []
// 888@lid y 777@lid quedaron anotados con nuestro propio número, como puede pasar con un eco propio.
const NUMEROS = { [LID]: '595981123456:0@s.whatsapp.net', '888@lid': '595971000000:0@s.whatsapp.net', '777@lid': '595971000000:0@s.whatsapp.net' }
const sock = {
    user: { id: '595971000000:12@s.whatsapp.net' },
    signalRepository: { lidMapping: { getPNForLID: async (lid) => NUMEROS[lid] ?? null } },
    presenceSubscribe: async () => {},
    sendPresenceUpdate: async () => {},
    onWhatsApp: async (jid) => [{ exists: true, jid }],
    sendMessage: async (jid, content) => {
        llamadas.push({ jid, content })
        return { key: { remoteJid: jid, id: `SALIO${llamadas.length}`, fromMe: true }, message: { conversation: 'x' } }
    },
}
setSocketProvider(() => ({ isConnected: true, sock }))

const fila = (id) => db.prepare(`SELECT status, error FROM outgoing_queue WHERE id = ?`).get(id)
async function termina(id) {
    for (let i = 0; i < 400 && !['sent', 'failed'].includes(fila(id).status); i++) await new Promise((r) => setTimeout(r, 50))
    return fila(id)
}
const buscar = (jid, messageId, phoneJid = null, org = 'org') => findChatMessage(sock, org, { jid, messageId, phoneJid })

test('encuentra el mensaje por el @lid o por el número del mismo chat, con la key original', async () => {
    saveMessage('org', { key: { remoteJid: LID, id: 'A1', fromMe: false }, message: { conversation: 'hola' } })
    const key = { remoteJid: LID, id: 'A1', fromMe: false }
    assert.deepEqual((await buscar(LID, 'A1')).key, key)
    assert.deepEqual((await buscar(NUMERO, 'A1')).key, key)
    // El store de Baileys no conoce este @lid: el número lo aporta quien llama.
    saveMessage('org', { key: { remoteJid: NUMERO, id: 'A2', fromMe: true }, message: { conversation: 'chau' } })
    assert.equal(await buscar('999@lid', 'A2'), undefined)
    assert.equal((await buscar('999@lid', 'A2', NUMERO)).key.remoteJid, NUMERO)
    // Si el chat ya se sabe cuál es, un número que no coincide no lo cambia.
    assert.equal(await buscar('595991000000@s.whatsapp.net', 'A2', NUMERO), undefined)
})

test('no toma un mensaje de otro chat, de otra sesión, ni de un grupo sin participante', async () => {
    saveMessage('org', { key: { remoteJid: '595991000000@s.whatsapp.net', id: 'B1', fromMe: false }, message: { conversation: 'ajeno' } })
    assert.equal(await buscar(NUMERO, 'B1'), undefined)
    assert.equal(await buscar(NUMERO, 'A1', null, 'otra'), undefined)
    saveMessage('org', { key: { remoteJid: GRUPO, id: 'B2', fromMe: false }, message: { conversation: 'viejo' } })
    assert.equal(await buscar(GRUPO, 'B2'), undefined)
    saveMessage('org', { key: { remoteJid: GRUPO, id: 'B3', fromMe: false, participant: LID }, message: { conversation: 'de grupo' } })
    assert.equal(await buscar(NUMERO, 'B3'), undefined)
    assert.equal((await buscar(GRUPO, 'B3')).key.participant, LID)
})

test('el eco propio con nuestro número como alternativo no hace pasar un chat por otro', async () => {
    saveMessage('org', { key: { remoteJid: '888@lid', remoteJidAlt: NUMERO, id: 'C1', fromMe: true }, message: { conversation: 'x' } })
    assert.equal(await buscar(NUMERO, 'C1'), undefined)
    assert.equal(await buscar('777@lid', 'C1'), undefined)
})

test('la key de un mensaje propio de grupo no lleva participante', async () => {
    saveMessage('org', { key: { remoteJid: GRUPO, id: 'G1', fromMe: true }, participant: sock.user.id, message: { conversation: 'x' } })
    assert.deepEqual((await buscar(GRUPO, 'G1')).key, { remoteJid: GRUPO, id: 'G1', fromMe: true })
})

test('para editar o borrar, un id repetido por el contacto no tapa al propio', async () => {
    saveMessage('org', { key: { remoteJid: NUMERO, id: 'R1', fromMe: true }, message: { conversation: 'nuestro' } })
    saveMessage('org', { key: { remoteJid: NUMERO, id: 'R1', fromMe: false }, message: { conversation: 'suyo' } })
    assert.equal((await findChatMessage(sock, 'org', { jid: NUMERO, messageId: 'R1', own: true })).key.fromMe, true)
})

test('con la cita obligatoria, si no se puede citar no sale', async () => {
    llamadas.length = 0
    const con = enqueueText({ orgId: 'org', phone: NUMERO, message: 'sí, ese', quotedMessageId: 'NO-ESTA', metadata: { quoteRequired: true } })
    assert.equal((await termina(con)).status, 'failed')
    assert.deepEqual(llamadas, [])
    assert.equal((await termina(enqueueText({ orgId: 'org', phone: NUMERO, message: 'hola', quotedMessageId: 'NO-ESTA' }))).status, 'sent')
})

test('una edición rechazada en un grupo no se reenvía', async () => {
    setOrgSettings('org', { reenviarRechazos: true })
    const key = { remoteJid: GRUPO, id: 'G1', fromMe: true }
    const id = enqueueMessageAction({ orgId: 'org', kind: 'edit', phone: GRUPO, key, value: 'precio 100' })
    await termina(id)
    const salio = db.prepare(`SELECT sent_message_id AS s FROM outgoing_queue WHERE id = ?`).get(id).s
    assert.equal((await handleServerRejection('org', sock, { remoteJid: GRUPO, id: salio, code: 479 })).action, 'failed')
})

test('una sesión que se muda lleva también estos envíos', () => {
    const fila = (sourceId, kind) => ({ sourceId, phone: NUMERO, kind, message: '{}', created_at: Date.now() })
    const r = importSessionData('mudada', { orgId: 'mudada', queue: ['text', 'contact', 'react', 'edit', 'forward'].map((k, i) => fila(i + 1, k)) })
    assert.equal(r.queued, 5, JSON.stringify(r))
})

test('reacciona y edita en el chat exacto, y lo editado se guarda', async () => {
    const key = { remoteJid: NUMERO, id: 'A2', fromMe: true }
    llamadas.length = 0
    assert.equal((await termina(enqueueMessageAction({ orgId: 'org', kind: 'react', phone: NUMERO, key, value: '👍' }))).status, 'sent')
    assert.equal((await termina(enqueueMessageAction({ orgId: 'org', kind: 'edit', phone: NUMERO, key, value: 'chau!' }))).status, 'sent')
    assert.deepEqual(llamadas, [
        { jid: NUMERO, content: { react: { text: '👍', key } } },
        { jid: NUMERO, content: { text: 'chau!', edit: key } },
    ])
    assert.deepEqual(getStoredMessage('org', NUMERO, 'A2', true), { conversation: 'chau!' })
})

test('reenvía solo el contenido visible, con los bytes del archivo enteros', async () => {
    const mediaKey = Buffer.from('0123456789abcdef0123456789abcdef')
    saveMessage('org', {
        key: { remoteJid: GRUPO, id: 'D1', fromMe: false, participant: LID },
        message: proto.Message.fromObject({
            senderKeyDistributionMessage: { groupId: GRUPO, axolotlSenderKeyDistributionMessage: Buffer.from('secreto') },
            imageMessage: { url: 'https://mmg.whatsapp.net/x', mimetype: 'image/jpeg', caption: 'foto', mediaKey, fileLength: 1234 },
        }),
    })
    llamadas.length = 0
    const key = { remoteJid: GRUPO, id: 'D1', fromMe: false, participant: LID }
    assert.equal((await termina(enqueueMessageAction({ orgId: 'org', kind: 'forward', phone: '595991000000', key }))).status, 'sent')
    assert.equal(llamadas[0].jid, '595991000000@s.whatsapp.net')

    // Con el armador real de Baileys: es lo que va a salir.
    const sale = await generateWAMessageContent(llamadas[0].content, {})
    // Baileys le agrega `messageContextInfo`; lo del grupo no viaja.
    assert.deepEqual(Object.keys(sale.toJSON()).filter((k) => k !== 'messageContextInfo'), ['imageMessage'])
    assert.deepEqual(Buffer.from(sale.imageMessage.mediaKey), mediaKey)
    assert.equal(sale.imageMessage.caption, 'foto')
    assert.equal(sale.imageMessage.contextInfo.isForwarded, true)
})

test('no reenvía un mensaje de ver una vez, uno de un tipo desconocido ni uno que ya no está', async () => {
    assert.equal(contentToForward({ viewOnceMessageV2: { message: { imageMessage: { url: 'x' } } } }), null)
    assert.equal(contentToForward({ imageMessage: { url: 'x', viewOnce: true } }), null)
    assert.equal(contentToForward({ ephemeralMessage: { message: { viewOnceMessageV2: { message: { imageMessage: { url: 'x' } } } } } }), null)
    assert.equal(contentToForward({ pollUpdateMessage: {} }), null)
    const r = await termina(enqueueMessageAction({ orgId: 'org', kind: 'forward', phone: NUMERO, key: { remoteJid: NUMERO, id: 'NO', fromMe: true } }))
    assert.equal(r.status, 'failed')
})

test('solo se edita un texto', () => {
    assert.equal(isEditable({ extendedTextMessage: { text: 'a' } }), true)
    assert.equal(isEditable({ ephemeralMessage: { message: { conversation: 'a' } } }), true)
    assert.equal(isEditable({ imageMessage: { caption: 'a' } }), false)
})

test('el nombre de un contacto no puede agregar campos a la tarjeta', async () => {
    const vcard = vcardDe({ name: 'Taller; Luis,\nTEL:+1', phone: '+595 981 123-456' })
    assert.equal(vcard.split('\n').length, 6)
    assert.match(vcard, /^FN:Taller\\; Luis\\, TEL:\+1$/m)
    assert.match(vcard, /waid=595981123456:\+595981123456/)

    llamadas.length = 0
    assert.equal((await termina(enqueueContact({ orgId: 'org', phone: NUMERO, name: 'Luis', contactPhone: '595981123456' }))).status, 'sent')
    const sale = await generateWAMessageContent(llamadas[0].content, {})
    assert.equal(sale.contactMessage.displayName, 'Luis')
})
