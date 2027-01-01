---
paths:
  - "lib/queue.js"
  - "lib/quoted.js"
  - "lib/message-actions.js"
  - "lib/batch*.js"
  - "test/queue-*.test.mjs"
  - "test/store-quoted.test.mjs"
  - "test/batch-items.test.mjs"
---

# Cola de envíos

## Anti-ban (lib/queue.js)
- Cada org tiene su propio worker loop (`workers` Map por `orgId`); la regulación es **por sesión/número**, no global.
- Cada mensaje pasa por `humanLikeSend`: `presenceSubscribe` → 400-1200ms → `composing` → 1500-3500ms → `paused` → envío.
- Entre mensajes consecutivos: random entre `SEND_DELAY_MIN_MS` y `SEND_DELAY_MAX_MS` (default 5-10s).
- Ratio actual con defaults: ~20 mensajes / 5 minutos por sesión.

## Envíos que WhatsApp rechaza (lib/queue.js, `handleServerRejection`)
- `sendMessage` vuelve cuando el mensaje sale del socket, no cuando el servidor lo acepta, y Baileys emite el eco propio enseguida: el envío queda `sent` y el panel lo muestra como mandado aunque después WhatsApp lo rechace y no le llegue a nadie. El rechazo llega como `messages.update` con `status: ERROR` y el código en `messageStubParameters` (479 en grupos: sender key o sesión vieja de algún dispositivo).
- **El reenvío es opt-in por sesión**: `org_settings.reenviar_rechazos` en `bot.db` (sin fila = apagado), que se prende y apaga desde el admin de flota (`GET/PUT /api/org-settings/:orgId`). Apagado, un rechazo deja el envío `failed` y no sale nada más.
- **Solo cuenta un rechazo que llega a los pocos minutos** (`REJECTION_RESEND_WINDOW_MS`, 5 min desde `sent_at`) de un envío `sent`. Uno más viejo, o de un envío que no está `sent`, se loguea (`rechazo tardío de #N …: no se reenvía`) y no cambia nada. Al reconectar, WhatsApp puede volver a mandar ERROR de mensajes de hace días: el 03/11/2026, en ROWILL, eso reencoló 85 textos del 27/10 y salieron otra vez a 49 grupos de choferes (los textos no dependen del archivo purgado, así que nada los frenaba).
- Ese evento marca el envío `failed` con `rechazado por WhatsApp (<código>)` y lo loguea. En un grupo, la primera vez olvida la `sender-key-memory` del grupo y lo reencola (`rejected_resends`), así Baileys reparte la sender key de nuevo a todos los dispositivos. El original no le llegó a nadie: el reenvío no duplica (el panel sí ve un segundo eco con otro id).

## Miniaturas de imágenes
- `POST /send-image` acepta `preview` opcional con `jpegThumbnail` (JPEG en base64 de hasta 32 KiB), `width` y `height` (dimensiones del original en píxeles). Si falta o no pasa los controles, Baileys genera su miniatura habitual. La cola guarda la vista en `metadata_json.imagePreview` hasta que se purga el archivo. No aplica a lotes.

## Respuesta citada (lib/quoted.js)
- `/send` y `/send-batch` aceptan `quotedMessageId`: el texto sale como respuesta a ese mensaje, en todas las sesiones. Baileys cita con `sendMessage(jid, content, { quoted })` (key + message del store, con el `participant` en grupos); puesto dentro del contenido lo ignora. `/send-image` también lo acepta.
- `/send` y `/send-image` aceptan además `quotedJobId`: el `jobId` que devolvió un envío anterior de la misma sesión. Sirve para responderle a un mensaje propio recién encolado, cuyo id de WhatsApp todavía no existe (flota manda la tarjeta de un comprobante rechazado y la foto del comprobante como respuesta a la tarjeta). La cola guarda el id con el que salió cada envío (`outgoing_queue.sent_message_id`) y, como una sesión sale en orden, lo resuelve cuando le toca al que cita. Si el envío citado falló, es de otra sesión o de otro chat, el mensaje sale igual, sin cita, y queda en el log (`no salió por esta sesión` / `no tengo el mensaje … para citarlo`).
- Sólo se cita un mensaje del chat de destino. En un privado el mensaje puede haber llegado con el jid `@lid` y la respuesta salir por el número: se busca por id entre los `@lid` de la sesión y se cita si ese LID es el mismo contacto (store local de Baileys).
- Si el mensaje no es de ese chat o ya se limpió del store (7 días), la respuesta sale igual, sin cita, y queda un `no tengo el mensaje … para citarlo` en el log. Con `quoteRequired: true` en `/send`, en cambio, no sale: el envío queda `failed`.

## Borrar mensajes y vaciar la cola
- `POST /delete` `{ orgId, items: [{ jid, messageId }] }` (hasta 200): borra para todos mensajes propios ya enviados. Cada ítem es un envío `kind = 'delete'` de la cola (misma pausa anti-ban, sin presencia ni resolución del número: `jid` tiene que ser el chat exacto). Devuelve un `jobId` por ítem para `GET /api/job/:jobId`. WhatsApp solo deja borrar para todos dentro de su ventana (unos 2 días).
- `POST /api/queue/cancel` `{ orgId, jobId? }`: sin `jobId` lo `pending` de la sesión queda `failed` con `cancelado a mano`; con `jobId`, solo ese envío. No exige la sesión conectada: es para limpiar antes de volver a vincularla.
- `GET /api/queue-summary` (cuánto espera por sesión) y `GET /api/queue/:orgId` (los `pending`/`sending`, sin el archivo y con el texto recortado a 300): los usa la pantalla de la cola del admin de flota.

## Acciones sobre un mensaje que ya existe (lib/message-actions.js)
- `POST /message-action` `{ orgId, jid, messageId, action, phone?, emoji?, text?, to? }`: `react` (emoji vacío la saca), `edit`, `delete` o `forward`. Lo usa KuSystem. Va por la cola y devuelve `jobId`.
- La key del mensaje sale del store (7 días), nunca de quien llama: con otro jid WhatsApp acepta el envío y en los teléfonos no pasa nada. Solo vale si el mensaje es de ese chat (por jid, o por teléfono cuando uno de los dos es `@lid`), porque el id lo elige el teléfono que manda y dos chats pueden repetirlo. 410 si no está o es de otro chat.
- Editar y borrar, solo mensajes propios (422), y editar solo textos. WhatsApp muestra la edición hasta unos 15 minutos después de mandado y el borrado hasta unos 2 días: fuera de eso sale igual y no cambia nada en los otros teléfonos. El plazo lo controla quien llama.
- Una edición o una reacción que WhatsApp rechaza no se reenvía: pisaría a una más nueva. Lo que se borró o editó desde un teléfono no se actualiza en el store, así que reenviarlo manda el original: quien llama tiene que controlarlo.
- Reenviar lleva solo el contenido visible del mensaje: uno de grupo trae además claves de cifrado, y uno de ver una vez no se reenvía.
- `POST /send-contact` `{ orgId, phone, name, contactPhone }`: una tarjeta de contacto.
