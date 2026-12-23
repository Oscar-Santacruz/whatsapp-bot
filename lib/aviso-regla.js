// Cuándo un chat de cliente quedó esperando respuesta. Solo reglas, sin base ni red: lo usa
// lib/aviso-clientes.js, que lee los mensajes y manda la señal.

// Lo que no pide nada. Un tipo que no esté acá cuenta como contenido: ante la duda se avisa. El álbum es solo el
// encabezado, sus fotos llegan como mensajes aparte.
const TIPOS_SIN_CONTENIDO = new Set([
    'sticker', 'gif', 'álbum', 'encReaction', 'pinInChat', 'keepInChat', 'pollUpdate', 'encEventResponse', 'placeholder',
    'secretEncrypted', // la edición de un mensaje que ya llegó
])

// Palabras que cierran una charla. "si" y "no" quedan afuera a propósito: suelen contestar una pregunta nuestra y ahí
// sí hay algo para hacer.
const CIERRES = new Set(
    ('ok oka okas okay okey oki okis dale gracias graciass perfecto perfect genial joya joyaa super excelente buenisimo ' +
        'barbaro impecable bien igualmente saludos abrazo entendido recibido jaja jajaja jajajaja jeje amen denada').split(' ')
)
// Acompañan a un cierre, pero solas pueden ser una respuesta ("nada", "mil") o un "ya lo hice" ("listo").
const ACOMPANAN = new Set('muchas muchisimas mil muy todo listo por'.split(' '))

/** ¿Es un "ok", un "gracias", un emoji o un sticker? Eso no espera respuesta. */
export function esTrivial({ tipo, texto }) {
    const conTexto = typeof texto === 'string' && texto.trim() !== ''
    if (TIPOS_SIN_CONTENIDO.has(tipo)) return tipo !== 'gif' || !conTexto
    // Una foto o un audio siempre cuentan, tengan o no texto abajo.
    if (tipo !== 'texto' && tipo !== 'respuesta') return false
    if (/[?¿]/.test(texto ?? '')) return false
    const palabras = String(texto ?? '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/\bde nada\b/g, 'denada')
        .match(/[\p{L}\p{N}]+/gu)
    // Sin letras ni números: solo emojis o signos.
    if (!palabras) return true
    return palabras.length <= 6 && palabras.some((p) => CIERRES.has(p)) && palabras.every((p) => CIERRES.has(p) || ACOMPANAN.has(p))
}

/**
 * Lo que mandó el cliente después de la última intervención del equipo, sin los cierres de charla.
 *
 * `mensajes`, del más viejo al más nuevo: `{ de: 'cliente' | 'equipo' | 'ignorado', tipo, texto, cuando, llegada }`.
 * Cualquier cosa que mande el equipo (también una reacción) da por atendido lo anterior. `cuando` es la hora de
 * envío; `llegada`, la hora en que entró al bot.
 */
export function sinResponder(mensajes) {
    const ultimaDelEquipo = mensajes.findLastIndex((m) => m.de === 'equipo')
    return mensajes.slice(ultimaDelEquipo + 1).filter((m) => m.de === 'cliente' && !esTrivial(m))
}

/** Resumen de lo que quedó sin responder en un chat, o null. */
export function pendienteDe(mensajes) {
    const lista = sinResponder(mensajes)
    if (lista.length === 0) return null
    return { cantidad: lista.length, desde: lista[0].cuando, primeraLlegada: lista[0].llegada, ultimaLlegada: lista.at(-1).llegada }
}

/**
 * ¿Ya toca avisar? Espera `esperaMs` desde el último mensaje, para juntar los que llegan seguidos y dar tiempo a
 * contestar; si el cliente no para de escribir, como mucho el triple desde el primero. Se mide por la llegada al
 * bot y no por la hora de envío: tras una reconexión entran juntos el mensaje viejo y la respuesta que ya tuvo.
 */
export function tocaAvisar(pendiente, ahora, esperaMs) {
    if (!pendiente) return false
    return ahora - pendiente.ultimaLlegada >= esperaMs || ahora - pendiente.primeraLlegada >= esperaMs * 3
}
