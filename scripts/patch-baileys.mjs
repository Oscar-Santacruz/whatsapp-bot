// Parche a Baileys 7.0.0-rc13: ackear los nodos `<status>` que manda WhatsApp.
//
// rc13 registra handlers para message, call, receipt, notification y `ack,class:message`, pero no para
// `status`: nunca ackea esos nodos. WhatsApp responde cada ~50 min con `stream:error` 500 (`<ack
// class="status" type="media|text">`), el socket se cae y, tras reconectar, algunas sesiones quedan
// conectadas pero sin recibir (WhiskeySockets/Baileys#2858). El fix replica el propuesto allá: un
// `handleStatus` que hace `sendMessageAck(node)` (con try/catch), registrado en `CB:status` vía
// `processNode` y en el `nodeProcessorMap` del procesador offline, para que los `<status offline>` también
// se ackeen en orden.
//
// Se aplica en el Dockerfile después de `npm install` (`node scripts/patch-baileys.mjs`). Es idempotente y
// FALLA si no encuentra el código esperado: así una versión nueva de Baileys avisa en el build en vez de
// quedar sin parche (o parcheada a medias). Cuando Baileys traiga el handler, se borra este archivo.

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const MARCA = '// patch(status-ack)'

export const ARCHIVO = 'node_modules/@whiskeysockets/baileys/lib/Socket/messages-recv.js'

const ANCLA_PROCESADOR = '    const offlineNodeProcessor = makeOfflineNodeProcessor(new Map(['
const ANCLA_MAPA = "        ['notification', handleNotification]\n    ]), {"
const ANCLA_REGISTRO = `    ws.on('CB:notification', async (node) => {
        await processNode('notification', node, 'handling notification', handleNotification);
    });
`

const HANDLER = `    ${MARCA}: ackear los <status> (Baileys#2858).
    const handleStatus = async (node) => {
        try {
            await sendMessageAck(node);
        }
        catch (error) {
            logger.warn({ error }, 'failed to ack status');
        }
    };
`

function reemplazarUna(texto, ancla, nuevo, nombre) {
    const partes = texto.split(ancla)
    if (partes.length !== 2) {
        throw new Error(`patch-baileys: no encontré (o hay más de una) "${nombre}" en messages-recv.js; ¿cambió la versión de Baileys?`)
    }
    return partes.join(nuevo)
}

/** Devuelve el texto de messages-recv.js con el parche aplicado (o el mismo texto si ya lo tenía). */
export function aplicarParche(texto) {
    if (texto.includes(MARCA)) return texto
    let out = reemplazarUna(texto, ANCLA_PROCESADOR, HANDLER + ANCLA_PROCESADOR, 'offlineNodeProcessor')
    out = reemplazarUna(
        out,
        ANCLA_MAPA,
        "        ['notification', handleNotification],\n        ['status', handleStatus]\n    ]), {",
        'nodeProcessorMap'
    )
    out = reemplazarUna(
        out,
        ANCLA_REGISTRO,
        `${ANCLA_REGISTRO}    ws.on('CB:status', async (node) => {
        await processNode('status', node, 'handling status', handleStatus);
    });
`,
        "ws.on('CB:notification')"
    )
    return out
}

function main() {
    const raiz = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
    const archivo = path.join(raiz, ARCHIVO)
    const antes = fs.readFileSync(archivo, 'utf8')
    const despues = aplicarParche(antes)
    if (despues === antes) {
        console.log('patch-baileys: ya estaba aplicado.')
        return
    }
    fs.writeFileSync(archivo, despues)
    console.log('patch-baileys: aplicado (ack de <status>).')
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main()
