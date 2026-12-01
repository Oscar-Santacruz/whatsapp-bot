import { test } from 'node:test'
import assert from 'node:assert/strict'
import { nivelDeLog, orgsEnDebug } from '../lib/log-level.js'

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

test('no hace coincidencia parcial de ids', () => {
    assert.equal(nivelDeLog('org-a', { BAILEYS_DEBUG_ORGS: 'org-ab' }), 'warn')
    assert.equal(nivelDeLog('org-ab', { BAILEYS_DEBUG_ORGS: 'org-a' }), 'warn')
})
