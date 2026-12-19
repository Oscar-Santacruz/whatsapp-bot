// Lee documentos (lib/documentos.js) en un proceso hijo aparte, con tope de memoria y de tiempo.
//
// El archivo lo manda cualquiera por WhatsApp: un Excel con un zip bomba o un PDF armado para llenar la
// memoria no puede tirar el proceso que tiene las sesiones. Por eso no es un worker_thread: un worker hereda
// el `--max-old-space-size` del bot (resourceLimits no lo baja) y la memoria fuera del heap (los ArrayBuffer
// que pdfjs descomprime) no tiene tope. Un proceso hijo tiene su propio heap (`--max-old-space-size=96`),
// se marca como el primero que el kernel mata si falta memoria (`oom_score_adj` 1000) y el padre lo mata si su
// memoria residente pasa MEMORIA_MAX_MB o si tarda más de TIEMPO_MAX_MS. Va de a uno por vez y la espera
// tiene tope (EN_ESPERA_MAX): cada pedido que espera retiene su archivo.
//
// Este mismo archivo es el código del hijo: cuando corre con LEER_DOCUMENTO=1 y canal IPC, lee y contesta.

import { fork } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

export const TIEMPO_MAX_MS = 30_000
export const MEMORIA_MAX_MB = 200
const HEAP_MB = 96
export const EN_ESPERA_MAX = 3

export class LecturaFallida extends Error {}

if (process.env.LEER_DOCUMENTO === '1' && typeof process.send === 'function') {
    try {
        writeFileSync('/proc/self/oom_score_adj', '1000')
    } catch {}
    const { extraerTexto, DocumentoIlegible } = await import('./documentos.js')
    process.once('message', async (m) => {
        const buf = Buffer.from(m.buf.buffer, m.buf.byteOffset, m.buf.byteLength)
        let respuesta
        try {
            respuesta = { ok: true, resultado: await extraerTexto(buf) }
        } catch (err) {
            respuesta = {
                ok: false,
                ilegible: err instanceof DocumentoIlegible,
                mensaje: err instanceof DocumentoIlegible ? err.message : String(err?.message ?? err),
            }
        }
        process.send(respuesta, () => process.exit(0))
    })
}

let cola = Promise.resolve()
let enEspera = 0

/**
 * `{ formato, texto, cortado, ... }` del documento. Tira `LecturaFallida` con un mensaje para mostrar si no se
 * puede leer (formato, contraseña, daño, memoria, tiempo u ocupado).
 */
export function extraerTextoAislado(buf, opciones = {}) {
    if (enEspera >= EN_ESPERA_MAX) {
        return Promise.reject(new LecturaFallida('hay otros documentos leyéndose; probá de nuevo en un rato'))
    }
    enEspera++
    const turno = cola.then(() => {
        enEspera--
        return correr(buf, opciones)
    })
    cola = turno.catch(() => {})
    return turno
}

const PAGINA = 4096

/** Memoria residente del proceso en bytes (Linux), o null si no se puede leer. */
function rssDe(pid) {
    try {
        return Number(readFileSync(`/proc/${pid}/statm`, 'utf8').split(' ')[1]) * PAGINA
    } catch {
        return null
    }
}

function correr(buf, { tiempoMs = TIEMPO_MAX_MS, memoriaMb = MEMORIA_MAX_MB } = {}) {
    return new Promise((resolve, reject) => {
        // Sin el entorno del bot: el hijo no necesita secretos. Sin la salida: lo que imprima pdfjs no va al log.
        const hijo = fork(fileURLToPath(import.meta.url), [], {
            execArgv: [`--max-old-space-size=${HEAP_MB}`],
            env: { LEER_DOCUMENTO: '1', PATH: process.env.PATH ?? '' },
            serialization: 'advanced',
            stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        })
        let terminado = false
        const fin = (fn, valor) => {
            if (terminado) return
            terminado = true
            clearTimeout(reloj)
            clearInterval(vigia)
            if (hijo.exitCode === null && hijo.signalCode === null) hijo.kill('SIGKILL')
            fn(valor)
        }
        const reloj = setTimeout(() => fin(reject, new LecturaFallida('tardó demasiado en leerse')), tiempoMs)
        const vigia = setInterval(() => {
            const rss = hijo.pid ? rssDe(hijo.pid) : null
            if (rss != null && rss > memoriaMb * 1024 * 1024) fin(reject, new LecturaFallida('es demasiado grande para leerlo'))
        }, 50)
        hijo.once('message', (m) => {
            if (m?.ok) fin(resolve, m.resultado)
            else {
                if (!m?.ilegible) console.error(`[documentos] error al leer: ${m?.mensaje}`)
                fin(reject, new LecturaFallida(m?.ilegible ? m.mensaje : 'no se pudo leer el archivo'))
            }
        })
        hijo.once('error', (err) => {
            console.error(`[documentos] no pude arrancar el lector: ${err?.message ?? err}`)
            fin(reject, new LecturaFallida('no se pudo leer el archivo'))
        })
        hijo.once('close', (code, signal) => {
            // Sin respuesta: se quedó sin memoria (heap) o lo mató el kernel.
            fin(reject, new LecturaFallida(code === 134 || signal === 'SIGKILL' || signal === 'SIGABRT' ? 'es demasiado grande para leerlo' : 'no se pudo leer el archivo'))
        })
        hijo.send({ buf: new Uint8Array(buf.buffer, buf.byteOffset, buf.length) }, (err) => {
            if (err) fin(reject, new LecturaFallida('no se pudo leer el archivo'))
        })
    })
}
