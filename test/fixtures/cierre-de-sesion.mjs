// Proceso hijo de test/logs-sin-claves.test.mjs. Carga lo mismo que index.js para conectar
// (lib/whatsapp.js) y hace que el libsignal que usa Baileys cierre, abra y descarte sesiones de cifrado,
// con dos cuentas inventadas y sin red. Las claves se generan acá en cada corrida: por stdout y stderr sale
// solo lo que loguea el código, y las claves reales van al padre por IPC para que las busque en esa salida.

import '../../lib/whatsapp.js'
import { addTransactionCapability, generateSignalPubKey, initAuthCreds } from '@whiskeysockets/baileys'
import { makeLibSignalRepository } from '@whiskeysockets/baileys/lib/Signal/libsignal.js'
import { Curve } from '@whiskeysockets/baileys/lib/Utils/crypto.js'
import libsignal from 'libsignal'
import pino from 'pino'

const logger = pino({ level: 'silent' })

function cuenta() {
    const datos = {}
    const almacen = {
        get: async (tipo, ids) => Object.fromEntries(ids.map((id) => [id, datos[tipo]?.[id]]).filter(([, v]) => v)),
        set: async (cambios) => {
            for (const [tipo, valores] of Object.entries(cambios)) Object.assign((datos[tipo] ??= {}), valores)
        }
    }
    const creds = initAuthCreds()
    const preKey = Curve.generateKeyPair()
    datos['pre-key'] = { 1: preKey }
    const keys = addTransactionCapability(almacen, logger, { maxCommitRetries: 1, delayBetweenTriesMs: 1 })
    return {
        datos,
        signal: makeLibSignalRepository({ creds, keys }, logger),
        // Lo que WhatsApp le entrega a quien quiere escribirle a esta cuenta.
        paquete: (preKeyId) => ({
            registrationId: creds.registrationId,
            identityKey: generateSignalPubKey(creds.signedIdentityKey.public),
            signedPreKey: {
                keyId: creds.signedPreKey.keyId,
                publicKey: generateSignalPubKey(creds.signedPreKey.keyPair.public),
                signature: creds.signedPreKey.signature
            },
            preKey: preKeyId && { keyId: preKeyId, publicKey: generateSignalPubKey(preKey.public) }
        })
    }
}

const bot = cuenta()
const contacto = cuenta()
const JID_BOT = '595900000001@s.whatsapp.net'
const JID_CONTACTO = '595900000002@s.whatsapp.net'

const claves = new Set()
function anotarClaves() {
    for (const { datos } of [bot, contacto]) {
        for (const { _sessions } of Object.values(datos.session ?? {})) {
            for (const s of Object.values(_sessions)) {
                claves.add(s.currentRatchet.ephemeralKeyPair.privKey)
                claves.add(s.currentRatchet.rootKey)
                for (const cadena of Object.values(s._chains)) {
                    if (cadena.chainKey.key) claves.add(cadena.chainKey.key)
                    for (const k of Object.values(cadena.messageKeys)) claves.add(k)
                }
            }
        }
    }
}

const recibidos = []
async function mandar(texto) {
    const { type, ciphertext } = await bot.signal.encryptMessage({ jid: JID_CONTACTO, data: Buffer.from(texto) })
    anotarClaves()
    const claro = await contacto.signal.decryptMessage({ jid: JID_BOT, type, ciphertext })
    recibidos.push(Buffer.from(claro).toString())
    anotarClaves()
}

// Sesión nueva sobre una abierta: "Closing session" del lado que escribe y del que recibe.
await bot.signal.injectE2ESession({ jid: JID_CONTACTO, session: contacto.paquete(1) })
await mandar('uno')
await bot.signal.injectE2ESession({ jid: JID_CONTACTO, session: contacto.paquete() })
await mandar('dos')
// Más de 40 cerradas: "Removing old closed session" al mandar.
for (let i = 0; i < 42; i++) {
    await bot.signal.injectE2ESession({ jid: JID_CONTACTO, session: contacto.paquete() })
    anotarClaves()
}
await mandar('tres')

// Los dos volcados a los que no se llega desde Baileys: "Session already closed" y "Opening session".
const [guardado] = Object.values(bot.datos.session)
const registro = libsignal.SessionRecord.deserialize(guardado)
const abierta = registro.getOpenSession()
registro.closeSession(abierta)
registro.closeSession(abierta)
registro.openSession(abierta)

process.send({ claves: [...claves], recibidos }, () => process.exit(0))
