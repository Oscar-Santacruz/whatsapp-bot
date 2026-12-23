// Cuándo un chat de cliente quedó esperando respuesta. Solo reglas, sin base ni red: lo usa
// lib/aviso-clientes.js, que lee los mensajes y manda la señal.

/** Lo que espera respuesta aunque no traiga texto: alguien lo mandó para que lo vean o lo escuchen. */
const TIPOS_CON_CONTENIDO = new Set([
    'texto', 'respuesta', 'imagen', 'video', 'nota de voz', 'audio', 'documento', 'ubicación', 'contacto', 'contactos',
    'encuesta', 'álbum',
])

// Palabras que, solas o juntas, cierran una charla. "si" y "no" quedan afuera a propósito: suelen contestar una
// pregunta nuestra y ahí sí hay algo para hacer.
const CIERRES = new Set(
    ('ok oka okas okay okey oki okis dale gracias graciass muchas muchisimas mil perfecto perfect listo genial joya ' +
        'joyaa super excelente buenisimo barbaro impecable bien muy de nada igualmente saludos abrazo entendido recibido ' +
        'jaja jajaja jajajaja jeje amen')
        .split(' ')
)

/** ¿Es un "ok", un "gracias", un emoji o un sticker? Eso no espera respuesta. */
export function esTrivial({ tipo, texto }) {
    if (!TIPOS_CON_CONTENIDO.has(tipo)) return true
    // Una foto o un audio siempre cuentan, tengan o no texto abajo.
    if (tipo !== 'texto' && tipo !== 'respuesta') return false
    if (/[?¿]/.test(texto ?? '')) return false
    const palabras = String(texto ?? '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .match(/[a-z0-9ñ]+/g)
    // Sin letras ni números: solo emojis o signos.
    if (!palabras) return true
    return palabras.length <= 6 && palabras.every((p) => CIERRES.has(p))
}

/**
 * Lo que quedó sin responder en un chat, o null.
 *
 * `mensajes`, del más viejo al más nuevo: `{ de: 'cliente' | 'equipo' | 'ignorado', tipo, texto, cuando, llegada }`.
 * Cualquier cosa que mande el equipo (también una reacción) da por atendido lo anterior. `cuando` es la hora de
 * envío; `llegada`, la hora en que entró al bot.
 */
export function pendienteDe(mensajes) {
    let pendiente = null
    for (const m of mensajes) {
        if (m.de === 'equipo') pendiente = null
        else if (m.de === 'cliente' && !esTrivial(m)) {
            pendiente = {
                cantidad: (pendiente?.cantidad ?? 0) + 1,
                desde: pendiente?.desde ?? m.cuando,
                primeraLlegada: pendiente?.primeraLlegada ?? m.llegada,
                ultimaLlegada: m.llegada,
            }
        }
    }
    return pendiente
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
