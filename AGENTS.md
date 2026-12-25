# AGENTS.md

Instrucciones para agentes (Claude Code, Codex, etc) trabajando en este repo.

## Stack
- Node.js 22 (ESM)
- Express + Baileys (WhatsApp)
- better-sqlite3 (cola de envíos, store de mensajes)
- Supabase (storage de media + service-role)
- Dotenv para configuración

## Deploy workflow (auto-deploy on-commit ACTIVADO)

El servicio de Render tiene **auto-deploy activado**: mergear/pushear a `main` ya
dispara el deploy solo. Para saltarlo en un commit (docs, etc), incluir
`[skip render]` en el mensaje.

1. `git commit` con conventional commits en español o inglés (sin `Co-Authored-By`).
2. `git push origin main` → Render deploya automáticamente.
3. Redeploy forzado o rollback, si hace falta:
   ```bash
   render deploys create srv-d91iqr8js32c739g3ipg --confirm
   ```
   - Service: `whatsapp-bot-iptest` (es el PRODUCTIVO pese al sufijo "iptest":
     tiene el disco de sesiones Baileys en `/app/auth_info_baileys` y flota lo
     consume vía `WHATSAPP_BOT_URL=https://whatsapp-bot-iptest.onrender.com`)
   - Service ID: `srv-d91iqr8js32c739g3ipg`
   - URL: https://whatsapp-bot-iptest.onrender.com
   - Render CLI binary: `/c/Users/Oscar/go/bin/render` (Windows/Git Bash)

No hay paso de build (`npm start` directo desde `index.js`).

### Oracle (instancia nueva, en migración)
- El contenedor `whatsapp-bot-nuevo` en el server Oracle se despliega solo con `app-cd@whatsapp-bot-nuevo.timer`: toma el último commit de `main` **si vino de una PR mergeada** y el workflow `ci.yml` (job `Test` en un runner de GitHub y job `Build` en `oracle-ci`) pasó. Un push directo a `main` lo despliega Render pero **no** Oracle: los cambios van por PR.
- El deploy es `deploy-single` (una sola instancia: para el contenedor viejo y después arranca el nuevo, nunca dos con la misma sesión). Si `/health` no vuelve con al menos las mismas sesiones conectadas, vuelve solo a la imagen anterior. Rollback a mano: `sudo deploy-single whatsapp-bot-nuevo rollback`. Detalle en el repo `oracle-server`.
- **Merge sin despliegue**: cada merge a `main` con el CI en verde reinicia el bot y corta WhatsApp unos segundos, aunque solo cambie un doc. Si la PR no toca lo que corre en producción (docs, `test/`, `.github/`), poné `[skip ci] [skip render]` en el mensaje del squash: sin corrida de push, `app-cd` no despliega y el cambio viaja con el próximo merge de código. Antes, dos cosas: el CI de la PR en verde (si es solo docs no corre) y el último merge de código ya desplegado, porque `app-cd` mira solo la punta de `main` y lo dejaría sin salir hasta el merge siguiente.

## Reglas de commits
- Conventional commits (`feat:`, `fix:`, `chore:`, etc) con scope cuando aplique (`feat(queue): ...`).
- NO usar `--no-verify`, NO agregar `Co-Authored-By`, NO amend salvo pedido explícito.
- Preferir commits chicos y atómicos sobre uno grande mixto.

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
| `AVISO_ORG_ID` | — | Sesión cuyos chats de clientes se miran para avisarle a Claude (ver "Señal a Claude"). Tiene que estar en `MCP_ORG_IDS`. |
| `TYPESAFE_API_KEY` | — | Clave de Jev, el filtro de la señal (ver "Señal a Claude"). Mismo nombre que en Flota y KuSystem. Sin ella se avisa por todo lo que no sea un "ok" o un "gracias". |
| `AVISO_RUTINA_ID` / `AVISO_RUTINA_TOKEN` | — | La rutina de Claude que se dispara (`trig_…`) y su token, que se genera en la web de rutinas y solo sirve para dispararla. Regenerarlo anula el anterior. |
| `AVISO_ESPERA_S` | `180` | Segundos sin respuesta antes de avisar (mínimo 30). |
| `AVISO_HORARIO` | `8-21` | Horas en que se avisa, en `MCP_TIMEZONE`. Lo de la noche sale junto a la mañana. |
| `COMPROBANTES_TITULAR` | — | A nombre de quién tiene que estar el pago para contestar solo un comprobante, como lo muestra el banco y separado por comas (ver "Respuesta automática a un comprobante"). Sin esto no se contesta. |
| `AVISO_MAX_POR_HORA` | `10` | Tope de señales por hora, de 1 a 30. La API acepta 30 por rutina, y cada una abre una sesión que gasta del plan. |
| `RATE_LIMIT_TRUST_PROXY` | `loopback, linklocal, uniquelocal` | Valor de `trust proxy` de Express: de quién se cree `X-Forwarded-For` para saber la IP del pedido. Con el default, solo de una dirección local o privada (el balanceador de Render, los contenedores de Oracle). |
| `RATE_LIMIT_AUTH_FALLOS` | `10` | Respuestas 401 (API o MCP) que aguanta una IP por ventana. Pasado eso, esa IP recibe 429 en todo (salvo `/health`) y gana una prueba más cada `ventana / fallos`. `0` lo apaga. |
| `RATE_LIMIT_AUTH_VENTANA_S` | `900` | Ventana de esos fallos, en segundos. |
| `RATE_LIMIT_ENVIO_POR_MIN` | `300` | Por org: `/send`, `/send-image`, `/send-document`, `/send-video`, `/send-audio`, `/send-sticker`, `/send-location`, `/send-batch`, `/delete`, `/publish-status`. |
| `RATE_LIMIT_SEND_SYNC_POR_MIN` | `10` | Por org: `/send-sync` (sin cola ni anti-ban). |
| `RATE_LIMIT_PRESENCIA_POR_MIN` | `120` | Por org: `/presence`. |
| `RATE_LIMIT_CONSULTA_WA_POR_MIN` | `60` | Por org: `/profile-picture`, `/groups`, `/group-participants` (le preguntan a WhatsApp). |
| `RATE_LIMIT_LECTURA_POR_MIN` | `3000` | Por org: lecturas de la base (`/api/status`, `/api/job`, `/api/batch`, `/api/queue*`, `/api/contacts`, los GET de ajustes, rutas y webhooks, `/api/admin/message-store`, `/api/session/export`). |
| `RATE_LIMIT_CONFIG_POR_MIN` | `30` | Por org: `PUT /api/org-inbound-routes`, `PUT /api/org-settings`, `POST`/`DELETE /api/inbound-webhooks`, `/api/queue/cancel`, `/api/admin/replay`, `/api/session/import`. |
| `RATE_LIMIT_SESION_POR_MIN` | `20` | Por org: `/api/connect`, `/logout`, `/api/session/release`, `/api/session/load`. |
| `RATE_LIMIT_PAIR_POR_10_MIN` | `5` | Por org, cada 10 minutos: `/api/pair`. |
| `RATE_LIMIT_MCP_POR_MIN` | `120` | `/mcp` con el token bueno (un solo cupo). |

