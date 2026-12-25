---
paths:
  - "lib/org-inbound-webhook.js"
  - "lib/inbound-route.js"
  - "lib/inbound-webhook.js"
  - "lib/libsignal-logs.js"
  - "lib/message-status.js"
  - "test/*org-inbound-*.test.mjs"
  - "test/inbound-route.test.mjs"
  - "test/logs-sin-claves.test.mjs"
---

# Webhook entrante y ruteo por sesión

## Antes de tocar `lib/org-inbound-webhook.js`
- El panel del SAAS (alquilacar.app) espera `media` como **objeto único** con la forma `{ tipo, storagePath, mimeType, sizeBytes, durationMs }` (ver commit `c3dea05`).
- En Baileys un mensaje tiene a lo sumo un tipo de media (image/video/audio/document/sticker), así que el objeto único es coherente.
- **No revertir** ese contrato a array sin coordinar con el consumidor — el validador del backend descarta arrays y deja `media_*` en NULL aunque el binario ya esté en Storage.
- **Este bot le da conversaciones a DOS productos**: flota (AlquilaCar) y KuSystem. El destino se resuelve por org, con tres fuentes de más a menos fuerte: (1) `ORG_INBOUND_ROUTES` (env; manda el operador), (2) la ruta **registrada** por la app dueña de la sesión, (3) `ORG_INBOUND_WEBHOOK_URL` (lo que no está mapeado; hoy flota). Antes era una sola URL global y las sesiones de KuSystem caían igual en flota, que responde 200 e ignora los orgId que no conoce: sus mensajes se perdieron durante meses sin un solo error en los logs.
- **Ruta registrada por la app** (`lib/inbound-route.js`, tabla `org_inbound_routes` de `bot.db`): `PUT /api/org-inbound-routes/:orgId` con `{ url, secret }`. KuSystem la llama sola al vincular la línea de un tenant (el POST de conectar, o el status mientras hay un QR a la vista), y así una org nueva no exige tocar `ORG_INBOUND_ROUTES` en Render: sin eso, una org que nadie sumó no falla, pierde mensajes en silencio. La URL tiene que ser https y no puede ser un host local (salvo `ORG_INBOUND_ALLOW_LOCAL=1`, para tests y desarrollo): un KuSystem de desarrollo apuntando a este bot registraría `http://localhost` y dejaría a la org sin destino. Vive en `DATA_DIR`, o sea en el disco: sobrevive a los deploys.
- **Mirar el ruteo antes de adivinar**: `GET /api/org-inbound-routes/:orgId` devuelve `{ source: 'env' | 'registered' | 'default' | 'none', host }` (nunca el secret ni el path), y `GET /api/status/:orgId` suma `inboundRouted` (`true` = ruta propia, `false` = cae al default, `null` = no se pudo leer la base). La entrega y el diagnóstico salen de la misma función (`resolveRoute`): no pueden discrepar. Si leer la ruta registrada falla, la entrega **no** cae al default (mandaría los mensajes de KuSystem a flota): el mensaje se pierde con un error a la vista en el log. Una entrega rechazada se loguea con el host de destino.
- **Rotar el secret de KuSystem** deja con el viejo a las rutas registradas: hay que volver a registrarlas (la app lo hace al vincular la línea) o ponerlas en `ORG_INBOUND_ROUTES`, que manda.
- El modo de falla de este archivo es **silencioso**: una entrega mal ruteada devuelve 200 igual. Por eso el ruteo tiene test (`npm test`) y por eso un `ORG_INBOUND_ROUTES` roto se ignora entero y cae al default en vez de tirar. Correr `npm test` antes de pushear cambios acá.
- **Nada opcional puede frenar la entrega.** La foto de perfil y la metadata de grupo son consultas a WhatsApp con el timeout de Baileys (60 s), y con contactos nuevos a veces no vuelven: esperarlas demoraba un minuto el primer mensaje de cada conversación (y con él la respuesta del bot de captación de KuSystem). Van con `withinBudget` (2,5 s); si no llegan, el payload sale con `null` y la consulta termina en segundo plano llenando el caché. Sólo el primer mensaje espera el tope: los que llegan con la consulta de la foto todavía abierta salen sin esperar, y un timeout se recuerda 10 min (`FAILED_TTL_MS`) para no repreguntar en cada mensaje. La foto se pide en paralelo con la subida del media. Una demora de preparación ≥ 3 s se loguea con el desglose por paso (`preparación lenta`), y un mensaje en vivo que Baileys entrega ≥ 15 s tarde, como `mensaje recibido Ns después de enviado`.
- **Ningún log puede llevar claves de WhatsApp** (`lib/libsignal-logs.js`, lo carga `lib/whatsapp.js`): libsignal loguea con `console.info` la sesión de cifrado entera al cerrarla, abrirla o descartarla (`Closing session: SessionEntry { … }`), con `privKey`, `rootKey` y `chainKey` en claro. El módulo hace que salga `<SessionEntry [baseKey=…]>`, en una línea. Lo cubre `test/logs-sin-claves.test.mjs`, que corre el libsignal instalado y busca cada clave en la salida. Cubre `console.*`, no pino ni JSON: no pasarles una sesión, ni loguear `creds` o claves de `state.keys`, que salen enteros.
- No loguear `ORG_INBOUND_ROUTES` ni `err.message` de su `JSON.parse`: el valor tiene secrets adentro y Node cita un pedazo del input cuando la basura está al principio. Lo mismo vale para el body del `PUT /api/org-inbound-routes`: un JSON roto responde 400 sin citarlo (`entity.parse.failed`), porque body-parser copia un pedazo del texto y ahí viaja un secret.
