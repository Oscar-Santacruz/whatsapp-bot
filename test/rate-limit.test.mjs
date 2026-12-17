// Límites de tasa de entrada (lib/rate-limit.js): 429 con Retry-After.
//
// Primero el balde solo, con un reloj de mentira. Después el servidor de verdad (index.js), con 100 pedidos
// seguidos: lo que importa es que el cableado corte donde tiene que cortar y que no corte el uso normal.
// Las IPs salen de X-Forwarded-For: el test habla desde 127.0.0.1, que es un proxy de confianza.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { crearLimitador, enteroEnv } from '../lib/rate-limit.js'

const RAIZ = fileURLToPath(new URL('..', import.meta.url))
const TOKEN = 'token-de-prueba-rate-limit'
const MCP_TOKEN = 'token-mcp-de-prueba'

test('el balde deja pasar la ráfaga, corta con la espera justa y se rellena', () => {
    let t = 0
    const lim = crearLimitador({ max: 5, ventanaMs: 60_000, ahora: () => t })
    for (let i = 0; i < 5; i++) assert.deepEqual(lim.consumir('a'), { ok: true })
    // Se rellena una ficha cada 12 s.
    assert.deepEqual(lim.consumir('a'), { ok: false, retryAfter: 12 })
    assert.deepEqual(lim.consumir('b'), { ok: true }, 'otra clave tiene su propio balde')
    t = 6_000
    assert.deepEqual(lim.consumir('a'), { ok: false, retryAfter: 6 })
    t = 12_000
    assert.deepEqual(lim.consumir('a'), { ok: true })
    // Pasada la ventana, los baldes llenos se borran.
    t = 200_000
    lim.consumir('c')
    assert.equal(lim.tamaño(), 1)
})

test('registrar y bloqueado: el bloqueo por fallos no gasta con cada consulta', () => {
    let t = 0
    const lim = crearLimitador({ max: 3, ventanaMs: 90_000, ahora: () => t })
    assert.equal(lim.bloqueado('ip'), 0)
    assert.equal(lim.registrar('ip'), 0)
    assert.equal(lim.registrar('ip'), 0)
    assert.equal(lim.registrar('ip'), 30, 'el tercer fallo bloquea: una ficha cada 30 s')
    assert.equal(lim.bloqueado('ip'), 30)
    assert.equal(lim.bloqueado('ip'), 30, 'mirar no gasta')
    assert.equal(lim.registrar('ip'), 0, 'ya bloqueada: no vuelve a avisar y no baja de 0')
    t = 30_000
    assert.equal(lim.bloqueado('ip'), 0)
})

test('con max 0 el límite está apagado; el env mal escrito cae al default', () => {
    const lim = crearLimitador({ max: 0, ventanaMs: 60_000 })
    for (let i = 0; i < 100; i++) assert.deepEqual(lim.consumir('a'), { ok: true })
    assert.equal(lim.registrar('a'), 0)
    assert.equal(lim.bloqueado('a'), 0)
    assert.equal(enteroEnv(undefined, 7), 7)
    assert.equal(enteroEnv('', 7), 7)
    assert.equal(enteroEnv('abc', 7), 7)
    assert.equal(enteroEnv('-3', 7), 7)
    assert.equal(enteroEnv('0', 7), 0)
    assert.equal(enteroEnv('42', 7), 42)
})

async function puertoLibre() {
    const srv = createServer()
    await new Promise((r) => srv.listen(0, '127.0.0.1', r))
    const { port } = srv.address()
    await new Promise((r) => srv.close(r))
    return port
}

