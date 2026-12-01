// Puesta al día de la cola offline de WhatsApp.
//
// Al conectar, WhatsApp manda `<ib><offline_preview>` con lo que quedó pendiente y entrega UN lote por cada
// `<ib><offline_batch count="100">` que se le pide. Hasta que no termina (nodo `<ib><offline>`) retiene todo
// lo demás, incluso los mensajes en vivo. Baileys 7.0.0-rc13 pide un solo lote: con más de 100 pendientes la
// sesión queda conectada y enviando, pero sin recibir nada hasta la próxima reconexión, que otra vez lee solo
// 100 (WhiskeySockets/Baileys#2858, #2926). Pasa sobre todo cuando se acumulan `<status>` sin ackear.
//
// Acá se siguen pidiendo lotes hasta que llega `<ib><offline>`: cada 100 nodos con atributo `offline`, y
// cada `intervaloMs` mientras no termine (un conteo errado cuesta segundos, no una reconexión). El primer
// pedido lo hace Baileys; este módulo pide los siguientes. Se borra cuando Baileys traiga el arreglo.

const LOTE = 100
const INTERVALO_MS = 10_000

/**
 * @param {{ ws: import('node:events').EventEmitter, sendNode: (node: object) => Promise<void> }} sock
 * @param {{ orgId?: string, intervaloMs?: number, log?: (linea: string) => void }} [opciones]
 * @returns {() => void} corta el seguimiento (para el cierre del socket)
 */
export function seguirColaOffline(sock, { orgId = '?', intervaloMs = INTERVALO_MS, log = console.log } = {}) {
    let recibidos = 0
    let lotesPedidos = 0
    let terminado = false
    let timer = null

    const pedirLote = () => {
        if (terminado) return
        recibidos = 0
        lotesPedidos += 1
        Promise.resolve()
            .then(() => sock.sendNode({ tag: 'ib', attrs: {}, content: [{ tag: 'offline_batch', attrs: { count: String(LOTE) } }] }))
            .catch((err) => log(`[WA - ${orgId}] no se pudo pedir otro lote offline: ${err?.message ?? err}`))
    }

    const alRecibir = (frame) => {
        if (terminado || !timer || frame instanceof Uint8Array || frame?.attrs?.offline === undefined) return
        recibidos += 1
        if (recibidos >= LOTE) pedirLote()
    }

    const alEmpezar = () => {
        if (terminado || timer) return
        recibidos = 0
        timer = setInterval(pedirLote, intervaloMs)
        timer.unref?.()
    }

    const cortar = () => {
        if (terminado) return
        terminado = true
        clearInterval(timer)
        timer = null
        sock.ws.off('frame', alRecibir)
        sock.ws.off('CB:ib,,offline_preview', alEmpezar)
        sock.ws.off('CB:ib,,offline', alTerminar)
    }

    const alTerminar = () => {
        if (lotesPedidos > 0) log(`[WA - ${orgId}] cola offline al día tras ${lotesPedidos} lotes extra`)
        cortar()
    }

    sock.ws.on('frame', alRecibir)
    sock.ws.on('CB:ib,,offline_preview', alEmpezar)
    sock.ws.on('CB:ib,,offline', alTerminar)

    return cortar
}

/** Desde cuántos segundos de atraso un mensaje de la cola offline se trata como recuperado (0 lo apaga). */
const RECUPERADO_DESDE_S = Number(process.env.INBOUND_RECUPERADO_DESDE_S ?? 600)

/**
 * ¿Es un mensaje que WhatsApp retuvo y entrega tarde? Baileys entrega lo de la cola offline como `append`
 * y lo en vivo como `notify`. Una reconexión normal también trae `append`, pero de segundos: por eso el piso.
 */
export function esMensajeRecuperado(type, atrasoS, desdeS = RECUPERADO_DESDE_S) {
    return desdeS > 0 && type === 'append' && atrasoS >= desdeS
}
