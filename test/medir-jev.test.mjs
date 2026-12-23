// scripts/medir-jev.mjs corre contra una copia: la base real no se toca y la salida no lleva texto. Sin red.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = mkdtempSync(join(tmpdir(), 'bot-medir-'))
process.env.DATA_DIR = dir
const { db } = await import('../lib/db.js')
const { agregarALista } = await import('../lib/aviso-lista.js')
await import('../lib/aviso-clientes.js') // crea las tablas que en producción ya existen

test('mide sobre una copia: no reencola lo que se está mandando, no manda la señal ni imprime textos', () => {
    const GRUPO = '120363000000000001@g.us'
    agregarALista('personal', [GRUPO])
    const t = Date.UTC(2026, 11, 22, 14, 0)
    const ins = db.prepare(`
        INSERT INTO message_store (org_id, remote_jid, message_id, from_me, message_json, participant, created_at, sent_at)
        VALUES ('personal', ?, ?, 0, ?, '595981000001@s.whatsapp.net', ?, ?)`)
    ins.run(GRUPO, 'PREGUNTA', JSON.stringify({ conversation: 'texto privado: no me deja cobrar' }), t, t)
    ins.run(GRUPO, 'AUTOMATICO', JSON.stringify({ imageMessage: {} }), t + 3600_000, t + 3600_000)
    const cola = db.prepare(`INSERT INTO outgoing_queue (org_id, phone, kind, status, created_at, sent_message_id) VALUES ('otra', 'x', 'text', ?, 0, ?)`)
    cola.run('sent', 'AUTOMATICO')
    cola.run('sending', null)

    const marcas = db.prepare(`SELECT * FROM avisos_clientes`).all()

    // Un fetch falso adentro del proceso: contesta por Jev y falla ante cualquier otro destino.
    const falso = join(dir, 'fetch-falso.mjs')
    writeFileSync(falso, `globalThis.fetch = async (url) => {
        if (String(url) !== 'https://api.typesafe.ai/v1/systemone') { console.log('DESTINO ' + url); process.exit(9) }
        return Response.json({ answers: { espera_respuesta: { type: 'noul', noul: 0.91 } } })
    }`)
    const r = spawnSync(process.execPath, [...process.execArgv, '--import', `file://${falso}`, 'scripts/medir-jev.mjs', 'jev-1.14.0'], {
        encoding: 'utf8',
        env: {
            ...process.env, DATA_DIR: dir, MCP_ORG_IDS: 'personal', PRIVATE_ORG_IDS: 'personal', AVISO_ORG_ID: 'personal',
            TYPESAFE_API_KEY: 'clave-jev', AVISO_RUTINA_ID: '', AVISO_RUTINA_TOKEN: '',
        },
    })
    assert.equal(r.status, 0, r.stderr)
    const casos = r.stdout.split('\n').filter((l) => l.startsWith('{')).map((l) => JSON.parse(l))
    assert.deepEqual(casos, [{ hora: '2026-12-22 11:03', chat: GRUPO, mensajes: ['PREGUNTA'], ilegible: false, prob: { 'jev-1.14.0': 0.91 } }])
    assert.match(r.stdout, /señales por día con Jev: \{"2026-12-22":1\}/)
    for (const privado of ['texto privado', '595981000001', 'clave-jev']) assert.ok(!(r.stdout + r.stderr).includes(privado), privado)
    assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM outgoing_queue WHERE status = 'sending'`).get().n, 1, 'la cola real sigue como estaba')
    assert.deepEqual(db.prepare(`SELECT * FROM avisos_clientes`).all(), marcas, 'las marcas reales tampoco')
})