async function levantar(envExtra) {
    const port = await puertoLibre()
    const hijo = spawn(process.execPath, ['index.js'], {
        cwd: RAIZ,
        env: {
            ...process.env,
            PORT: String(port),
            API_TOKEN: TOKEN,
            DATA_DIR: mkdtempSync(join(tmpdir(), 'bot-rate-')),
            SUPABASE_URL: 'https://fake.supabase.co',
            SUPABASE_SERVICE_ROLE_KEY: 'fake',
            MCP_TOKEN,
            MCP_ORG_IDS: 'personal',
            ...envExtra,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
    })
    const logs = []
    hijo.stdout.on('data', (d) => logs.push(String(d)))
    hijo.stderr.on('data', (d) => logs.push(String(d)))
    await new Promise((resolve, reject) => {
        const limite = setTimeout(() => reject(new Error(`no levantó: ${logs.join('')}`)), 20000)
        const espera = setInterval(() => {
            if (logs.join('').includes('WhatsApp API running')) {
                clearTimeout(limite)
                clearInterval(espera)
                resolve()
            }
        }, 50)
    })

    async function pedir(metodo, ruta, { ip, token = TOKEN, cuerpo } = {}) {
        const r = await fetch(`http://127.0.0.1:${port}${ruta}`, {
            method: metodo,
            headers: {
                'Content-Type': 'application/json',
                ...(ip ? { 'X-Forwarded-For': ip } : {}),
                ...(token ? { Authorization: `Bearer ${token}` } : {}),
            },
            body: cuerpo ? JSON.stringify(cuerpo) : undefined,
        })
        await r.arrayBuffer()
        return { status: r.status, retryAfter: r.headers.get('retry-after') }
    }

    return {
        pedir,
        logs: () => logs.join(''),
        apagar: async () => {
            hijo.kill()
            await new Promise((r) => hijo.once('exit', r))
        },
    }
}

async function cien(fn) {
    const res = []
    for (let i = 0; i < 100; i++) res.push(await fn(i))
    return res
}

const esRetryAfterValido = (v) => /^\d+$/.test(v ?? '') && Number(v) >= 1

test('100 pedidos con token inválido desde una IP: 401 hasta el tope y después 429 con Retry-After', async () => {
    const bot = await levantar({ RATE_LIMIT_AUTH_FALLOS: '10', RATE_LIMIT_AUTH_VENTANA_S: '900' })
    try {
        const ip = '203.0.113.7'
        const res = await cien(() => bot.pedir('POST', '/send', { ip, token: 'adivinando', cuerpo: { orgId: 'x', phone: '1', message: 'hola' } }))
        assert.deepEqual(res.slice(0, 10).map((r) => r.status), Array(10).fill(401))
        const resto = res.slice(10)
        assert.ok(resto.every((r) => r.status === 429), `después del tope todo es 429: ${resto.map((r) => r.status)}`)
        assert.ok(resto.every((r) => esRetryAfterValido(r.retryAfter)), 'cada 429 trae Retry-After en segundos')
        // Una prueba más cada 900/10 = 90 s.
        assert.ok(Number(resto[0].retryAfter) <= 90)
        assert.match(bot.logs(), /\[rate-limit\] 203\.0\.113\.7 bloqueada/)
        assert.ok(!bot.logs().includes('adivinando'), 'el token probado no va al log')

        // Bloqueada es bloqueada: tampoco pasa el token bueno (si no, el que adivina sabría cuándo acertó).
        assert.equal((await bot.pedir('GET', '/api/status/org-a', { ip })).status, 429)
        // El MCP también: con la IP bloqueada no se prueba nada.
        assert.equal((await bot.pedir('POST', '/mcp/otro-intento', { ip, token: null, cuerpo: {} })).status, 429)
        // /health queda afuera.
        assert.equal((await bot.pedir('GET', '/health', { ip, token: null })).status, 200)
        // Otra IP no paga lo de esta.
        assert.equal((await bot.pedir('GET', '/api/status/org-a', { ip: '203.0.113.8' })).status, 200)

        // Los intentos contra el MCP también cuentan.
        const mcp = await cien(() => bot.pedir('POST', '/mcp/token-equivocado', { ip: '203.0.113.9', token: null, cuerpo: {} }))
        assert.deepEqual(mcp.slice(0, 10).map((r) => r.status), Array(10).fill(401))
        assert.ok(mcp.slice(10).every((r) => r.status === 429 && esRetryAfterValido(r.retryAfter)))
    } finally {
        await bot.apagar()
    }
})

test('100 pedidos autenticados de una org: corta con 429 y Retry-After al pasar su cupo; las demás orgs siguen', async () => {
    const bot = await levantar({ RATE_LIMIT_LECTURA_POR_MIN: '50', RATE_LIMIT_PAIR_POR_10_MIN: '5' })
    try {
        const ip = '198.51.100.20'
        const res = await cien(() => bot.pedir('GET', '/api/status/org-a', { ip }))
        assert.deepEqual(res.slice(0, 50).map((r) => r.status), Array(50).fill(200))
        assert.ok(res.slice(50).every((r) => r.status === 429 && esRetryAfterValido(r.retryAfter)), 'pasado el cupo, 429 con Retry-After')
        // 50 por minuto: una ficha cada 1,2 s.
        assert.ok(Number(res[50].retryAfter) <= 2)
        assert.equal((await bot.pedir('GET', '/api/status/org-b', { ip })).status, 200, 'el cupo es por org')
        assert.equal(bot.logs().match(/\[rate-limit\] lectura org-a/g)?.length, 1, 'un solo aviso, no uno por pedido')

        // Un 429 de cupo no cuenta como fallo de auth: la IP no queda bloqueada.
        assert.equal((await bot.pedir('GET', '/api/queue-summary', { ip })).status, 200)

        // El código de vinculación es caro: 5 cada 10 minutos por org (y el número va validado antes).
        const pair = await cien(() => bot.pedir('POST', '/api/pair', { ip, cuerpo: { orgId: 'org-p', phone: '12' } }))
        assert.deepEqual(pair.slice(0, 5).map((r) => r.status), Array(5).fill(400))
        assert.ok(pair.slice(5).every((r) => r.status === 429 && esRetryAfterValido(r.retryAfter)))
        assert.ok(Number(pair[5].retryAfter) <= 120)
    } finally {
        await bot.apagar()
    }
})

test('con los límites por defecto, una ráfaga de 100 envíos de una org pasa entera (recordatorios de cobranza)', async () => {
    const bot = await levantar({})
    try {
        // Sin sesión el bot responde 503; lo que se mira es que ninguno sea 429.
        const res = await cien((i) => bot.pedir('POST', '/send', { cuerpo: { orgId: 'flota-org', phone: `5959810000${i}`, message: 'recordatorio' } }))
        assert.ok(res.every((r) => r.status !== 429), `ningún 429: ${res.map((r) => r.status)}`)
        const lecturas = await cien(() => bot.pedir('GET', '/api/job/1?orgId=flota-org'))
        assert.ok(lecturas.every((r) => r.status !== 429))
    } finally {
        await bot.apagar()
    }
})