## Vincular desde el navegador y MCP de solo lectura (lib/pagina-vincular.js, lib/mcp.js, lib/private-orgs.js)
- `GET /vincular[?org=<orgId>]`: página sin secretos que pide el `API_TOKEN` y con él llama a `/api/connect` + `/api/status/:orgId` (QR) o a `/api/pair` (código). El token queda en la memoria de la pestaña, nunca en la URL. En Oracle el bot escucha solo en `127.0.0.1:3005`: se abre con un túnel SSH (`ssh -L 3005:127.0.0.1:3005 …` y `http://localhost:3005/vincular`).
- `POST /mcp` y `POST /mcp/:token`: MCP por *streamable HTTP* sin estado (JSON-RPC, respuesta `application/json`, sin SSE ni sesión). Un lote JSON-RPC se atiende en serie y con un solo adjunto, para que varios archivos no sumen memoria. Token por `Authorization: Bearer` o en la ruta, para clientes que solo piden la URL (conectores propios de Claude): en ese caso **la URL es la contraseña** y no puede quedar en ningún access log.
- Herramientas de lectura, solo sobre las sesiones de `MCP_ORG_IDS`: `listar_chats`, `leer_chat`, `buscar_mensajes`, `ver_adjunto`, `descargar_adjunto`, `ver_contacto`. Ninguna marca como leído, borra ni cambia nada.
- **Las únicas que escriben son `enviar_mensaje` y `enviar_archivo`** (lib/mcp-envio.js). `enviar_mensaje` la pidió el dueño del número personal el 18/12/2026: manda un texto real a un chat o a un grupo que el bot ya conoce. Solo existe (y solo aparece en `tools/list`) para las sesiones habilitadas (`MCP_ENVIO_ORG_IDS`, o MCP ∩ privadas por defecto; `MCP_ENVIO=off` la apaga). Exige `confirmadoPorElUsuario: true`, sale por la cola con la pausa anti-ban, tiene tope propio por sesión y cada envío queda en la tabla `mcp_envios` y en el log (`[mcp-envio <org>] encolado #<job> a <jid>`, sin el texto). `clientes_aviso` cambia una lista propia del bot (quién es cliente, ver "Señal a Claude"), también con `confirmadoPorElUsuario`; no manda nada por WhatsApp. No agregar otras herramientas que escriban sin que lo pida el dueño de la sesión.
- **`enviar_archivo`** (pedida el 19/12/2026; lib/mcp-archivo.js arma el archivo): foto, video, audio o documento, con texto opcional abajo (el audio no lleva). Mismos controles que `enviar_mensaje` (mismas sesiones, `confirmadoPorElUsuario`, mismo destino válido, misma cola, **el mismo tope**, registro en `mcp_envios` con `tipo` y `bytes`, y el mismo anti-repetido de 2 min sobre el hash del archivo + texto). El archivo llega como `contenidoBase64` (también data URI) o `url`; nunca se lee un archivo del disco del bot. Tope `MCP_ARCHIVO_MAX_MB` (16) y como mucho 2 archivos armándose a la vez (cada uno ocupa decenas de MB de heap). El mimetype sale del contenido (cabecera del archivo) antes que de lo declarado; lo que WhatsApp no muestra como foto (jpg, png, webp), video (mp4, 3gp) o audio (mp3, ogg, m4a, aac, amr) solo sale como `documento`.
- **La descarga de `url` es la parte delicada** (el bot ve la red de Tailscale, Docker y la metadata de la nube): solo https al 443 y sin usuario en la URL; se resuelve el nombre y se rechaza si alguna dirección no es pública (privadas, loopback, 100.64/10, 169.254/16, multicast, reservadas, IPv6 que no sea unicast global, IPv4 mapeada, NAT64, 6to4, Teredo), y la conexión usa la dirección chequeada (`lookup` propio, sin segunda resolución); como mucho 3 redirecciones con los mismos chequeos; corta por tamaño (Content-Length o mientras baja) y por tiempo total; sin cookies ni headers del bot; una página HTML se rechaza. Si se toca, correr `test/mcp-archivo.test.mjs`.
- A WhatsApp solo se le hacen lecturas: `ver_adjunto` baja el archivo del CDN (sin `reuploadRequest`, que le pediría al teléfono volver a subirlo; si el CDN ya no lo tiene, lo dice y muestra la miniatura); `ver_contacto` puede pedir `groupMetadata` y la foto de perfil; y si aparece un grupo sin título guardado se pide `groupFetchAllParticipating`, como mucho cada 10 min por sesión. Todo con tope de tiempo y solo con la sesión conectada.
- **Descarga del CDN** (`descargarConTope` en lib/mcp-adjuntos.js): propia, no `downloadMediaMessage` de Baileys. Ese hace `fetch(...).pipe(descifrado)` sin escuchar errores del origen: cortar una descarga a mitad (por tamaño) dejaba un `TypeError: terminated` suelto, que en `index.js` es `uncaughtException` → `process.exit(1)`. Acá va con `AbortSignal` (60 s de punta a punta) y un reader propio, y descifra con las claves de `getMediaKeys` (AES-256-CBC, sin los 10 bytes de firma del final). Solo baja de hosts `*.whatsapp.net` por https: el host sale de la `url` del mensaje, que arma quien lo manda.
- `ver_adjunto` (lib/mcp-adjuntos.js): foto o sticker como contenido `image` de MCP (hasta 4 MB; más grande, la miniatura), video solo la miniatura (no se baja), documentos de texto (txt/csv/json/html, hasta 1 MB) con su texto. Notas de voz: transcripción si están `TRANSCRIPCION_API_URL` y `TRANSCRIPCION_API_KEY`; se guarda en `mcp_transcripciones` (7 días) y desde ahí `leer_chat` y `buscar_mensajes` la muestran sin volver a pagar.
- Documentos (lib/documentos.js, pedido del dueño el 19/12/2026): `ver_adjunto` devuelve el texto de Excel (xlsx/xlsm y ods: cada hoja como CSV, con las fechas como `AAAA-MM-DD` y los números sin formato; si el archivo no trae el valor calculado de una fórmula, va la fórmula), Word (docx, odt; las tablas como `celda | celda`), PowerPoint (pptx, odp; por diapositiva) y PDF con texto (por página, hasta 300 páginas). El formato se reconoce por el contenido, no por el nombre. Los binarios viejos (xls, doc, ppt; por extensión, sin bajarlos) y los PDF escaneados no se leen: lo dice, manda la miniatura si el mensaje la trae y remite a `descargar_adjunto`. Tope de 10 MB para leer.
- **La lectura corre en un proceso hijo** (lib/documentos-proceso.js, `fork` con `--max-old-space-size=96`, sin el entorno del bot), de a uno, con 3 en espera como mucho, 30 s de tiempo y un vigía que lo mata si su memoria residente pasa 160 MB (lee `VmRSS` de `/proc/<pid>/status` cada 50 ms: no depende del tamaño de página del host). El hijo arranca con `sh -c 'ulimit -c 0; exec node …'` (si se queda sin heap aborta, y no tiene que dejar un core en disco), pone su `oom_score_adj` en 1000 (el kernel lo mata a él primero) y se va solo si pierde al padre o pasa el tiempo. El archivo lo manda cualquiera y el proceso del bot tiene las sesiones. **No usar un worker_thread**: hereda el `--max-old-space-size=320` del bot (`resourceLimits` no lo baja) y la memoria fuera del heap (lo que pdfjs descomprime) no tiene tope; un ods de 80 KB tiraba el proceso entero. El zip se lee a mano. Las hojas, el texto de Word, las diapositivas y el `content.xml` de OpenDocument se recorren **mientras se descomprimen** (`RecorredorXml`, por `indexOf`, lineal, sin regex que retrocedan), sin armarlos en memoria, y se dejan de leer al llegar a 1.000.000 de caracteres o 300.000 celdas: así un Excel común de 60.000 filas se lee (cortado) en vez de fallar. Lo chico (workbook, rels, estilos) se lee entero con tope de 25 MB; los textos compartidos de Excel, hasta 4.000.000 de caracteres. el PDF con `pdfjs-dist` (≥ 6.2.108 por GHSA-hq66-cqwq-w95j; sin `@napi-rs/canvas`, que es opcional y no se instala: para el texto no hace falta). No sumar SheetJS (`xlsx`) desde npm: la versión de npm tiene CVEs sin parchear.
- El HTML (texto plano, hasta 1 MB) se limpia en el proceso del bot: solo expresiones lineales (`<[^<>]*>`), nunca `<[^>]*>` ni `[\s\S]*?` sobre el texto entero, que con un archivo armado paraban el event loop minutos.
- Un texto largo (más de 40.000 caracteres) va por partes: la cabecera trae `parte`, `partes` y la nota de cómo pedir la siguiente (`ver_adjunto` con `parte`). La cabecera lista hasta 50 hojas (`masHojas` dice cuántas más) con el nombre cortado a 100 caracteres. Lo leído queda 15 min en memoria (los últimos 5, por sesión, chat, propio y id: el id lo elige el teléfono de quien manda y dos chats pueden repetirlo) para no volver a bajar ni leer al pedir otra parte. El texto se corta en 1.000.000 de caracteres.
- `descargar_adjunto`: el archivo original (documento, foto, audio, video o sticker), hasta 16 MB, de a una descarga por vez (2 en espera; si no, "probá en un rato"), como recurso MCP embebido (`{ type: 'resource', resource: { uri, mimeType, blob } }`, blob en base64) con el nombre del archivo sin carpetas. El bot no lo guarda. Claude Code guarda ese blob como archivo y le da la ruta al asistente.
- Nombres (lib/nombres.js, tabla `chat_names`): por cualquier jid (`@lid`, número o grupo) guarda nombre de agenda, el que se puso el contacto, el título del grupo y, para un `@lid`, su número. Se llena de `messaging-history.set` (contactos, chats, `lidPnMappings`), `contacts.*`, `chats.*`, `groups.*` y `lid-mapping.update`, **solo** para sesiones de `MCP_ORG_IDS` o `PRIVATE_ORG_IDS`. Un `@lid` sin número guardado se resuelve contra el store local de Baileys (`getPNForLID`, sin red). La tabla `contacts` sigue siendo solo de números, porque es la audiencia de los estados.
- `message_store` guarda además `push_name`, `sent_at` (hora de envío en ms) y `remote_jid_alt` (el número cuando el chat llegó como `@lid`), y tiene el índice `idx_msg_store_org_chat (org_id, remote_jid, created_at)`. El MCP junta el chat `@lid` con el del número usando `remote_jid_alt`, `chat_names` y el store de Baileys. La ventana sigue siendo de 7 días.

