import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { archivoDeDebug, crearLogger, nivelDeLog, orgsEnDebug } from '../lib/log-level.js'

test('sin variables, todas las sesiones en warn', () => {
    assert.equal(nivelDeLog('org-a', {}), 'warn')
    assert.deepEqual(orgsEnDebug({}), [])
})

test('BAILEYS_LOG_LEVEL cambia el nivel base y un valor inválido cae a warn', () => {
    assert.equal(nivelDeLog('org-a', { BAILEYS_LOG_LEVEL: 'error' }), 'error')
    assert.equal(nivelDeLog('org-a', { BAILEYS_LOG_LEVEL: 'ruidoso' }), 'warn')
    assert.equal(nivelDeLog('org-a', { BAILEYS_LOG_LEVEL: ' INFO ' }), 'info')
})

test('solo las orgs de BAILEYS_DEBUG_ORGS suben a debug; el resto sigue en el nivel base', () => {
    const env = { BAILEYS_DEBUG_ORGS: ' org-a , org-b,, ' }
    assert.deepEqual(orgsEnDebug(env), ['org-a', 'org-b'])
    assert.equal(nivelDeLog('org-a', env), 'debug')
    assert.equal(nivelDeLog('org-b', env), 'debug')
    assert.equal(nivelDeLog('org-c', env), 'warn')
    assert.equal(nivelDeLog('org-c', { ...env, BAILEYS_LOG_LEVEL: 'error' }), 'error')
})

test('BAILEYS_DEBUG_LEVEL elige el nivel de las orgs en diagnóstico', () => {
    const env = { BAILEYS_DEBUG_ORGS: 'org-a', BAILEYS_DEBUG_LEVEL: 'trace' }
    assert.equal(nivelDeLog('org-a', env), 'trace')
    assert.equal(nivelDeLog('org-b', env), 'warn')
    assert.equal(nivelDeLog('org-a', { BAILEYS_DEBUG_ORGS: 'org-a', BAILEYS_DEBUG_LEVEL: 'nope' }), 'debug')
})

test('crearLogger: la sesión en diagnóstico escribe debug a un archivo y la normal no', async () => {
    const dataDir = mkdtempSync(path.join(tmpdir(), 'log-level-'))
    try {
        const env = { BAILEYS_DEBUG_ORGS: 'org-a' }
        const enDebug = crearLogger('org-a', { env, dataDir })
        const normal = crearLogger('org-b', { env, dataDir })
        assert.equal(enDebug.level, 'debug')
        assert.equal(normal.level, 'warn')

        enDebug.debug({ nodo: 'visto' }, 'mensaje debug')
        const archivo = archivoDeDebug('org-a', dataDir)
        let texto = ''
        for (let i = 0; i < 50 && !texto.includes('mensaje debug'); i++) {
            await new Promise((r) => setTimeout(r, 40))
            texto = existsSync(archivo) ? readFileSync(archivo, 'utf8') : ''
        }
        assert.match(texto, /mensaje debug/)
        assert.match(texto, /"org":"org-a"/)
        assert.equal(existsSync(archivoDeDebug('org-b', dataDir)), false)
    } finally {
        rmSync(dataDir, { recursive: true, force: true })
    }
})

test('no hace coincidencia parcial de ids', () => {
    assert.equal(nivelDeLog('org-a', { BAILEYS_DEBUG_ORGS: 'org-ab' }), 'warn')
    assert.equal(nivelDeLog('org-ab', { BAILEYS_DEBUG_ORGS: 'org-a' }), 'warn')
})
