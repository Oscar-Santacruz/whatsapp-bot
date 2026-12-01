import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { aplicarParche, ARCHIVO, MARCA } from '../scripts/patch-baileys.mjs'

const raiz = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const original = fs.readFileSync(path.join(raiz, ARCHIVO), 'utf8')

test('el parche se aplica sobre el messages-recv.js de la versión de Baileys instalada', () => {
    const parcheado = aplicarParche(original)
    assert.notEqual(parcheado, original)
    assert.ok(parcheado.includes(MARCA))
    // handler definido antes de usarse en el procesador offline
    assert.ok(parcheado.indexOf('const handleStatus') < parcheado.indexOf('const offlineNodeProcessor'))
    assert.match(parcheado, /\['status', handleStatus\]/)
    assert.match(parcheado, /ws\.on\('CB:status', async \(node\) => \{\s+await processNode\('status', node, 'handling status', handleStatus\);/)
    assert.match(parcheado, /const handleStatus = async \(node\) => \{\s+try \{\s+await sendMessageAck\(node\);/)
})

test('es idempotente: aplicarlo dos veces no duplica nada', () => {
    const una = aplicarParche(original)
    const dos = aplicarParche(una)
    assert.equal(dos, una)
    assert.equal(una.split('const handleStatus').length, 2)
    assert.equal(una.split("ws.on('CB:status'").length, 2)
})

test('falla (no parchea a medias) si el código esperado no está', () => {
    assert.throws(() => aplicarParche('export const nada = 1\n'), /no encontré/)
    const sinRegistro = original.replace("ws.on('CB:notification'", "ws.on('CB:otra'")
    assert.throws(() => aplicarParche(sinRegistro), /no encontré/)
})