## Señal a Claude cuando un cliente queda sin respuesta (lib/aviso-clientes.js, lib/aviso-regla.js, lib/aviso-jev.js, lib/aviso-lista.js)
- Pedida por el dueño del número personal el 23/12/2026, para no repasar los grupos cada hora. Cada 30 s mira en `message_store` los chats de la lista de clientes; si un cliente escribió algo que espera respuesta y en `AVISO_ESPERA_S` no contestó nadie del equipo, hace `POST https://api.anthropic.com/v1/claude_code/routines/<AVISO_RUTINA_ID>/fire`. Claude lee el chat por el MCP y le propone la respuesta al dueño. **Esto no manda nada por WhatsApp.**
- **Qué sale en la señal**: el orgId de la sesión, la zona horaria, el jid del chat (en un privado es el número del cliente), cuántos mensajes esperan y desde qué hora. Nunca texto, nombres ni quién escribió en un grupo (lo cubre `test/aviso-clientes.test.mjs`). Ojo: el jid de un grupo viejo (`<número>-<fecha>@g.us`) lleva adentro el número de quien lo creó. El host está fijo en el código. No sumar datos al cuerpo sin que lo pida el dueño de la sesión.
- **Qué va a Jev** (TypeSafe, `api.typesafe.ai`, con el OK del dueño del 23/12/2026): el texto de lo que quedó sin responder y de hasta 20 mensajes anteriores de ese chat, y de qué lado es cada uno. Sin el nombre, el número ni el jid de quien escribe, y sin menciones; de un contacto, una ubicación o un documento va solo el tipo. Lo que la persona escribió va tal cual, con los nombres o números que haya puesto. Solo de los chats de la lista.
- **La lista** (tabla `avisos_lista`): grupos y números, con rol `cliente`, `equipo` (lo que manda en un grupo cuenta como respuesta) o `ignorar`. La designa el dueño y se cambia sin deploy con la herramienta `clientes_aviso` del MCP, que pide su ok. Quien está en un grupo de la lista cuenta como cliente también en su privado: el bot lee los participantes una vez por hora (`groupFetchAllParticipating`, una sola consulta) y los guarda en `avisos_miembros`; al salir del grupo se lo deja de mirar, y también si el dueño ya no está en el grupo (3 lecturas seguidas sin que venga). De quien WhatsApp manda solo el @lid y no se conoce el número, no se puede mirar el privado: `clientes_aviso` dice cuántos son (`miembrosSinNumero`). Para dejar afuera a alguien que está en un grupo, rol `ignorar` o `equipo`. Fuera de eso no se mira ni va a Jev nada. Las listas no van al repo, que es público.
- **Jev solo descarta, y solo si está seguro** (probabilidad menor a `UMBRAL`, 0,3). Caído, sin clave, en duda, o con algo que no puede leer (audio sin transcribir, foto o documento) se avisa igual. Lo descartado queda anotado y no se vuelve a preguntar; si el cliente escribe de nuevo, se mira con lo anterior de contexto.
- La versión de Jev está fija en `MODELO`. Antes de cambiarla, o de tocar la pregunta o el umbral, medir: `docker exec <bot> node scripts/medir-jev.mjs > medicion.txt` repasa los 7 días guardados y da la probabilidad de cada versión, sin textos. Corre sobre una copia: **ningún script puede importar `lib/` sobre la base real mientras el bot corre**, porque `lib/queue.js` reencola al cargar lo que está en `sending` y saldría dos veces.
- **Avisos automáticos**: los cierres de caja, resúmenes y alertas salen de los mismos números con los que escriben los clientes. Se reconocen porque el id está en `outgoing_queue.sent_message_id` (los mandó este bot por otra sesión) y no cuentan como cliente.
- **Qué espera respuesta** (`esTrivial`): todo lo que tenga contenido, salvo un cierre de charla ("ok", "gracias", un emoji, un sticker). "Sí", "no" y "listo" cuentan, porque suelen contestar algo nuestro. Un tipo de mensaje desconocido también: ante la duda se avisa.
- **Qué cuenta como respuesta**: lo que manda la propia sesión o alguien con rol `equipo`, también una reacción. En los grupos con `@lid` el número sale de `participantAlt`, que `whatsapp.js` guarda en `chat_names` con cada mensaje (`guardarLidDeLaKey`): Baileys no emite `lid-mapping.update` para esos.
- Con la sesión caída, o conectada hace menos de un minuto, no se avisa: puede faltar lo que se contestó desde el teléfono.
- Todos los chats que toca avisar van en una sola señal. Un chat recién avisado no se repite hasta pasar el triple de la espera, y solo si el cliente volvió a escribir. La marca vive en la tabla `avisos_clientes`: un reinicio no repite.
- La API no tiene clave de idempotencia. Si la señal falla o no se sabe si entró, se reintenta (1, 2, 4… hasta 10 min, o lo que diga `Retry-After`): puede haber un aviso doble, no uno perdido. Cada fallo queda en el log (`la señal no salió`). Con la rutina en pausa la API responde 400. El pendiente se guarda mientras el mensaje siga en el store (7 días).
- **Para saber si anda**: `clientes_aviso` con acción `ver` muestra si está activo (y si no, qué falta), si usa Jev, la última señal, la última falla, cuándo leyó los grupos y a quién mira por estar en uno. Un número recién agregado se mira desde ese momento.
- Límites conocidos: lo que sale por `/send-sync` no pasa por la cola, así que no se reconoce como automático; y un mensaje que el cliente edita se mira con el texto original.
- `scripts/medir-jev.mjs` corre dentro del contenedor del bot y con 6.000 mensajes usó 196 MB en la prueba: antes, mirar que haya memoria libre.
- Una variable `AVISO_*` que no se entiende apaga el aviso entero y el log dice cuál (`[aviso] apagado: falta …`).

