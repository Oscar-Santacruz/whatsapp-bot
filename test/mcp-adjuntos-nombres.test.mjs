// MCP de solo lectura: nombres de chats @lid y de grupos (lib/nombres.js) y adjuntos (lib/mcp-adjuntos.js).
//
// La descarga del CDN de WhatsApp y el servicio de transcripción se reemplazan: los tests no salen a la red.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'bot-mcp-adj-'))
process.env.MCP_TOKEN = 'token-de-prueba'
process.env.MCP_ORG_IDS = 'personal'
process.env.PRIVATE_ORG_IDS = 'personal'
delete process.env.TRANSCRIPCION_API_URL
delete process.env.TRANSCRIPCION_API_KEY

const { saveMessage } = await import('../lib/store.js')
const { saveContacts } = await import('../lib/contacts.js')
const { atenderMensaje, setProveedorSesion } = await import('../lib/mcp.js')
const { guardarContactos, guardarChats, guardarGrupos, guardarLids, nombreGuardado, guardaNombres } = await import('../lib/nombres.js')
const { __setDepsAdjuntosParaTests } = await import('../lib/mcp-adjuntos.js')

const ahora = Math.floor(Date.now() / 1000)
const LID_ANA = '111111111111111@lid'
const PN_ANA = '595981000001@s.whatsapp.net'
const LID_BETO = '222222222222222@lid'
const PN_BETO = '595981000002@s.whatsapp.net'
const GRUPO = '120363000000000001@g.us'
const PNG_1PX = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='

// Chat que llegó solo como @lid (sin remoteJidAlt), como en el history sync.
saveMessage('personal', {
    key: { remoteJid: LID_ANA, id: 'M1', fromMe: false },
    messageTimestamp: ahora - 500,
    message: { conversation: 'hola, te mando la foto' },
})
saveMessage('personal', {
    key: { remoteJid: LID_ANA, id: 'M2', fromMe: false },
    messageTimestamp: ahora - 400,
    message: { imageMessage: { mimetype: 'image/png', caption: 'el comprobante', fileLength: '70', mediaKey: 'AQID', jpegThumbnail: PNG_1PX } },
})
saveMessage('personal', {
    key: { remoteJid: LID_ANA, id: 'M3', fromMe: false },
    messageTimestamp: ahora - 300,
    message: { audioMessage: { mimetype: 'audio/ogg; codecs=opus', seconds: 7, ptt: true, fileLength: '9000' } },
})
saveMessage('personal', {
    key: { remoteJid: LID_ANA, id: 'M4', fromMe: false },
    messageTimestamp: ahora - 200,
    message: { videoMessage: { mimetype: 'video/mp4', seconds: 30, fileLength: '9000000', jpegThumbnail: PNG_1PX } },
})
saveMessage('personal', {
    key: { remoteJid: LID_ANA, id: 'M5', fromMe: false },
    messageTimestamp: ahora - 150,
    message: { documentMessage: { mimetype: 'text/csv', fileName: 'cobros.csv', fileLength: '30' } },
})
saveMessage('personal', {
    key: { remoteJid: LID_ANA, id: 'M6', fromMe: false },
    messageTimestamp: ahora - 100,
    message: { documentMessage: { mimetype: 'application/pdf', fileName: 'contrato.pdf', fileLength: '50000', pageCount: 3 } },
})
// Grupo sin título guardado; escribe un participante que llega como @lid.
saveMessage('personal', {
    key: { remoteJid: GRUPO, id: 'G1', fromMe: false, participant: LID_BETO },
    messageTimestamp: ahora - 50,
    message: { conversation: 'reunión mañana' },
})

// La agenda tiene el nombre de Ana por su número (así la llena saveContacts).
saveContacts('personal', [{ id: LID_ANA, phoneNumber: PN_ANA, name: 'Ana Agenda' }])

// Socket falso: el store local de Baileys sabe el número de Ana; la lista de grupos trae el título.
let consultasGrupos = 0
const sockFalso = {
    signalRepository: {
        lidMapping: {
            getPNForLID: async (lid) => (lid === LID_ANA ? '595981000001:0@s.whatsapp.net' : null),
        },
    },
    groupFetchAllParticipating: async () => {
        consultasGrupos++
        return {
            [GRUPO]: {
                id: GRUPO,
                subject: 'Choferes Norte',
                desc: 'Avisos de la flota',
                participants: [
                    { id: LID_BETO, phoneNumber: PN_BETO, admin: 'superadmin' },
                    { id: PN_ANA, admin: null },
                ],
            },
        }
    },
    profilePictureUrl: async () => {
        const e = new Error('item-not-found')
        e.output = { statusCode: 404 }
        throw e
    },
}
setProveedorSesion((orgId) => (orgId === 'personal' ? { isConnected: true, sock: sockFalso } : undefined))

