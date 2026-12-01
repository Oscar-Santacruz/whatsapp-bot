// Versión de WhatsApp Web con respaldo (lib/wa-version.js). Sin red: las fuentes van mockeadas.
// Corre con `npm test`.

import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'

const { getWaVersion, invalidateWaVersion, resetWaVersionCache } = await import('../lib/wa-version.js')

beforeEach(() => resetWaVersionCache())

test('usa la revisión viva de WhatsApp Web cuando responde', async () => {
    let githubCalls = 0
    const r = await getWaVersion({
        fetchLatestWaWebVersion: async () => ({ version: [2, 3000, 1056616254], isLatest: true }),
        fetchLatestBaileysVersion: async () => { githubCalls++; return { version: [2, 3000, 1], isLatest: true } }
    })
    assert.deepEqual(r, { version: [2, 3000, 1056616254], source: 'waweb' })
    assert.equal(githubCalls, 0)
})

test('si fetchLatestWaWebVersion tira, cae a fetchLatestBaileysVersion', async () => {
    let githubCalls = 0
    const r = await getWaVersion({
        fetchLatestWaWebVersion: async () => { throw new Error('ECONNRESET') },
        fetchLatestBaileysVersion: async () => { githubCalls++; return { version: [2, 3000, 1043857760], isLatest: true } }
    })
    assert.equal(githubCalls, 1)
    assert.deepEqual(r, { version: [2, 3000, 1043857760], source: 'baileys-github' })
})

test('si fetchLatestWaWebVersion devuelve isLatest:false (así falla Baileys, sin tirar), también cae', async () => {
    const r = await getWaVersion({
        fetchLatestWaWebVersion: async () => ({ version: [2, 3000, 999], isLatest: false, error: new Error('403') }),
        fetchLatestBaileysVersion: async () => ({ version: [2, 3000, 1043857760], isLatest: true })
    })
    assert.equal(r.source, 'baileys-github')
})

test('si fallan las dos, sigue sin versión (default de Baileys)', async () => {
    const r = await getWaVersion({
        fetchLatestWaWebVersion: async () => { throw new Error('caído') },
        fetchLatestBaileysVersion: async () => ({ version: [2, 3000, 1], isLatest: false, error: { message: 'parse' } })
    })
    assert.deepEqual(r, { version: undefined, source: 'default' })
})

test('24 sesiones juntas hacen un solo request y después sale del caché', async () => {
    let calls = 0
    const fetchers = {
        fetchLatestWaWebVersion: async () => {
            calls++
            await new Promise((res) => setTimeout(res, 20))
            return { version: [2, 3000, 1056616254], isLatest: true }
        },
        fetchLatestBaileysVersion: async () => { throw new Error('no debería llamarse') }
    }
    const results = await Promise.all(Array.from({ length: 24 }, () => getWaVersion(fetchers)))
    assert.equal(calls, 1)
    assert.ok(results.every((r) => r.source === 'waweb'))

    await getWaVersion(fetchers)
    assert.equal(calls, 1, 'la segunda vuelta sale del caché')
})

test('un 405 invalida el caché, pero como mucho una vez por minuto', async () => {
    let revision = 1043857760
    let calls = 0
    const fetchers = {
        fetchLatestWaWebVersion: async () => { calls++; return { version: [2, 3000, revision], isLatest: true } }
    }
    assert.deepEqual((await getWaVersion(fetchers)).version, [2, 3000, 1043857760])

    revision = 1056616254
    assert.equal(invalidateWaVersion(), true)
    assert.deepEqual((await getWaVersion(fetchers)).version, [2, 3000, 1056616254])
    assert.equal(calls, 2)

    // Las otras sesiones que caen con 405 en el mismo minuto no vuelven a pedirla.
    assert.equal(invalidateWaVersion(), false)
    await getWaVersion(fetchers)
    assert.equal(calls, 2)
})