## Respuesta automática a un comprobante (lib/comprobantes.js, lib/imagen.js)
- Pedida por el dueño del número personal el 23/12/2026. Cuando un cliente le manda en privado la foto o el PDF de un pago ya hecho a su nombre, el bot contesta el texto que él aprobó (`TEXTO`, no cambiarlo sin que lo pida). **No registra el cobro ni el recibo**, y su respuesta no cuenta como contestada para la señal a Claude: el pago hay que revisarlo igual.
- **Nace apagada y se prende chat por chat**: `clientes_aviso` con acción `comprobantes` y `modo` `prueba` (anota qué habría hecho, no manda), `responder` o `apagado`, con el ok del dueño. Solo en privados con rol `cliente`; en un grupo no se puede, y a quien se mira por estar en uno tampoco: ahí llegan comprobantes de los clientes del cliente. Cambiarle el rol a un número la apaga. Mira desde que se prende.
- Usa `AVISO_ORG_ID`, `TYPESAFE_API_KEY`, `COMPROBANTES_TITULAR` y `AVISO_HORARIO`; no depende de la rutina. `clientes_aviso` con acción `ver` dice qué falta y las últimas 30 decisiones con las probabilidades, sin textos.
- **Qué va a Jev**: la foto (o el texto del PDF, hasta 4.000 caracteres: Jev no lee PDF), lo que venía escrito con ella, hasta 6 mensajes anteriores de ese chat y `COMPROBANTES_TITULAR`. Solo de chats prendidos o en prueba. Contesta dos preguntas, si es la constancia de un pago hecho y si es para el titular, y las dos tienen que llegar a `UMBRAL_COMPROBANTE` (0,9).
- **Ante la duda se calla**: sin clave, con Jev caído, un PDF escaneado, una foto en HD, muy chica o que no es JPEG, si ya contestó el dueño, si el mensaje tiene más de 30 min o con la sesión caída. Una respuesta por chat cada 30 min y 10 por hora entre todos. Cada mensaje se anota en `avisos_comprobantes` antes de mirarlo: un reinicio puede dejar uno sin contestar, nunca dos respuestas.
- **Se vuelve a mirar justo antes de salir de la cola** (`motivoParaCallar`): si mientras esperaba pasó el tiempo, se apagó, contestó el dueño o hubo un reinicio, no sale. Va por `metadata.controlDelBot`, que `lib/queue.js` revisa con la función registrada en `controlarAntesDeMandar`; sin función registrada, el envío no sale. `MCP_ENVIO=off` no la frena: se apaga con el modo del chat o sacando `COMPROBANTES_TITULAR`.
- Las imágenes son una función previa de la API de Jev (hay que pedirlas con el header `TypeSafe-Danger-Zone-Images`) y puede cambiar. Solo acepta entre 280 y 1568 px por lado y WhatsApp las manda de 1600: `lib/imagen.js` las achica, en el proceso aparte de `documentos-proceso.js`, con tope de 240 MB.
- La precisión con comprobantes reales no está medida: prender primero en `prueba` y mirar las decisiones.

