// El log no puede llevar claves de cifrado de WhatsApp.
//
// libsignal (la usa Baileys) hace `console.info("Closing session:", session)` cada vez que cierra una sesión
// de cifrado, y Node imprimía el objeto entero: privKey, rootKey y chainKey en claro, en unas 30 líneas.
// Acá se corre el libsignal instalado, con claves inventadas en el momento, y se busca cada una en la salida.

import { test, before } from 'node:test'
import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

let salida = ''
let claves = []
let recibidos = []

before(async () => {
    const hijo = fork(fileURLToPath(new URL('./fixtures/cierre-de-sesion.mjs', import.meta.url)), {
        silent: true,
        execArgv: [],
        env: { ...process.env, DATA_DIR: mkdtempSync(join(tmpdir(), 'bot-logs-claves-')) }
    })
    hijo.stdout.on('data', (d) => (salida += d))
    hijo.stderr.on('data', (d) => (salida += d))
    hijo.on('message', (m) => ({ claves, recibidos } = m))
    const codigo = await new Promise((resolve, reject) => {
        hijo.on('error', reject)
        hijo.on('close', resolve)
    })
    // Sin la salida en el mensaje: si algo falla, el log del CI tampoco tiene que llevar claves.
    assert.equal(codigo, 0, 'el proceso hijo terminó mal')
})

test('el escenario pasa por los cuatro avisos de libsignal que reciben la sesión', () => {
    for (const aviso of ['Closing session:', 'Opening session:', 'Removing old closed session:', 'Session already closed']) {
        assert.ok(salida.includes(aviso), `no apareció "${aviso}": ¿cambió libsignal?`)
    }
    assert.ok(claves.length > 100, `solo ${claves.length} claves para buscar`)
})

test('ninguna clave de sesión sale en el log, en ningún formato', () => {
    const plano = salida.toLowerCase()
    let filtradas = 0
    for (const b64 of claves) {
        const hex = Buffer.from(b64, 'base64').toString('hex')
        const comoBuffer = hex.match(/../g).join(' ')
        if (salida.includes(b64) || plano.includes(hex) || plano.includes(comoBuffer)) filtradas++
    }
    assert.equal(filtradas, 0, `${filtradas} de ${claves.length} claves salieron en el log`)
    for (const campo of ['privKey', 'rootKey', 'chainKey', 'messageKeys', '<Buffer']) {
        assert.ok(!salida.includes(campo), `el log tiene "${campo}"`)
    }
})

test('cada aviso queda en una línea y todavía dice de qué sesión habla', () => {
    const avisos = salida.split('\n').filter((l) => /^(Closing|Opening|Removing old closed) session|^Session already closed/.test(l))
    assert.ok(avisos.length > 40)
    for (const l of avisos) assert.match(l, /<SessionEntry \[baseKey=[A-Za-z0-9+/=]+\]>$/)
})

test('el cifrado sigue igual: el contacto lee todo lo que se le manda', () => {
    assert.deepEqual(recibidos, ['uno', 'dos', 'tres'])
})
