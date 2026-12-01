import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { setTimeout as esperar } from 'node:timers/promises'
import { seguirColaOffline, esMensajeRecuperado } from '../lib/offline-catchup.js'

function socketFalso() {
    const enviados = []
    return {
        enviados,
        ws: new EventEmitter(),
        sendNode: async (node) => { enviados.push(node) },
    }
}

const preview = (sock) => sock.ws.emit('CB:ib,,offline_preview', { tag: 'ib', attrs: {} })
const fin = (sock) => sock.ws.emit('CB:ib,,offline', { tag: 'ib', attrs: {} })
const nodoOffline = (sock, tag = 'status') => sock.ws.emit('frame', { tag, attrs: { offline: '1' } })
const silencio = { log: () => {} }

test('pide otro lote cada 100 nodos offline hasta que llega <ib><offline>', async () => {
    const sock = socketFalso()
    seguirColaOffline(sock, { ...silencio, intervaloMs: 60_000 })
    preview(sock)
    for (let i = 0; i < 99; i++) nodoOffline(sock)
    await esperar(0)
    assert.equal(sock.enviados.length, 0)

    nodoOffline(sock, 'message')
    await esperar(0)
    assert.deepEqual(sock.enviados, [
        { tag: 'ib', attrs: {}, content: [{ tag: 'offline_batch', attrs: { count: '100' } }] },
    ])

    for (let i = 0; i < 100; i++) nodoOffline(sock)
    await esperar(0)
    assert.equal(sock.enviados.length, 2)

    fin(sock)
    for (let i = 0; i < 100; i++) nodoOffline(sock)
    await esperar(0)
    assert.equal(sock.enviados.length, 2)
})

test('no cuenta nodos en vivo ni frames binarios', async () => {
    const sock = socketFalso()
    seguirColaOffline(sock, { ...silencio, intervaloMs: 60_000 })
    preview(sock)
    for (let i = 0; i < 150; i++) sock.ws.emit('frame', { tag: 'message', attrs: {} })
    for (let i = 0; i < 150; i++) sock.ws.emit('frame', new Uint8Array(4))
    await esperar(0)
    assert.equal(sock.enviados.length, 0)
})

test('sin offline_preview no pide nada', async () => {
    const sock = socketFalso()
    seguirColaOffline(sock, { ...silencio, intervaloMs: 5 })
    for (let i = 0; i < 100; i++) nodoOffline(sock)
    await esperar(30)
    assert.equal(sock.enviados.length, 0)
})

test('mientras no termina, vuelve a pedir por tiempo y deja de pedir al terminar', async () => {
    const sock = socketFalso()
    seguirColaOffline(sock, { ...silencio, intervaloMs: 5 })
    preview(sock)
    await esperar(40)
    assert.ok(sock.enviados.length >= 2)

    fin(sock)
    const alTerminar = sock.enviados.length
    await esperar(30)
    assert.equal(sock.enviados.length, alTerminar)
    assert.equal(sock.ws.listenerCount('frame'), 0)
})

test('cortar() frena los pedidos y saca los listeners', async () => {
    const sock = socketFalso()
    const cortar = seguirColaOffline(sock, { ...silencio, intervaloMs: 5 })
    preview(sock)
    cortar()
    await esperar(30)
    assert.equal(sock.enviados.length, 0)
    assert.equal(sock.ws.listenerCount('frame'), 0)
    assert.equal(sock.ws.listenerCount('CB:ib,,offline_preview'), 0)
    assert.equal(sock.ws.listenerCount('CB:ib,,offline'), 0)
})

test('un fallo al pedir el lote no rompe nada y se loguea', async () => {
    const lineas = []
    const sock = socketFalso()
    sock.sendNode = async () => { throw new Error('Connection Closed') }
    seguirColaOffline(sock, { orgId: 'org-a', intervaloMs: 60_000, log: (l) => lineas.push(l) })
    preview(sock)
    for (let i = 0; i < 100; i++) nodoOffline(sock)
    await esperar(5)
    assert.equal(lineas.length, 1)
    assert.match(lineas[0], /org-a.*Connection Closed/)
})

test('esMensajeRecuperado: solo lo offline (append) con atraso desde el piso', () => {
    assert.equal(esMensajeRecuperado('append', 3 * 3600), true)
    assert.equal(esMensajeRecuperado('append', 600), true)
    assert.equal(esMensajeRecuperado('append', 599), false)
    assert.equal(esMensajeRecuperado('notify', 3 * 3600), false)
    assert.equal(esMensajeRecuperado('append', 3 * 3600, 0), false)
    assert.equal(esMensajeRecuperado('append', 30, 20), true)
})