## Límites de tasa de entrada (lib/rate-limit.js)
- Lo que pasa un límite responde **429 con `Retry-After`** (segundos) y `{ code: 'RATE_LIMITED', error, retryAfter }`. Es distinto del anti-ban de la cola (abajo): ese espacia lo que **sale** a WhatsApp y nunca rechaza; esto frena lo que **entra**.
- En memoria y sin dependencias, porque el bot corre una sola instancia (nunca dos con la misma sesión). Un reinicio pone los contadores en cero.
- Cada límite es un balde de fichas: deja pasar una ráfaga de hasta el máximo y después sostiene ese máximo por ventana. Con el env en `0`, ese límite se apaga.
- **Token inválido, por IP**: tras `RATE_LIMIT_AUTH_FALLOS` respuestas 401 (API o MCP), la IP recibe 429 en todo salvo `/health`, también con el token bueno: si el bloqueo dejara pasar el token correcto, el que adivina seguiría a la misma velocidad y sabría cuándo acertó. El bloqueo se loguea una vez (`[rate-limit] <ip> bloqueada`), nunca el token. Corre antes del body parser. La IP sale de `X-Forwarded-For` solo si quien conecta es local o privado (`RATE_LIMIT_TRUST_PROXY`): si en Render todos los pedidos aparecieran con la misma IP (el log del bloqueo la muestra), un atacante podría bloquear a flota; ahí se ajusta esa variable o se sube el tope.
- **Con token, por categoría y org** (orgId del path, del body o del query; sin orgId, un balde común): va después de `requireAuth`, así un pedido sin token no gasta el cupo de nadie. Flota y KuSystem comparten `API_TOKEN`, por eso el cupo es por org y no por token. Categorías y números en la tabla de env. Los números están muy por encima del uso real: flota encola los recordatorios de cobranza de a uno y esperando cada respuesta, y KuSystem sondea `/api/job` cada 600 ms por envío durante 15 s. El aviso se loguea una vez por balde (`[rate-limit] <categoría> <orgId>`).
- `API_TOKEN` se compara en tiempo constante (sobre hashes, como el del MCP).
- Fuera de este módulo: `/publish-status` tiene además su anti-ban propio (`WA_STATUS_MAX_PER_HOUR` 5, `WA_STATUS_MAX_PER_DAY` 20, en `lib/queue.js`), que responde 429 con `Retry-After` de la ventana entera (3600 u 86400). El 429 que devuelve WhatsApp en `/profile-picture` sale con `Retry-After: 60`.

## Respuesta citada (lib/quoted.js)
- `/send` y `/send-batch` aceptan `quotedMessageId`: el texto sale como respuesta a ese mensaje, en todas las sesiones. Baileys cita con `sendMessage(jid, content, { quoted })` (key + message del store, con el `participant` en grupos); puesto dentro del contenido lo ignora. `/send-image` también lo acepta.
- `/send` y `/send-image` aceptan además `quotedJobId`: el `jobId` que devolvió un envío anterior de la misma sesión. Sirve para responderle a un mensaje propio recién encolado, cuyo id de WhatsApp todavía no existe (flota manda la tarjeta de un comprobante rechazado y la foto del comprobante como respuesta a la tarjeta). La cola guarda el id con el que salió cada envío (`outgoing_queue.sent_message_id`) y, como una sesión sale en orden, lo resuelve cuando le toca al que cita. Si el envío citado falló, es de otra sesión o de otro chat, el mensaje sale igual, sin cita, y queda en el log (`no salió por esta sesión` / `no tengo el mensaje … para citarlo`).
- Sólo se cita un mensaje del chat de destino. En un privado el mensaje puede haber llegado con el jid `@lid` y la respuesta salir por el número: se busca por id entre los `@lid` de la sesión y se cita si ese LID es el mismo contacto (store local de Baileys).
- Si el mensaje no es de ese chat o ya se limpió del store (7 días), la respuesta sale igual, sin cita, y queda un `no tengo el mensaje … para citarlo` en el log.

## Anti-ban (lib/queue.js)
- Cada org tiene su propio worker loop (`workers` Map por `orgId`); la regulación es **por sesión/número**, no global.
- Cada mensaje pasa por `humanLikeSend`: `presenceSubscribe` → 400-1200ms → `composing` → 1500-3500ms → `paused` → envío.
- Entre mensajes consecutivos: random entre `SEND_DELAY_MIN_MS` y `SEND_DELAY_MAX_MS` (default 5-10s).
- Ratio actual con defaults: ~20 mensajes / 5 minutos por sesión.

## Convenciones
- Idioma: comentarios y docs en español; identificadores en inglés.
- Comillas simples en JS, sin punto y coma final (ver `lib/*.js`).
- Errores no relanzables se loguean con prefijo `[<modulo> <orgId>]`.

## Cuánto probar según el riesgo

El nivel lo da lo que toca el cambio, no su tamaño: una línea en `lib/queue.js` es nivel alto. Si toca dos niveles, o dudás, va el más alto.

