// Las sesiones de cifrado de libsignal no se imprimen enteras en el log.
//
// libsignal (la usa Baileys) hace `console.info("Closing session:", session)` al cerrar una sesión, y lo
// mismo al abrirla o descartarla (src/session_record.js). La clase trae un `inspect()` que la resume, pero
// Node dejó de llamarlo en la versión 11: hoy solo mira `util.inspect.custom`. Sin él, console imprimía el
// objeto completo, con privKey, rootKey y las chainKey en claro.
//
// Acá se le pone ese método con el resumen de la propia librería, `<SessionEntry [baseKey=…]>`: la baseKey
// es pública (viaja sin cifrar en el primer mensaje) y alcanza para saber de qué sesión habla el aviso. Solo
// cambia cómo se imprime: ni los datos, ni el cifrado, ni lo que se guarda.
//
// `libsignal` no está en package.json a propósito: tiene que ser la misma copia que carga Baileys. Si una
// versión nueva cambia esta clase, falla la carga (y con ella el CI) en vez de volver a imprimir claves.

import { inspect } from 'node:util'
import libsignal from 'libsignal'

const SessionEntry = libsignal.SessionRecord.createEntry().constructor

if (SessionEntry.name !== 'SessionEntry' || !Object.hasOwn(SessionEntry.prototype, 'toString')) {
    throw new Error('libsignal-logs: SessionEntry no es la esperada; ¿cambió la versión de libsignal?')
}

SessionEntry.prototype[inspect.custom] = function () {
    return this.toString()
}
