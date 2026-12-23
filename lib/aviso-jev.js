// ¿Los mensajes de un cliente esperan respuesta? Lo decide Jev (TypeSafe), un modelo que no escribe: lee la charla y
// devuelve una probabilidad. Lo usa lib/aviso-clientes.js para no despertar a Claude por un "perfecto, ya quedó" o un
// resumen automático (pedido del dueño del número personal, 23/12/2026, con su OK para mandarle esos textos).
//
// API directa de TypeSafe, con la misma variable que Flota y KuSystem (TYPESAFE_API_KEY). Sin SDK y con un solo
// intento. El host está fijo en el código. Sale el texto de los últimos mensajes y de qué lado está cada uno; no
// el nombre, el número ni el chat de quien escribe (lo que la persona haya puesto en el texto va tal cual).
//
// ANTE LA DUDA SE AVISA. Jev solo puede descartar, y solo si está seguro (UMBRAL). Caído, sin clave o con algo que
// no puede leer (un audio sin transcribir, una foto sin texto), la señal sale como sin Jev.

const JEV_URL = 'https://api.typesafe.ai/v1/systemone'
/** Versión fija: el alias `jev-latest` se mueve solo y cambia las probabilidades. Antes de cambiarla, medir con scripts/medir-jev.mjs. */
export const MODELO = 'jev-1.14.0'
/** Por debajo de esta probabilidad de "espera respuesta" no se avisa. TypeSafe sugiere 0,3 como un "no" firme. */
export const UMBRAL = 0.3
const TIMEOUT_MS = 5000
const MAX_TEXTO = 800

const INSTRUCCIONES =
    'Es una charla de WhatsApp entre un cliente y el equipo que le vende y le da soporte de sistemas, en Paraguay. ' +
    '`charla_previa` es lo que se venía hablando y `sin_responder`, lo último que escribió el lado del cliente, que el ' +
    'equipo todavía no contestó. ¿Alguien del equipo tiene que contestar o hacer algo por lo que dice `sin_responder`? ' +
    'Sí, si hay una pregunta, un pedido, un problema, un reclamo, una propuesta o una idea, sea o no sobre el sistema; si saluda o llama a alguien ' +
    'del equipo para empezar a hablar; si contesta algo que el equipo preguntó o manda datos o un archivo que el equipo ' +
    'necesita para seguir. No, si solo agradece, festeja o confirma que algo quedó bien; si cierra la charla; si acepta ' +
    'algo sin pedir nada más; si los del lado del cliente hablan entre ellos; o si es un aviso automático de un sistema ' +
    '(resumen de ventas, cierre de caja, recibo de sueldo, comprobante rechazado).'

/**
 * Solo de estos tipos el texto es lo que la persona escribió o dijo. En un contacto, una ubicación o un documento es
 * el nombre de alguien, una dirección o el nombre del archivo: a Jev le llega solo de qué tipo es.
 */
const CON_TEXTO_PROPIO = new Set(['texto', 'respuesta', 'imagen', 'video', 'gif', 'nota de voz', 'audio', 'encuesta'])

/** ¿Jev puede leerlo? Con algo ilegible adentro, un "no" suyo no alcanza para descartar. */
export function esLegible({ tipo, texto }) {
    return CON_TEXTO_PROPIO.has(tipo) && Boolean(texto?.trim()) && !/^\((\d+ s, )?sin transcribir\)$/.test(texto)
}

const limpio = (m) => ({
    de: m.de === 'ignorado' ? 'aviso automático' : m.de,
    // Una mención llega como `@<id>`: no le dice nada a Jev y es un identificador de la persona.
    texto: esLegible(m) ? m.texto.replace(/@\d{6,}/g, '@alguien').slice(0, MAX_TEXTO) : `[${m.tipo}]`,
})

/** El cuerpo del pedido, separado para que los tests puedan mirar qué sale. */
export function pedidoAJev({ previos, sinResponder }, modelo = MODELO) {
    return {
        model: modelo,
        state: { charla_previa: previos.map(limpio), sin_responder: sinResponder.map(limpio) },
        questions: { espera_respuesta: { type: 'noul', instructions: INSTRUCCIONES } },
    }
}

/**
 * Corre `fn(signal)` con un tope de tiempo que cubre también la lectura del cuerpo. No es `AbortSignal.timeout`: esa
 * señal se la puede llevar el recolector de memoria mientras se lee el cuerpo, y el corte llega recién a los 5 minutos.
 */
export async function conTope(ms, fn) {
    const control = new AbortController()
    const reloj = setTimeout(() => control.abort(new DOMException('sin respuesta a tiempo', 'TimeoutError')), ms)
    try {
        return await fn(control.signal)
    } finally {
        clearTimeout(reloj)
    }
}

/** Probabilidad (0 a 1) de que haya que contestar. Tira si Jev falla, con un texto fijo: nunca lleva el cuerpo ni la clave. */
export function probabilidadDeEsperar(charla, { apiKey, modelo = MODELO }) {
    return conTope(TIMEOUT_MS, async (signal) => {
        // El mensaje original de un error puede repetir un header (la clave, si vino con un salto de línea).
        const falla = (e) => {
            throw new Error(e?.name === 'TimeoutError' ? 'sin respuesta a tiempo' : 'error de red o clave inválida')
        }
        const res = await fetch(JEV_URL, {
            method: 'POST',
            headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
            body: JSON.stringify(pedidoAJev(charla, modelo)),
            redirect: 'error',
            signal,
        }).catch(falla)
        if (!res.ok) {
            // El cuerpo de un error puede repetir el pedido, que lleva mensajes: solo se informa el status.
            await res.body?.cancel().catch(() => {})
            throw new Error(`respondió ${res.status}`)
        }
        const cuerpo = await res.json().catch((e) => (e?.name === 'TimeoutError' ? falla(e) : null))
        const p = cuerpo?.answers?.espera_respuesta?.noul
        if (typeof p !== 'number' || !(p >= 0 && p <= 1)) throw new Error('no devolvió una probabilidad')
        return p
    })
}
