// Watchdog de conexión (lib/connect-watchdog.js). Corre con `npm test`.

import { test, mock } from 'node:test'
import assert from 'node:assert/strict'

const { armConnectWatchdog, connectTimeoutMs, CONNECT_TIMEOUT_DEFAULT_MS } = await import('../lib/connect-watchdog.js')

test('dispara onTimeout si nadie lo cancela', () => {
    mock.timers.enable({ apis: ['setTimeout'] })
    try {
        let fired = 0
        armConnectWatchdog({ ms: 45_000, onTimeout: () => fired++ })
        mock.timers.tick(44_999)
        assert.equal(fired, 0)
        mock.timers.tick(1)
        assert.equal(fired, 1)
    } finally {
        mock.timers.reset()
    }
})

test('cancel() antes del plazo evita el disparo y es idempotente', () => {
    mock.timers.enable({ apis: ['setTimeout'] })
    try {
        let fired = 0
        const w = armConnectWatchdog({ ms: 45_000, onTimeout: () => fired++ })
        w.cancel()
        w.cancel()
        mock.timers.tick(60_000)
        assert.equal(fired, 0)
    } finally {
        mock.timers.reset()
    }
})

test('connectTimeoutMs usa el default y rechaza valores absurdos', () => {
    assert.equal(connectTimeoutMs({}), CONNECT_TIMEOUT_DEFAULT_MS)
    assert.equal(connectTimeoutMs({ WA_CONNECT_TIMEOUT_MS: 'abc' }), CONNECT_TIMEOUT_DEFAULT_MS)
    assert.equal(connectTimeoutMs({ WA_CONNECT_TIMEOUT_MS: '100' }), CONNECT_TIMEOUT_DEFAULT_MS)
    assert.equal(connectTimeoutMs({ WA_CONNECT_TIMEOUT_MS: '30000' }), 30_000)
})
