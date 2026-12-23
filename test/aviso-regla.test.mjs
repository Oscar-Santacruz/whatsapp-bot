// La regla de cuándo un chat de cliente espera respuesta (lib/aviso-regla.js). Mensajes inventados.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { esTrivial, pendienteDe, tocaAvisar } from '../lib/aviso-regla.js'

const MIN = 60_000
const m = (de, texto, min, extra = {}) => ({ de, tipo: 'texto', texto, cuando: min * MIN, llegada: min * MIN, ...extra })

test('un cierre de charla no espera respuesta', () => {
    for (const texto of ['ok', 'Oka', 'Gracias!', 'Muchísimas gracias 🙌', 'Dale, perfecto', '👍', '🙌🙌', 'jajaja', 'De nada', 'Listo! Gracias', 'todo bien', '...']) {
        assert.equal(esTrivial({ tipo: 'texto', texto }), true, texto)
    }
    assert.equal(esTrivial({ tipo: 'sticker', texto: null }), true)
    for (const tipo of ['pinInChat', 'encReaction', 'gif', 'álbum']) assert.equal(esTrivial({ tipo, texto: null }), true, tipo)
})

test('un pedido, una pregunta corta, un sí, una foto o un audio sí esperan', () => {
    const casos = [
        'no me deja cobrar', 'ok?', '¿listo?', 'Si', 'no', 'gracias, pero sigue sin andar', 'buen día', '2', 'dale avisame cuando esté',
        'nada', 'mil', 'listo', 'спасибо, не работает',
    ]
    for (const texto of casos) assert.equal(esTrivial({ tipo: 'texto', texto }), false, texto)
    // Un tipo que no conocemos (una videonota, un pedido) también: ante la duda se avisa.
    for (const tipo of ['imagen', 'placeholder', 'ptv', 'order', 'encuesta']) assert.equal(esTrivial({ tipo, texto: null }), false, tipo)
    assert.equal(esTrivial({ tipo: 'gif', texto: 'esto me sale siempre' }), false)
    assert.equal(esTrivial({ tipo: 'imagen', texto: 'ok' }), false)
    assert.equal(esTrivial({ tipo: 'nota de voz', texto: '(12 s, sin transcribir)' }), false)
})

test('lo que contesta el equipo da por atendido lo anterior; lo de después vuelve a contar', () => {
    assert.equal(pendienteDe([m('cliente', 'no anda', 0), m('equipo', 'ya miro', 1)]), null)
    assert.equal(pendienteDe([m('cliente', 'no anda', 0), m('equipo', null, 1, { tipo: 'reacción' })]), null)
    const p = pendienteDe([m('cliente', 'no anda', 0), m('equipo', 'ya miro', 1), m('cliente', 'sigue igual', 2), m('cliente', 'gracias', 3)])
    assert.equal(p.cantidad, 1)
    assert.equal(p.desde, 2 * MIN)
})

test('un aviso automático en el grupo ni pregunta ni responde', () => {
    assert.equal(pendienteDe([m('ignorado', 'Resumen del día', 0)]), null)
    assert.equal(pendienteDe([m('cliente', 'no anda', 0), m('ignorado', 'Cierre de caja', 1)]).cantidad, 1)
})

test('espera desde el último mensaje, con tope si el cliente no para de escribir', () => {
    const uno = pendienteDe([m('cliente', 'hola, una consulta', 0)])
    assert.equal(tocaAvisar(uno, 3 * MIN - 1, 3 * MIN), false)
    assert.equal(tocaAvisar(uno, 3 * MIN, 3 * MIN), true)
    const seguidos = pendienteDe([0, 2, 4, 6, 8].map((t) => m('cliente', 'y otra cosa', t)))
    assert.equal(tocaAvisar(seguidos, 8.5 * MIN, 3 * MIN), false)
    assert.equal(tocaAvisar(seguidos, 9 * MIN, 3 * MIN), true)
    assert.equal(tocaAvisar(null, 99 * MIN, 3 * MIN), false)
})

test('tras una reconexión se espera desde que el mensaje entró al bot, no desde que se mandó', () => {
    const p = pendienteDe([m('cliente', 'no anda', 0, { llegada: 60 * MIN })])
    assert.equal(tocaAvisar(p, 61 * MIN, 3 * MIN), false)
    assert.equal(tocaAvisar(p, 63 * MIN, 3 * MIN), true)
    assert.equal(p.desde, 0)
})
