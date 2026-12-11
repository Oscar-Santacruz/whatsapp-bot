// Sesión privada (PRIVATE_ORG_IDS): lo que llega por el socket queda en message_store y no sale a ningún
// webhook, ni en vivo ni por el history sync del vínculo. Baileys va con un socket falso.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'bot-private-'))
process.env.PRIVATE_ORG_IDS = 'personal'
process.env.ORG_INBOUND_WEBHOOK_URL = 'https://flota.invalid/webhook'
process.env.ORG_INBOUND_WEBHOOK_SECRET = 'x'
process.env.SUPABASE_URL = 'https://supabase.invalid'
process.env.SUPABASE_SERVICE_ROLE_KEY = 'x'

const pedidos = []
globalThis.fetch = async (url) => {
    pedidos.push(String(url))
    return new Response('{}', { status: 200 })
}

const { db } = await import('../lib/db.js')
const wa = await import('../lib/whatsapp.js')

wa.setBaileysForTest({
    fetchLatestWaWebVersion: async () => ({ version: [2, 3000, 0], isLatest: true }),
    fetchLatestBaileysVersion: async () => ({ version: [2, 3000, 0], isLatest: true }),
    useMultiFileAuthState: async () => ({ state: {}, saveCreds: async () => {} }),
    makeWASocket: () => ({ ev: new EventEmitter(), user: { id: '595981000000:1@s.whatsapp.net' }, end: () => {} }),
})

const espera = (ms) => new Promise((r) => setTimeout(r, ms))
const ahora = Math.floor(Date.now() / 1000)

test('una sesión privada guarda lo que recibe y no llama a ningún webhook', async () => {
    const sock = await wa.connectToWhatsApp('personal')
    sock.ev.emit('connection.update', { connection: 'open' })
    pedidos.length = 0

    sock.ev.emit('messages.upsert', {
        type: 'notify',
        messages: [{
            key: { remoteJid: '595981111111@s.whatsapp.net', id: 'LIVE1', fromMe: false },
            pushName: 'Cliente',
            messageTimestamp: ahora,
            message: { conversation: 'tengo un reclamo' },
        }],
    })
    sock.ev.emit('messaging-history.set', {
        contacts: [],
        messages: [{
            key: { remoteJid: '595982222222@s.whatsapp.net', id: 'HIST1', fromMe: false },
            messageTimestamp: ahora - 3600,
            message: { conversation: 'de ayer' },
        }],
    })
    // Lo que tarda una org común en mandar al webhook (la foto de perfil espera hasta 2,5 s).
    await espera(3000)

    const ids = db.prepare(`SELECT message_id, push_name, sent_at FROM message_store WHERE org_id = 'personal' ORDER BY message_id`).all()
    assert.deepEqual(ids.map((r) => r.message_id), ['HIST1', 'LIVE1'])
    assert.equal(ids[1].push_name, 'Cliente')
    assert.equal(ids[1].sent_at, ahora * 1000)
    assert.deepEqual(pedidos, [])
})
