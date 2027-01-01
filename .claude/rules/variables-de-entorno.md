---
paths:
  - "index.js"
  - "Dockerfile"
---

# Variables de entorno

## Configuración por env (`.env`)
Defaults documentados al lado de cada variable:

| Variable | Default | Descripción |
|---|---|---|
| `PORT` | `3001` | HTTP server port |
| `API_TOKEN` | `test-secret-local` | Token de auth para endpoints internos |
| `SEND_DELAY_MIN_MS` | `5000` | Mínimo (ms) del delay random entre mensajes consecutivos por org. **Bajarlo aumenta riesgo de ban.** |
| `SEND_DELAY_MAX_MS` | `10000` | Máximo (ms). Si MIN > MAX, vuelve a defaults con warn. |
| `ORG_INBOUND_ROUTES` | — | JSON `{ "<orgId>": { "url", "secret" } }`. Ruteo del webhook omnichannel por sesión, para que cada producto reciba lo suyo. **Gana** sobre la ruta registrada por la app. Roto o ausente → se ignora el mapa entero: cada org cae a su ruta registrada o, si no tiene, al default. |
| `ORG_INBOUND_ALLOW_LOCAL` | — | `1` deja registrar rutas a hosts locales (`localhost`, `127.x`, `0.0.0.0`, `[::1]`). Solo para tests y desarrollo: en producción no se define. |
| `DATA_DIR` | cwd (sesiones) / `./data` (base) | Dónde viven las sesiones de Baileys (`auth_info_baileys_<orgId>/`) y `bot.db` (cola de envíos, store de mensajes y rutas registradas). En producción tiene que apuntar al disco persistente (el que Render monta en `/app/auth_info_baileys`): fuera de ahí, sesiones y rutas se pierden en cada deploy. |
| `ORG_INBOUND_WEBHOOK_URL` | — | Endpoint del panel para las orgs **sin** ruta propia (hoy: flota) |
| `ORG_INBOUND_WEBHOOK_SECRET` | — | HMAC secret de ese destino por defecto |
| `ORG_INBOUND_RESOLVE_PARTICIPANT_PN` | — | orgIds separados por coma a los que el webhook omnichannel les completa `participantPn` en grupos cuando WhatsApp manda al participante sólo como LID (sale de la metadata del grupo) y busca el nombre en la agenda. Para las demás sesiones el payload no cambia. Hoy: `asemara`. |
| `ORG_INBOUND_STATUS_EVENTS` | — | orgIds separados por coma que además reciben `message.status` (header `X-Wa-Event: message.status`): `status` `error` con el `errorCode` de WhatsApp cuando el servidor rechaza un envío, y `delivered` la primera vez que llega a alguien. `sendMessage` resuelve sin esperar al servidor, así que sin esto un rechazo no se ve. El rechazo se loguea siempre, para todas las sesiones (`WhatsApp rechazó el envío …`). Hoy: `asemara`. |
| `BAILEYS_LOG_LEVEL` | `warn` | Nivel del logger de Baileys (pino). En `silent` se perdían los avisos de rechazo (479, 463) y de descifrado. |
| `SUPABASE_URL` / `SUPABASE_SERVICE_ROLE_KEY` | — | Para upload de media |
| `PRIVATE_ORG_IDS` | — | orgIds separados por coma cuyas conversaciones no salen del bot (única excepción, solo para los chats que el dueño puso en su lista de clientes: "Señal a Claude"): ningún webhook (clásico ni omnichannel, tampoco `/api/admin/replay`) y el history sync del vínculo se guarda en `message_store` en vez de reenviarse. Para sesiones que solo se leen por el MCP. **Tiene que estar antes de vincular**: si no, el primer history sync ya viaja al destino por defecto (flota). |
| `MCP_TOKEN` | — | Token del MCP de solo lectura (`/mcp`), distinto de `API_TOKEN`. Sin él, `/mcp` responde 404. |
| `MCP_ORG_IDS` | — | orgIds separados por coma que el MCP puede leer. Cualquier otra sesión no existe para él. Sin él, `/mcp` responde 404. |
| `MCP_TIMEZONE` | `America/Asuncion` | Zona en la que el MCP muestra las horas. |
| `MCP_ENVIO` | — | `off` apaga `enviar_mensaje` del MCP para todas las sesiones. |
| `MCP_ENVIO_ORG_IDS` | — | orgIds que pueden mandar por el MCP. Sin definir: cada sesión que esté a la vez en `MCP_ORG_IDS` y en `PRIVATE_ORG_IDS` (hoy `oscar-personal`). Definida y vacía: ninguna. |
| `MCP_ENVIO_POR_MIN` / `MCP_ENVIO_POR_HORA` | `3` / `20` | Tope de envíos por el MCP, por sesión (textos y archivos juntos). Aparte de la pausa anti-ban de la cola. |
| `MCP_ARCHIVO_MAX_MB` | `16` | Tamaño máximo de un archivo de `enviar_archivo` (base64 o link). |
| `MCP_ARCHIVO_URL_TIMEOUT_S` | `60` | Tiempo máximo de la descarga entera de un link de `enviar_archivo`. |
| `TRANSCRIPCION_API_URL` | — | Base de un servicio con la API de transcripción de OpenAI (`POST <url>/audio/transcriptions`), p. ej. `https://api.groq.com/openai/v1` o `https://api.openai.com/v1`. Con esta y la clave, `ver_adjunto` transcribe notas de voz. Sin las dos, apagado. **Manda el audio a ese proveedor.** |
| `TRANSCRIPCION_API_KEY` | — | Clave de ese servicio. |
| `TRANSCRIPCION_MODELO` | `whisper-large-v3-turbo` | Modelo (Groq: `whisper-large-v3-turbo`; OpenAI: `whisper-1` o `gpt-4o-mini-transcribe`). |
| `TRANSCRIPCION_IDIOMA` | `es` | Idioma que se le indica al servicio. Vacío = que lo detecte. |
| `AVISO_ORG_ID` | — | Sesión cuyos chats de clientes se miran para avisarle a Claude (ver "Señal a Claude" en `aviso-a-claude.md`). Tiene que estar en `MCP_ORG_IDS`. |
| `TYPESAFE_API_KEY` | — | Clave de Jev, el filtro de la señal (ver "Señal a Claude" en `aviso-a-claude.md`). Mismo nombre que en Flota y KuSystem. Sin ella se avisa por todo lo que no sea un "ok" o un "gracias". |
| `AVISO_RUTINA_ID` / `AVISO_RUTINA_TOKEN` | — | La rutina de Claude que se dispara (`trig_…`) y su token, que se genera en la web de rutinas y solo sirve para dispararla. Regenerarlo anula el anterior. |
| `AVISO_ESPERA_S` | `180` | Segundos sin respuesta antes de avisar (mínimo 30). |
| `AVISO_HORARIO` | `8-21` | Horas en que se avisa, en `MCP_TIMEZONE`. Lo de la noche sale junto a la mañana. |
| `COMPROBANTES_TITULAR` | — | A nombre de quién tiene que estar el pago para contestar solo un comprobante, como lo muestra el banco y separado por comas (ver "Respuesta automática a un comprobante" en `comprobantes.md`). Sin esto no se contesta. |
| `AVISO_MAX_POR_HORA` | `10` | Tope de señales por hora, de 1 a 30. La API acepta 30 por rutina, y cada una abre una sesión que gasta del plan. |
| `RATE_LIMIT_TRUST_PROXY` | `loopback, linklocal, uniquelocal` | Valor de `trust proxy` de Express: de quién se cree `X-Forwarded-For` para saber la IP del pedido. Con el default, solo de una dirección local o privada (el balanceador de Render, los contenedores de Oracle). |
| `RATE_LIMIT_AUTH_FALLOS` | `10` | Respuestas 401 (API o MCP) que aguanta una IP por ventana. Pasado eso, esa IP recibe 429 en todo (salvo `/health`) y gana una prueba más cada `ventana / fallos`. `0` lo apaga. |
| `RATE_LIMIT_AUTH_VENTANA_S` | `900` | Ventana de esos fallos, en segundos. |
| `RATE_LIMIT_ENVIO_POR_MIN` | `300` | Por org: `/send`, `/send-image`, `/send-document`, `/send-video`, `/send-audio`, `/send-sticker`, `/send-location`, `/send-contact`, `/send-batch`, `/delete`, `/message-action`, `/publish-status`. |
| `RATE_LIMIT_SEND_SYNC_POR_MIN` | `10` | Por org: `/send-sync` (sin cola ni anti-ban). |
| `RATE_LIMIT_PRESENCIA_POR_MIN` | `120` | Por org: `/presence`. |
| `RATE_LIMIT_CONSULTA_WA_POR_MIN` | `60` | Por org: `/profile-picture`, `/groups`, `/group-participants` (le preguntan a WhatsApp). |
| `RATE_LIMIT_LECTURA_POR_MIN` | `3000` | Por org: lecturas de la base (`/api/status`, `/api/job`, `/api/batch`, `/api/queue*`, `/api/contacts`, los GET de ajustes, rutas y webhooks, `/api/admin/message-store`, `/api/session/export`). |
| `RATE_LIMIT_CONFIG_POR_MIN` | `30` | Por org: `PUT /api/org-inbound-routes`, `PUT /api/org-settings`, `POST`/`DELETE /api/inbound-webhooks`, `/api/queue/cancel`, `/api/admin/replay`, `/api/session/import`. |
| `RATE_LIMIT_SESION_POR_MIN` | `20` | Por org: `/api/connect`, `/logout`, `/api/session/release`, `/api/session/load`. |
| `RATE_LIMIT_PAIR_POR_10_MIN` | `5` | Por org, cada 10 minutos: `/api/pair`. |
| `RATE_LIMIT_MCP_POR_MIN` | `120` | `/mcp` con el token bueno (un solo cupo). |