async function llamar(name, args) {
    const r = await atenderMensaje({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
    return r.result
}
const datos = (r) => JSON.parse(r.content[0].text)

test('nombres: solo se guardan para sesiones del MCP o privadas', () => {
    assert.equal(guardaNombres('personal'), true)
    assert.equal(guardaNombres('flota'), false)
    assert.equal(guardarContactos('flota', [{ id: LID_BETO, name: 'X' }]), 0)
    assert.equal(nombreGuardado('flota', LID_BETO), null)
})

test('nombres: contactos @lid, chats del history sync, grupos y pares lid→número', () => {
    guardarContactos('personal', [{ id: LID_BETO, notify: 'Beto' }])
    guardarLids('personal', [{ lid: LID_BETO, pn: '595981000002:3@s.whatsapp.net' }])
    assert.deepEqual(nombreGuardado('personal', LID_BETO), { name: null, notify: 'Beto', pn: PN_BETO })
    guardarChats('personal', [{ id: '120363000000000002@g.us', name: 'Familia' }, { id: 'x@broadcast', name: 'no' }])
    assert.equal(nombreGuardado('personal', '120363000000000002@g.us').name, 'Familia')
    guardarGrupos('personal', [{ id: '120363000000000003@g.us', subject: 'Trabajo' }, { id: LID_BETO, subject: 'no es grupo' }])
    assert.equal(nombreGuardado('personal', '120363000000000003@g.us').name, 'Trabajo')
    assert.equal(nombreGuardado('personal', LID_BETO).name, null)
})

test('listar_chats: el @lid sale con número y nombre de agenda, el grupo con su título', async () => {
    const { chats } = datos(await llamar('listar_chats', { tipo: 'todos' }))
    const ana = chats.find((c) => c.numero === '595981000001')
    assert.ok(ana, 'el chat de Ana se junta bajo su número')
    assert.equal(ana.chat, PN_ANA)
    assert.equal(ana.nombre, 'Ana Agenda')
    const grupo = chats.find((c) => c.grupo)
    assert.equal(grupo.nombre, 'Choferes Norte')
    assert.equal(consultasGrupos, 1)
    // La segunda vez sale de la tabla, sin volver a preguntar.
    await llamar('listar_chats', { tipo: 'grupos' })
    assert.equal(consultasGrupos, 1)
})

test('leer_chat: por número encuentra los mensajes del @lid, con adjuntos y autor del grupo', async () => {
    const r = datos(await llamar('leer_chat', { chat: '595981000001' }))
    assert.equal(r.nombre, 'Ana Agenda')
    assert.deepEqual(r.mensajes.map((m) => m.id), ['M1', 'M2', 'M3', 'M4', 'M5', 'M6'])
    const foto = r.mensajes.find((m) => m.id === 'M2')
    assert.equal(foto.de, 'Ana Agenda')
    assert.deepEqual(foto.adjunto, { mimeType: 'image/png', bytes: 70 })
    assert.equal(r.mensajes.find((m) => m.id === 'M6').adjunto.paginas, 3)
    assert.match(r.nota, /ver_adjunto/)

    const g = datos(await llamar('leer_chat', { chat: GRUPO }))
    assert.equal(g.nombre, 'Choferes Norte')
    assert.equal(g.mensajes[0].de, 'Beto')
    assert.equal(g.mensajes[0].numeroAutor, '595981000002')
})

test('ver_adjunto: una foto vuelve como imagen MCP', async () => {
    const pedidos = []
    __setDepsAdjuntosParaTests({ descargar: async (message, max) => (pedidos.push(max), Buffer.from(PNG_1PX, 'base64')) })
    try {
        const r = await llamar('ver_adjunto', { id: 'M2' })
        assert.equal(r.isError, false)
        assert.equal(r.content[1].type, 'image')
        assert.equal(r.content[1].mimeType, 'image/png')
        assert.equal(r.content[1].data, PNG_1PX)
        assert.equal(JSON.parse(r.content[0].text).pie, 'el comprobante')
        assert.equal(pedidos.length, 1)
    } finally {
        __setDepsAdjuntosParaTests()
    }
})

test('ver_adjunto: si WhatsApp ya no tiene la foto, va la miniatura con el aviso', async () => {
    __setDepsAdjuntosParaTests({ descargar: async () => { throw new Error('Request failed with status code 410') } })
    try {
        const r = await llamar('ver_adjunto', { id: 'M2', chat: '595981000001' })
        assert.match(JSON.parse(r.content[0].text).nota, /ya no tiene el archivo/)
        assert.equal(r.content[1].type, 'image')
    } finally {
        __setDepsAdjuntosParaTests()
    }
})

test('ver_adjunto: un video no se baja, va la miniatura', async () => {
    __setDepsAdjuntosParaTests({ descargar: async () => assert.fail('no tiene que bajar el video') })
    try {
        const r = await llamar('ver_adjunto', { id: 'M4' })
        assert.equal(JSON.parse(r.content[0].text).tipo, 'video')
        assert.equal(r.content[1].type, 'image')
    } finally {
        __setDepsAdjuntosParaTests()
    }
})

test('ver_adjunto: documentos de texto se leen; un PDF que no se puede leer da los datos y el motivo', async () => {
    __setDepsAdjuntosParaTests({ descargar: async () => Buffer.from('movil,monto\nN2,47000\n') })
    try {
        const csv = await llamar('ver_adjunto', { id: 'M5' })
        assert.match(csv.content[1].text, /N2,47000/)
        // Lo que bajó no es un PDF: dice que no lo pudo leer y que se puede bajar entero.
        const pdf = await llamar('ver_adjunto', { id: 'M6' })
        const info = JSON.parse(pdf.content[0].text)
        assert.equal(info.nombreArchivo, 'contrato.pdf')
        assert.equal(info.paginas, 3)
        assert.match(info.nota, /No pude leer el contenido: no reconozco el formato.*descargar_adjunto/)
        assert.equal(pdf.content.length, 1)
    } finally {
        __setDepsAdjuntosParaTests()
    }
})

test('ver_adjunto: sin transcripción configurada no baja el audio', async () => {
    __setDepsAdjuntosParaTests({ descargar: async () => assert.fail('no tiene que bajar nada') })
    try {
        const r = await llamar('ver_adjunto', { id: 'M3' })
        assert.match(JSON.parse(r.content[0].text).nota, /no está configurada/)
    } finally {
        __setDepsAdjuntosParaTests()
    }
})

test('ver_adjunto: con transcripción configurada transcribe una vez y leer_chat la muestra', async () => {
    process.env.TRANSCRIPCION_API_URL = 'https://transcripcion.invalid/v1'
    process.env.TRANSCRIPCION_API_KEY = 'clave-de-prueba'
    let llamadas = 0
    __setDepsAdjuntosParaTests({
        descargar: async () => Buffer.from('ogg'),
        transcribir: async (buf, mime, nombre) => {
            llamadas++
            assert.equal(mime, 'audio/ogg')
            assert.equal(nombre, 'audio.ogg')
            return 'paso a las cinco a buscar el auto'
        },
    })
    try {
        const r = await llamar('ver_adjunto', { id: 'M3' })
        assert.equal(JSON.parse(r.content[0].text).transcripcion, 'paso a las cinco a buscar el auto')
        await llamar('ver_adjunto', { id: 'M3' })
        assert.equal(llamadas, 1, 'la segunda vez sale de lo guardado')
        const chat = datos(await llamar('leer_chat', { chat: '595981000001' }))
        assert.match(chat.mensajes.find((m) => m.id === 'M3').texto, /paso a las cinco/)
        const busq = datos(await llamar('buscar_mensajes', { texto: 'buscar el auto' }))
        assert.equal(busq.cantidad, 1)
    } finally {
        __setDepsAdjuntosParaTests()
        delete process.env.TRANSCRIPCION_API_URL
        delete process.env.TRANSCRIPCION_API_KEY
    }
})

test('ver_adjunto: un id que no existe o un mensaje sin adjunto', async () => {
    const r = await llamar('ver_adjunto', { id: 'NO-EXISTE' })
    assert.equal(r.isError, true)
    const t = await llamar('ver_adjunto', { id: 'M1' })
    assert.match(t.content[0].text, /no tiene un adjunto/)
})

test('sin sesión conectada los nombres salen de lo guardado y no se consulta a WhatsApp', async () => {
    setProveedorSesion(() => ({ isConnected: false, sock: sockFalso }))
    const antes = consultasGrupos
    try {
        const { chats } = datos(await llamar('listar_chats', { tipo: 'todos' }))
        assert.equal(chats.find((c) => c.grupo).nombre, 'Choferes Norte')
        assert.equal(consultasGrupos, antes)
    } finally {
        setProveedorSesion((orgId) => (orgId === 'personal' ? { isConnected: true, sock: sockFalso } : undefined))
    }
})

test('ver_contacto: un grupo trae título, descripción y participantes con nombre', async () => {
    const r = await llamar('ver_contacto', { chat: GRUPO })
    const g = JSON.parse(r.content[0].text)
    assert.equal(g.grupo, true)
    assert.equal(g.titulo, 'Choferes Norte')
    assert.equal(g.descripcion, 'Avisos de la flota')
    assert.equal(g.cantidadParticipantes, 2)
    assert.deepEqual(g.participantes, [
        { nombre: 'Ana Agenda', numero: '595981000001' },
        { nombre: 'Beto', numero: '595981000002', admin: 'creador' },
    ])
})

test('ver_contacto: una persona trae agenda, número, @lid y grupos en común; sin foto visible', async () => {
    const r = await llamar('ver_contacto', { chat: LID_ANA, conFoto: true })
    const p = JSON.parse(r.content[0].text)
    assert.equal(p.grupo, false)
    assert.equal(p.numero, '595981000001')
    assert.equal(p.lid, LID_ANA)
    assert.equal(p.nombreAgenda, 'Ana Agenda')
    assert.deepEqual(p.gruposEnComun, ['Choferes Norte'])
    assert.equal(r.content[1].text, 'Sin foto de perfil visible.')
})