| Nivel | Qué entra | Cuánto se prueba |
|---|---|---|
| **Bajo** | Docs y textos de log o de ayuda que no cambian lógica: `AGENTS.md`, los textos de `lib/pagina-vincular.js` | Una vez: `npm test` o el CI del PR. Si es solo docs el CI no corre: releer el diff y comprobar rutas y comandos. No midas, no compares antes y después, no repitas lo que ya pasó. |
| **Medio** | Lógica que no manda, no pierde ni expone mensajes: `lib/memory-monitor.js`, `lib/log-level.js` | Un test en `test/` del comportamiento nuevo y el CI en verde sobre el último commit. |
| **Alto** | Envíos, ruteo del webhook, sesiones, base y permisos: `index.js`, `lib/queue.js`, `lib/batch.js`, `lib/org-inbound-webhook.js`, `lib/inbound-route.js`, `lib/whatsapp.js`, `lib/session-transfer.js`, `lib/db.js`, `lib/nombres.js`, `lib/contacts.js`, `lib/mcp.js`, `lib/mcp-envio.js`, `lib/mcp-archivo.js`, `lib/private-orgs.js`, `lib/rate-limit.js`, `lib/aviso-clientes.js`, `lib/aviso-jev.js`, `lib/aviso-lista.js`, `lib/comprobantes.js` | Completa. Antes de mergear: el caso real en un test, los bordes que apliquen (mensaje repetido, reconexión, rechazo tardío, otra org) y `/judgment-day` (si la skill no está, una verificación aparte de un agente que no escribió el cambio). Tras el deploy: `/health` y el log comprobados. |

- Las rutas son ejemplos, no la lista completa: el código que escribe plata, permisos, facturas, mensajes o el esquema de la base es nivel alto aunque su carpeta no figure.
- **Todo bug, en cualquier nivel**: primero reproducirlo, después entender la causa y recién ahí arreglar. Mirá el test fallar antes de tocar el código, con `npm test` o con un primer push solo con el test al PR en draft. Queda ese test o, si no aplica, un check o una regla. Si no lo pudiste reproducir, no lo arregles a ciegas: decí qué probaste.
- Decí «anda» o «listo» solo de lo que corriste o leíste, y nombrá lo que quedó sin comprobar.
- Hacé lo que se pidió. Otro arreglo que veas en el camino va anotado al final, sin tocarlo.
- Lo que dice otro agente también se comprueba: si el código o una prueba confirman su objeción, arreglala; si no, dejá escrito por qué. En nivel alto no se mergea con una objeción abierta: la cierra quien revisó o una segunda verificación más a fondo.
- La verificación aparte (`/judgment-day` o, si la skill no está, otro agente) es solo para el nivel alto o cuando hay dudas (regla de Oscar, 21/12).

## Reviews
- Para cambios de nivel alto (envío de mensajes, contrato de webhook, persistencia; ver "Cuánto probar según el riesgo") o con dudas, correr `/judgment-day` (dual review adversarial) antes de mergear.

## Workflow estándar de cambio (procedimiento canónico)

Este es el flujo que se aplica a cualquier cambio funcional; los pasos 2 y 3 van solo en nivel alto o con dudas. En nivel medio alcanza con el test y el CI en verde. Para cambios solo a `AGENTS.md` u otros docs, los pasos 7 (deploy) y 8 (memoria sobre código) son opcionales — un commit + push alcanza.

0. **Sincronizar antes de empezar** — `git fetch origin && git log HEAD..origin/main`. Si hay commits upstream → `git pull --rebase` ANTES de implementar. Implementar sobre base stale invalida la review posterior.
1. **Implementar el cambio** — ediciones mínimas y atómicas.
2. **Judgment Day** (solo nivel alto o con dudas) — `/judgment-day` sobre los archivos modificados. Dos jueces ciegos en paralelo, criterios técnicos.
3. **Fix loop**:
   - Issues CRITICAL o WARNING (real) **confirmados por ambos jueces** → aplicar fix automático y re-juzgar.
   - Issues confirmados por **un solo juez** → revisar manualmente con el usuario, no auto-fixear.
   - Si un juez aprueba y el otro pide cambios por una preocupación **no-defecto** (coordinación, riesgo de despliegue, intent ambiguo) → resolver con aclaración del usuario, no es un loop infinito.
   - Tras 2 iteraciones con issues remanentes, escalar.
4. **Re-sincronizar pre-push** — `git fetch origin` por si algo entró durante la implementación. Si hubo divergencia → `git pull --rebase` y volver a juzgar (el rebase puede invalidar fixes previos).
5. **Commit** — conventional, sin `Co-Authored-By`, en el idioma de la conversación.
6. **Push** — `git push origin main`.
7. **Verificar el deploy** (auto-deploy on-commit está ON — el push del paso 6 ya lo disparó) — chequear con `render deploys list <service-id> -o json` (cortar en el cliente; `--limit` no existe en este comando) hasta status `live`. Rollback si falla: `render deploys create <service-id> --commit <sha-anterior> --confirm`.
8. **Persistir en memoria** — `mem_save` con `topic_key` namespaceado como `whatsapp-bot/<area>/<tópico>` (ej: `whatsapp-bot/queue/anti-ban`, `whatsapp-bot/webhook/media-contract`). Saves para decisiones, gotchas, contratos.
9. **Actualizar `AGENTS.md`** — si el cambio toca contratos, env vars, convenciones, infra o el workflow mismo. Si solo se actualiza `AGENTS.md`, el workflow se simplifica: pasos 0, 1, 5, 6 — sin deploy ni Judgment Day pesado.
10. **Session summary** — `mem_session_summary` con Goal / Discoveries / Accomplished / Next Steps / Relevant Files antes de cerrar.

### Atajos que disparan este flujo

Match por intención, no por string literal. Ejemplos en español + inglés:

| Intención | Frases típicas | Pasos |
|---|---|---|
| Revisar + fix loop | "verifica lo que hicieron mal", "haz un bucle hasta que de aprove", "review and fix loop" | 2-3 |
| Cerrar y desplegar | "commit, build, push, deploy", "usa cli de render", "ship it" | 4-7 |
| Persistir | "guarda esto en memoria", "save to memory and AGENTS.md" | 8-9 |
| Archivar | "archiva", "wrap up", "session summary" | 10 |

