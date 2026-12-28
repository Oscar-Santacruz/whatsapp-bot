// La miniatura de una tarjeta con texto tiene que llegar a Baileys con las medidas del original.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'bot-preview-'))
process.env.SEND_DELAY_MIN_MS = '0'
process.env.SEND_DELAY_MAX_MS = '0'

const { db } = await import('../lib/db.js')
const { enqueueImage, setSocketProvider, purgeFinishedPayloads } = await import('../lib/queue.js')

const sent = new Map()
setSocketProvider(orgId => ({
    isConnected: true,
    sock: {
        presenceSubscribe: async () => {},
        sendPresenceUpdate: async () => {},
        async sendMessage(jid, content) {
            sent.set(orgId, content)
            return { key: { remoteJid: jid, id: orgId, fromMe: true }, message: { imageMessage: {} } }
        },
    },
}))

test('la vista previa acompaña solo a su imagen y se purga con el original', { timeout: 20000 }, async () => {
    const image = { phone: '120363000000000000@g.us', mimetype: 'image/png', file: 'cG5n', caption: 'Aviso' }
    // JPEG de 12 × 12, sin depender de un códec nativo para las pruebas de la cola.
    const jpeg = Buffer.from('/9j/2wBDAAYEBQYFBAYGBQYHBwYIChAKCgkJChQODwwQFxQYGBcUFhYaHSUfGhsjHBYWICwgIyYnKSopGR8tMC0oMCUoKSj/2wBDAQcHBwoIChMKChMoGhYaKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCj/wAARCAAMAAwDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAj/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFAEBAAAAAAAAAAAAAAAAAAAAAP/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/AKpAB//Z', 'base64')
    const preview = { jpegThumbnail: jpeg.toString('base64'), width: 1080, height: 1200 }
    const id = enqueueImage({ ...image, orgId: 'tarjeta', preview, metadata: { ref: 5 } })
    enqueueImage({ ...image, orgId: 'normal' })
    enqueueImage({ ...image, orgId: 'invalida', preview: { ...preview, width: -1 } })
    enqueueImage({ ...image, orgId: 'sinContenido', preview: { ...preview, jpegThumbnail: '/9j/4AAC/9k=' } })
    const damaged = Buffer.from(jpeg)
    damaged.writeUInt16BE(71, 4) // El primer segmento avanza sobre el inicio del siguiente.
    enqueueImage({ ...image, orgId: 'corrupta', preview: { ...preview, jpegThumbnail: damaged.toString('base64') } })
    enqueueImage({ ...image, orgId: 'enorme', preview: { ...preview, jpegThumbnail: 'a'.repeat(50000) } })
    const pending = db.prepare("SELECT count(*) AS n FROM outgoing_queue WHERE status IN ('pending','sending')")
    while (pending.get().n) await wait(50)

    const original = { image: Buffer.from('png'), mimetype: 'image/png', caption: 'Aviso' }
    assert.deepEqual(sent.get('tarjeta'), { ...original, width: 1080, height: 1200, jpegThumbnail: jpeg })
    for (const org of ['normal', 'invalida', 'sinContenido', 'corrupta', 'enorme']) assert.deepEqual(sent.get(org), original)

    const get = db.prepare('SELECT document_base64, metadata_json FROM outgoing_queue WHERE id = ?')
    assert.ok(get.get(id).metadata_json.includes(preview.jpegThumbnail))
    await purgeFinishedPayloads(Date.now() + 25 * 3600000)
    assert.equal(get.get(id).document_base64, null)
    assert.deepEqual(JSON.parse(get.get(id).metadata_json), { ref: 5 })
})
