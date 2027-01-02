# AGENTS.md

Instrucciones para agentes (Claude Code, Codex, etc) trabajando en este repo.

## Stack
- Node.js 22 (ESM)
- Express + Baileys (WhatsApp)
- better-sqlite3 (cola de envíos, store de mensajes)
- Supabase (storage de media + service-role)
- Dotenv para configuración

## Detalle por tema

Antes de tocar uno de estos temas, abrí su archivo de `.claude/rules/` (no cuentes con que se cargue solo). Si cambiás algo que está escrito ahí, actualizalo en el mismo PR.

| Si vas a tocar | Leé |
|---|---|
| Mensajes que entran y a qué app van (`lib/org-inbound-webhook.js`, `lib/inbound-route.js`), o lo que sale en los logs | `webhook-entrante.md` |
| Una variable de `.env`: qué hace, su valor por defecto, agregar una | `variables-de-entorno.md` |
| El MCP (`lib/mcp*.js`), los adjuntos y documentos, los nombres, `/vincular` o las sesiones privadas | `mcp.md` |
| El aviso a Claude cuando un cliente espera respuesta (`lib/aviso-*.js`) | `aviso-a-claude.md` |
| La respuesta automática a un comprobante (`lib/comprobantes.js`, `lib/imagen.js`) | `comprobantes.md` |
| Límites de tasa (`lib/rate-limit.js`) o un endpoint nuevo | `limites-de-tasa.md` |
| La cola (`lib/queue.js`): pausas anti-ban, citas, rechazos de WhatsApp, borrar o cancelar envíos | `cola-de-envios.md` |
| Memoria, arranque, `Dockerfile`, purga o índices de la base | `memoria-y-arranque.md` |
| Pasar una sesión a otro bot, soltarla o cargarla (`lib/session-transfer.js`, `lib/whatsapp.js`) | `mudanza-de-sesion.md` |

## Lo que no se rompe nunca

El porqué de cada una está en su archivo.

- Nunca dos bots con la misma sesión activa, y nunca `logout` para mudarla: desvincula el teléfono (`mudanza-de-sesion.md`).
- No bajar `SEND_DELAY_MIN_MS` ni `SEND_DELAY_MAX_MS`: aumenta el riesgo de ban (`variables-de-entorno.md`, `cola-de-envios.md`).
- Ningún log lleva claves de WhatsApp ni secretos, y las listas de clientes no van al repo, que es público (`webhook-entrante.md`, `aviso-a-claude.md`).
- `media` del webhook sigue siendo un objeto único, y nada opcional frena la entrega de un mensaje (`webhook-entrante.md`).
- No sumar al MCP herramientas que escriban sin que lo pida el dueño de la sesión (`mcp.md`).
- Ningún script importa `lib/` sobre la base real con el bot corriendo: reencola envíos y salen dos veces (`aviso-a-claude.md`).

## Causa de raíz y rendimiento

Regla de Oscar para todos sus sistemas (01/01/2027), con sus palabras:

> Haz lo difícil y correcto. Rechaza las soluciones provisionales, acepta el dolor y corrige las causas de raíz. El almacenamiento en caché, los tiempos de espera, los límites y los topes son muletas hasta que el código sea rápido.
>
> Lleva las cosas al límite de lo físicamente posible. En las rutas críticas y a escala, nunca aceptes el primer resultado que funcione. Calcula los límites del hardware en ancho de banda, ciclos, núcleos o tiempo por fotograma, itera intensamente hasta acercarte a ellos y conserva solo las mejoras medidas. Mantén sencillas las correcciones de errores que no afectan al rendimiento.

Aclaración (la agregó Claude, no la dijo Oscar): «muletas» son las que tapan código lento. Los límites de seguridad, de gasto y de tasa, las pausas anti-ban y los timeouts contra servicios de afuera no se sacan por esta regla. Medir e iterar a fondo va solo en rutas críticas y a escala; cuánto probar lo sigue diciendo «Cuánto probar según el riesgo».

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

## Convenciones
- Idioma: comentarios y docs en español; identificadores en inglés.
- Comillas simples en JS, sin punto y coma final (ver `lib/*.js`).
- Errores no relanzables se loguean con prefijo `[<modulo> <orgId>]`.

## Cuánto probar según el riesgo

El nivel lo da lo que toca el cambio, no su tamaño: una línea en `lib/queue.js` es nivel alto. Si toca dos niveles, o dudás, va el más alto.

| Nivel | Qué entra | Cuánto se prueba |
|---|---|---|
| **Bajo** | Docs y textos de log o de ayuda que no cambian lógica: `AGENTS.md`, `.claude/rules/`, los textos de `lib/pagina-vincular.js` | Una vez: `npm test` o el CI del PR. Si es solo docs el CI no corre: releer el diff y comprobar rutas y comandos. No midas, no compares antes y después, no repitas lo que ya pasó. |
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
9. **Actualizar `AGENTS.md` o el archivo del tema en `.claude/rules/`** — si el cambio toca contratos, env vars, convenciones, infra o el workflow mismo. Lo que solo importa al tocar un tema va en su archivo. Si solo se actualizan esos docs, el workflow se simplifica: pasos 0, 1, 5, 6 — sin deploy ni Judgment Day pesado.
10. **Session summary** — `mem_session_summary` con Goal / Discoveries / Accomplished / Next Steps / Relevant Files antes de cerrar.

### Atajos que disparan este flujo

Match por intención, no por string literal. Ejemplos en español + inglés:

| Intención | Frases típicas | Pasos |
|---|---|---|
| Revisar + fix loop | "verifica lo que hicieron mal", "haz un bucle hasta que de aprove", "review and fix loop" | 2-3 |
| Cerrar y desplegar | "commit, build, push, deploy", "usa cli de render", "ship it" | 4-7 |
| Persistir | "guarda esto en memoria", "save to memory and AGENTS.md" | 8-9 |
| Archivar | "archiva", "wrap up", "session summary" | 10 |
