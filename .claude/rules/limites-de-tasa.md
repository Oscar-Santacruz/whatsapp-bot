---
paths:
  - "lib/rate-limit.js"
  - "index.js"
  - "test/rate-limit.test.mjs"
---

# Límites de tasa de entrada

## Límites de tasa de entrada (lib/rate-limit.js)
- Lo que pasa un límite responde **429 con `Retry-After`** (segundos) y `{ code: 'RATE_LIMITED', error, retryAfter }`. Es distinto del anti-ban de la cola (`cola-de-envios.md`): ese espacia lo que **sale** a WhatsApp y nunca rechaza; esto frena lo que **entra**.
- En memoria y sin dependencias, porque el bot corre una sola instancia (nunca dos con la misma sesión). Un reinicio pone los contadores en cero.
- Cada límite es un balde de fichas: deja pasar una ráfaga de hasta el máximo y después sostiene ese máximo por ventana. Con el env en `0`, ese límite se apaga.
- **Token inválido, por IP**: tras `RATE_LIMIT_AUTH_FALLOS` respuestas 401 (API o MCP), la IP recibe 429 en todo salvo `/health`, también con el token bueno: si el bloqueo dejara pasar el token correcto, el que adivina seguiría a la misma velocidad y sabría cuándo acertó. El bloqueo se loguea una vez (`[rate-limit] <ip> bloqueada`), nunca el token. Corre antes del body parser. La IP sale de `X-Forwarded-For` solo si quien conecta es local o privado (`RATE_LIMIT_TRUST_PROXY`): si en Render todos los pedidos aparecieran con la misma IP (el log del bloqueo la muestra), un atacante podría bloquear a flota; ahí se ajusta esa variable o se sube el tope.
- **Con token, por categoría y org** (orgId del path, del body o del query; sin orgId, un balde común): va después de `requireAuth`, así un pedido sin token no gasta el cupo de nadie. Flota y KuSystem comparten `API_TOKEN`, por eso el cupo es por org y no por token. Categorías y números en la tabla de `variables-de-entorno.md`. Los números están muy por encima del uso real: flota encola los recordatorios de cobranza de a uno y esperando cada respuesta, y KuSystem sondea `/api/job` cada 600 ms por envío durante 15 s. El aviso se loguea una vez por balde (`[rate-limit] <categoría> <orgId>`).
- `API_TOKEN` se compara en tiempo constante (sobre hashes, como el del MCP).
- Fuera de este módulo: `/publish-status` tiene además su anti-ban propio (`WA_STATUS_MAX_PER_HOUR` 5, `WA_STATUS_MAX_PER_DAY` 20, en `lib/queue.js`), que responde 429 con `Retry-After` de la ventana entera (3600 u 86400). El 429 que devuelve WhatsApp en `/profile-picture` sale con `Retry-After: 60`.
