// MCP de solo lectura: títulos de grupo cuando la lista entera de grupos falla o tarda, y fotos de álbumes.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'bot-mcp-grupos-'))
process.env.MCP_TOKEN = 'token-de-prueba'
process.env.MCP_ORG_IDS = 'personal,lenta'
process.env.PRIVATE_ORG_IDS = 'personal,lenta'

const { saveMessage } = await import('../lib/store.js')
const { atenderMensaje, setProveedorSesion, resumirMensaje } = await import('../lib/mcp.js')
const { nombreGuardado } = await import('../lib/nombres.js')
const { __setDepsAdjuntosParaTests } = await import('../lib/mcp-adjuntos.js')

const ahora = Math.floor(Date.now() / 1000)
const G1 = '120363000000000011@g.us'
const G2 = '120363000000000012@g.us'
const PNG_1PX = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='

for (const [org, g, id] of [['personal', G1, 'X1'], ['lenta', G2, 'X2']]) {
    saveMessage(org, {
        key: { remoteJid: g, id, fromMe: false, participant: '595981000009@s.whatsapp.net' },
        messageTimestamp: ahora - 60,
        message: { conversation: 'hola grupo' },
    })
}
// Álbum: el mensaje padre y una foto que llega envuelta en associatedChildMessage.
saveMessage('personal', {
    key: { remoteJid: '595981000009@s.whatsapp.net', id: 'AL0', fromMe: false },
    messageTimestamp: ahora - 30,
    message: { albumMessage: { expectedImageCount: 2 } },
})
saveMessage('personal', {
    key: { remoteJid: '595981000009@s.whatsapp.net', id: 'AL1', fromMe: false },
    messageTimestamp: ahora - 29,
    message: { associatedChildMessage: { message: { imageMessage: { mimetype: 'image/jpeg', caption: 'foto 1', fileLength: '70' } } } },
})

let resolverLenta
const sesiones = {
    // La lista entera falla; cada grupo por separado responde.
    personal: {
        isConnected: true,
        sock: {
            groupFetchAllParticipating: async () => {
                throw new Error('rate-overlimit')
            },
            groupMetadata: async (jid) => ({ id: jid, subject: 'Grupo por separado', participants: [] }),
        },
    },
    // La lista entera tarda más que el tope y llega después.
    lenta: {
        isConnected: true,
        sock: {
            groupFetchAllParticipating: () => new Promise((r) => (resolverLenta = r)),
            groupMetadata: async () => {
                throw new Error('timeout')
            },
        },
    },
}
setProveedorSesion((org) => sesiones[org])

async function llamar(name, args) {
    const r = await atenderMensaje({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
    return r.result
}
const datos = (r) => JSON.parse(r.content[0].text)

test('si la lista de grupos falla, el título sale de groupMetadata del grupo', async () => {
    const { chats } = datos(await llamar('listar_chats', { orgId: 'personal', tipo: 'grupos' }))
    assert.equal(chats[0].nombre, 'Grupo por separado')
    assert.equal(nombreGuardado('personal', G1).name, 'Grupo por separado')
})

test('si la lista de grupos tarda, la respuesta se guarda cuando llega', { timeout: 20000 }, async () => {
    const { chats } = datos(await llamar('listar_chats', { orgId: 'lenta', tipo: 'grupos' }))
    assert.equal(chats[0].nombre, null)
    resolverLenta({ [G2]: { id: G2, subject: 'Llegó tarde', participants: [] } })
    await new Promise((r) => setImmediate(r))
    assert.equal(nombreGuardado('lenta', G2).name, 'Llegó tarde')
    const otra = datos(await llamar('listar_chats', { orgId: 'lenta', tipo: 'grupos' }))
    assert.equal(otra.chats[0].nombre, 'Llegó tarde')
})

test('álbumes: el padre dice cuántas fotos y cada foto se ve como imagen', async () => {
    assert.deepEqual(resumirMensaje({ albumMessage: { expectedImageCount: 2, expectedVideoCount: 1 } }), { tipo: 'álbum', texto: '2 fotos y 1 video' })
    const chat = datos(await llamar('leer_chat', { orgId: 'personal', chat: '595981000009' }))
    const foto = chat.mensajes.find((m) => m.id === 'AL1')
    assert.equal(foto.tipo, 'imagen')
    assert.equal(foto.texto, 'foto 1')
    assert.equal(foto.adjunto.mimeType, 'image/jpeg')
    __setDepsAdjuntosParaTests({ descargar: async () => Buffer.from(PNG_1PX, 'base64') })
    try {
        const r = await llamar('ver_adjunto', { orgId: 'personal', id: 'AL1' })
        assert.equal(r.content[1].type, 'image')
    } finally {
        __setDepsAdjuntosParaTests()
    }
})
