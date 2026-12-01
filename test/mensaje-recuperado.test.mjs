import { test } from 'node:test'
import assert from 'node:assert/strict'
import { esMensajeRecuperado } from '../lib/mensaje-recuperado.js'

test('solo lo de la cola offline (append) con atraso desde el piso es recuperado', () => {
    assert.equal(esMensajeRecuperado('append', 3 * 3600), true)
    assert.equal(esMensajeRecuperado('append', 600), true)
    assert.equal(esMensajeRecuperado('append', 599), false)
    assert.equal(esMensajeRecuperado('notify', 3 * 3600), false)
})

test('el piso se puede cambiar, y 0 lo apaga', () => {
    assert.equal(esMensajeRecuperado('append', 30, 20), true)
    assert.equal(esMensajeRecuperado('append', 3 * 3600, 0), false)
})