## Envíos que WhatsApp rechaza (lib/queue.js, `handleServerRejection`)
- `sendMessage` vuelve cuando el mensaje sale del socket, no cuando el servidor lo acepta, y Baileys emite el eco propio enseguida: el envío queda `sent` y el panel lo muestra como mandado aunque después WhatsApp lo rechace y no le llegue a nadie. El rechazo llega como `messages.update` con `status: ERROR` y el código en `messageStubParameters` (479 en grupos: sender key o sesión vieja de algún dispositivo).
- **El reenvío es opt-in por sesión**: `org_settings.reenviar_rechazos` en `bot.db` (sin fila = apagado), que se prende y apaga desde el admin de flota (`GET/PUT /api/org-settings/:orgId`). Apagado, un rechazo deja el envío `failed` y no sale nada más.
- **Solo cuenta un rechazo que llega a los pocos minutos** (`REJECTION_RESEND_WINDOW_MS`, 5 min desde `sent_at`) de un envío `sent`. Uno más viejo, o de un envío que no está `sent`, se loguea (`rechazo tardío de #N …: no se reenvía`) y no cambia nada. Al reconectar, WhatsApp puede volver a mandar ERROR de mensajes de hace días: el 03/11/2026, en ROWILL, eso reencoló 85 textos del 27/10 y salieron otra vez a 49 grupos de choferes (los textos no dependen del archivo purgado, así que nada los frenaba).
- Ese evento marca el envío `failed` con `rechazado por WhatsApp (<código>)` y lo loguea. En un grupo, la primera vez olvida la `sender-key-memory` del grupo y lo reencola (`rejected_resends`), así Baileys reparte la sender key de nuevo a todos los dispositivos. El original no le llegó a nadie: el reenvío no duplica (el panel sí ve un segundo eco con otro id).

## Memoria y arranque
- **Heap**: el contenedor (plan starter, 512 MB) corre `node --max-old-space-size=320 index.js` (ver `Dockerfile`). El límite por defecto de V8 es la mitad de la RAM (~256 MB) y el bot se caía con `JavaScript heap out of memory` ahí, no en los 512 MB. Con 320, V8 suma la generación joven y el límite real (`límite=` en las líneas `[mem]`) queda en ~368 MB: más ~70 MB nativos, ~16 MB de caché de páginas de SQLite y los buffers transitorios entra en 512 MB. Con 360 el límite real daba 408 MB, demasiado pegado al contenedor. Si se sube el plan de Render, subir también el flag.
- **node corre sin npm**: `CMD` llama a `node` directo. Se ahorra el proceso de npm (RAM) y el flag le llega directo a node. Como node queda de PID 1, no tiene el handler por defecto de señales: `index.js` atiende `SIGTERM` y `SIGINT` (loguea `[Server] SIGTERM: saliendo` y sale), y sin eso Render esperaría hasta el SIGKILL (~30 s más de 502 en cada deploy). Ojo: si el servicio de Render define un *Docker Command* propio, pisa el `CMD` del Dockerfile y el flag no se aplica (verificado: hoy `dockerCommand` está vacío).
- **Purga del payload de `outgoing_queue`** (`purgeFinishedPayloads` en `lib/queue.js`): `document_base64` guarda el archivo entero de cada envío y antes nadie lo borraba (la tabla llegó a GBs). Se anula (`NULL`) en los `sent` enviados hace más de 24 h y en los `failed` de más de 7 días; la fila queda entera. La ventana cuenta desde el envío (`COALESCE(sent_at, created_at)`), no desde el encolado, así un mensaje que esperó horas en la cola no pierde el archivo recién salido (un `failed` no tiene `sent_at` y cuenta desde `created_at`). `pending` y `sending` nunca se tocan. Va por tandas de 10 con una pausa de al menos lo que tardó la tanda (better-sqlite3 es sincrónico: el proceso no pasa de ~50 % ocupado en esto), la primera pasada 3 min después del `listen` (para no pisarse con los handshakes de `loadExistingSessions`) y otra cada hora. Sin `VACUUM`: las páginas liberadas se reusan y el archivo deja de crecer. Loguea `[queue] payload purgado de N envíos` solo si N > 0.
- **Lectores que condicionan esas ventanas**: el worker lee solo `pending`; `handleServerRejection` reencola un `sent` rechazado en un grupo y ahí sí necesita el archivo (WhatsApp rechaza a los pocos segundos, mucho antes de las 24 h; si el aviso llegara tarde, o la purga corriera durante el `await` de las sender keys, el `UPDATE` de reencolado exige que el archivo siga ahí y, si no, el envío queda `failed`: la garantía la da ese `UPDATE` atómico, no el chequeo previo); nada reintenta un `failed`; `lib/batch.js` y `quoteOptions` no leen el archivo. Si se agrega un lector nuevo de `document_base64` sobre envíos terminados, revisar estas ventanas.
- **Índices**: `idx_queue_status_created (status, created_at)` evita que los `UPDATE ... WHERE status = 'sending'` del arranque recorran la tabla entera. `idx_queue_payload (status, COALESCE(sent_at, created_at))` es parcial (`WHERE document_base64 IS NOT NULL`): la purga busca ahí y cada envío limpiado sale del índice, así la pasada horaria no crece con la tabla. Crear los índices sobre una base de GBs tarda una vez, en el primer arranque tras el deploy.
- **Líneas de log del arranque**: `[boot] base lista en Xs` (schema e índices, `lib/db.js`), `[boot] cola recuperada en Xs` (los `UPDATE` de `sending`, `lib/queue.js`) y `[Server] WhatsApp API running on port N (arranque Ys)`. Los segundos son `process.uptime()`: el salto entre una línea y la siguiente dice dónde se va el tiempo del 502 de flota.
- **Telemetría `[mem]`** (`lib/memory-monitor.js`, arranca en el `listen`): una línea apenas arranca y otra por minuto, `[mem] rss=…MB heap=usado/total MB límite=…MB external=…MB buffers=…MB`. Sale con `console.warn` y el sufijo `cerca del límite` si `heapUsed` pasa el 75 % del límite o si el `rss` pasa los 420 MB (el OOM del contenedor es por RSS y no deja log de V8).
- **Si las caídas por memoria siguen**: mirar los `[mem]` de los minutos previos a la caída (qué crece: `heap`, `external` o `buffers`) o subir el plan de Render.

## Borrar mensajes y vaciar la cola
- `POST /delete` `{ orgId, items: [{ jid, messageId }] }` (hasta 200): borra para todos mensajes propios ya enviados. Cada ítem es un envío `kind = 'delete'` de la cola (misma pausa anti-ban, sin presencia ni resolución del número: `jid` tiene que ser el chat exacto). Devuelve un `jobId` por ítem para `GET /api/job/:jobId`. WhatsApp solo deja borrar para todos dentro de su ventana (unos 2 días).
- `POST /api/queue/cancel` `{ orgId, jobId? }`: sin `jobId` lo `pending` de la sesión queda `failed` con `cancelado a mano`; con `jobId`, solo ese envío. No exige la sesión conectada: es para limpiar antes de volver a vincularla.
- `GET /api/queue-summary` (cuánto espera por sesión) y `GET /api/queue/:orgId` (los `pending`/`sending`, sin el archivo y con el texto recortado a 300): los usa la pantalla de la cola del admin de flota.

