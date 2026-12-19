// Lee documentos (lib/documentos.js) en un worker aparte, con límite de memoria y de tiempo.
//
// El archivo lo manda cualquiera por WhatsApp: un Excel con un zip bomba o un PDF armado para trabar el
// lector no puede tirar el proceso que tiene las sesiones. Si el worker se pasa de memoria o de tiempo, se lo
// termina y el bot sigue. Va de a uno por vez, para que dos documentos grandes no sumen memoria.
//
// Este mismo archivo es el código del worker: cuando corre como worker (workerData.documentos), lee y contesta.

import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads'

export const TIEMPO_MAX_MS = 45_000
const MEMORIA_MB = 128

if (!isMainThread && workerData?.documentos === true) {
    const { extraerTexto, DocumentoIlegible } = await import('./documentos.js')
    const buf = Buffer.from(workerData.buf.buffer, workerData.buf.byteOffset, workerData.buf.byteLength)
    try {
        parentPort.postMessage({ ok: true, resultado: await extraerTexto(buf) })
    } catch (err) {
        parentPort.postMessage({
            ok: false,
            ilegible: err instanceof DocumentoIlegible,
            mensaje: err instanceof DocumentoIlegible ? err.message : String(err?.message ?? err),
        })
    }
}

export class LecturaFallida extends Error {}

let cola = Promise.resolve()

/**
 * `{ formato, texto, cortado, ... }` del documento. Tira `LecturaFallida` con un mensaje para mostrar si no se
 * puede leer (formato, contraseña, daño, memoria o tiempo).
 */
export function extraerTextoAislado(buf, { tiempoMs = TIEMPO_MAX_MS } = {}) {
    const turno = cola.then(() => correr(buf, tiempoMs))
    cola = turno.catch(() => {})
    return turno
}

function correr(buf, tiempoMs) {
    return new Promise((resolve, reject) => {
        const copia = new Uint8Array(buf.length)
        copia.set(buf)
        const worker = new Worker(new URL(import.meta.url), {
            workerData: { documentos: true, buf: copia },
            resourceLimits: { maxOldGenerationSizeMb: MEMORIA_MB, maxYoungGenerationSizeMb: 16 },
            stdout: true,
            stderr: true,
        })
        // Lo que imprima la librería del PDF no va al log del bot.
        worker.stdout.resume()
        worker.stderr.resume()
        let terminado = false
        const fin = (fn, valor) => {
            if (terminado) return
            terminado = true
            clearTimeout(reloj)
            worker.terminate().catch(() => {})
            fn(valor)
        }
        const reloj = setTimeout(
            () => fin(reject, new LecturaFallida('tardó demasiado en leerse')),
            tiempoMs,
        )
        worker.once('message', (m) => {
            if (m?.ok) fin(resolve, m.resultado)
            else {
                if (!m?.ilegible) console.error(`[documentos] error al leer: ${m?.mensaje}`)
                fin(reject, new LecturaFallida(m?.ilegible ? m.mensaje : 'no se pudo leer el archivo'))
            }
        })
        worker.once('error', (err) => {
            const memoria = err?.code === 'ERR_WORKER_OUT_OF_MEMORY'
            if (!memoria) console.error(`[documentos] el worker falló: ${err?.message ?? err}`)
            fin(reject, new LecturaFallida(memoria ? 'es demasiado grande para leerlo' : 'no se pudo leer el archivo'))
        })
        worker.once('exit', (code) => fin(reject, new LecturaFallida(`no se pudo leer el archivo (salida ${code})`)))
    })
}