## Mudar una sesión a otro bot sin desvincular el número (lib/whatsapp.js, lib/session-transfer.js)
- **Código dormido**: nada lo llama solo. Lo usa el operador, sesión por sesión, para pasar sesiones de Render a Oracle.
- Regla de oro:
  - **nunca dos bots con la misma sesión activa** (riesgo de ban);
  - **nunca `logout`**: desvincula el teléfono y la copia queda inservible.
- Orden de la mudanza:
  1. `release` en el origen;
  2. copiar `released_<orgId>_<ts>/` al destino como `auth_info_baileys_<orgId>/`;
  3. `load` en el destino;
  4. `export` en el origen, página por página;
  5. `import` de cada página en el destino.

### `POST /api/session/release` `{ orgId }`
- Solo suelta una sesión conectada. Si no, responde `404 NO_SESSION` o `409 NOT_CONNECTED`.
- Pasos:
  1. Frena la cola de la org y espera al envío en curso, que sale por el socket todavía abierto. Si no termina en 60 s (`RELEASE_QUEUE_TIMEOUT_MS`), el release se cancela con `409 BUSY` y la sesión sigue como estaba.
  2. Pasa lo `pending` a `released`, un estado que el worker no lee. Si la sesión se cayó mientras esperaba, responde `409 NOT_CONNECTED` y esos envíos vuelven a `pending`.
  3. Saca `saveCreds` de `creds.update` y cierra con `sock.end()`.
  4. Con el socket cerrado, escribe las credenciales una última vez y pasa a `released` lo que entró por `/send` mientras cerraba.
  5. Renombra la carpeta a `released_<orgId>_<ts>`, así un reinicio no la vuelve a cargar.
- Si el rename falla, responde `500 RENAME_FAILED` y deja un `.released` adentro de la carpeta. `loadExistingSessions` saltea las carpetas con esa marca.
- La org queda marcada como soltada en memoria. Mientras dure esa marca no la reconectan:
  - el reconnect del `close`;
  - `/api/connect` (`409 RELEASED`);
  - `/api/pair` (`409 RELEASED`).
- Un `/logout` de la org saca la marca y destraba su cola, que sale con el próximo envío: desvincular a propósito la libera para vincularla de nuevo. Durante un release, `/logout` responde `409`.
- Tras un reinicio la marca se pierde y lo que protege es el rename: un `/api/connect` abriría una sesión nueva sin vincular (QR) y no tocaría la copia.

### `GET /api/session/export/:orgId?after=&limit=`
- Responde:
  ```
  { orgId, inboundRoute: { url, secret } | null, settings: { reenviarRechazos } | null,
    batches, queue, nextAfter, routeSource }
  ```
- `queue` son los `released`: una sesión que no se soltó no exporta envíos.
- Un envío que cita a otro que ya salió por el origen viaja con `quoted_message_id` (el id de WhatsApp) en vez de `quoted_job_id`.
- Va por páginas de hasta 50 envíos y hasta 15 MB de archivos (siempre al menos uno), porque cada envío puede traer el archivo entero y el import entra por `express.json` con tope de 50 MB. Se pide con `after=<nextAfter>` hasta que `nextAfter` venga `null`.
- **El secret de la ruta solo viaja en esta respuesta** (`Cache-Control: no-store`). No se loguea.
- Con `routeSource: 'env'` la ruta sale de `ORG_INBOUND_ROUTES` y no viaja en el export: hay que cargarla en el env del destino. Si no, la org cae al default (flota) en silencio.

### `POST /api/session/import` `{ orgId, data }`
- Responde `409` si la sesión no está conectada en este bot: primero va el `load`. Una cola sin socket la quemaría el worker (4 reintentos y `failed`).
- Escribe todo o nada, siempre con el `orgId` del parámetro. `data.orgId` tiene que coincidir.
- La ruta pasa por `validarRutaInbound` (https, sin host local).
- Los envíos:
  - entran `pending`, con ids nuevos y `attempts = 0`;
  - `kind` sale de la lista conocida, y `metadata_json` y `status_options` tienen que ser JSON;
  - un `quoted_job_id` a otro envío ya importado se traduce al id nuevo; uno que apunta afuera se anula.
- Cada envío importado queda en `imported_jobs` (org, id y `created_at` de origen). Repetir el import, aunque la cola ya haya salido, no manda nada dos veces. Responde `{ queued, skipped }`.
- Los batches entran con sus contadores, y el callback a flota lo dispara este bot con el último envío. Sus `results` solo listan los envíos que pasaron por acá. En el origen el batch queda abierto y no avisa.
- Al terminar arranca el worker de la org.

### `POST /api/session/load` `{ orgId }`
- Conecta la carpeta copiada sin tocar las otras sesiones. Espera hasta 25 s a que abra y responde `{ connected }`.
- Errores:
  - sin `creds.me` en `auth_info_baileys_<orgId>/`: `404 NO_AUTH`, y no abre socket (no hay QR);
  - la org ya está cargada: `409 ALREADY_LOADED`.
- Saca la marca de soltada y la de `.released`, y vuelve a prender la cola.
- No revive los `released` que hayan quedado: esos son del otro bot.
- Si el handshake tira un error Noise, el `uncaughtException` purga la copia, como en el arranque. El original sigue como `released_…` en el origen.

### Lo que queda en el origen
- `message_store`, `contacts` e `inbound_webhooks` no viajan. En el destino, citar o reenviar (replay) un mensaje anterior a la mudanza no lo encuentra, y la audiencia "todos mis contactos" arranca vacía hasta que Baileys sincronice.
- Los `jobId` que devolvió el origen no existen en el destino: `GET /api/job/:jobId` del origen los muestra `released`.
- Esas filas siguen ahí con su archivo, porque la purga solo limpia `sent` y `failed`. Un release posterior de la misma org las vuelve a exportar: el destino las saltea por `imported_jobs`, pero un destino con otra base (o sin esa tabla) las mandaría de nuevo.

### Volver atrás
Es el mismo camino al revés: `release` en el destino y `load` en el origen, con la carpeta renombrada a `auth_info_baileys_<orgId>`.
