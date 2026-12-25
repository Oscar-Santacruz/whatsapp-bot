---
paths:
  - "lib/comprobantes.js"
  - "lib/imagen.js"
  - "lib/aviso-jev.js"
  - "test/comprobantes.test.mjs"
---

# Respuesta automática a un comprobante

## Respuesta automática a un comprobante (lib/comprobantes.js, lib/imagen.js)
- Pedida por el dueño del número personal el 23/12/2026. Cuando un cliente le manda en privado la foto o el PDF de un pago ya hecho a su nombre, el bot contesta el texto que él aprobó (`TEXTO`, no cambiarlo sin que lo pida). **No registra el cobro ni el recibo**, y su respuesta no cuenta como contestada para la señal a Claude: el pago hay que revisarlo igual.
- **Nace apagada y se prende chat por chat**: `clientes_aviso` con acción `comprobantes` y `modo` `prueba` (anota qué habría hecho, no manda), `responder` o `apagado`, con el ok del dueño. Solo en privados con rol `cliente`; en un grupo no se puede, y a quien se mira por estar en uno tampoco: ahí llegan comprobantes de los clientes del cliente. Cambiarle el rol a un número la apaga. Mira desde que se prende.
- Usa `AVISO_ORG_ID`, `TYPESAFE_API_KEY`, `COMPROBANTES_TITULAR` y `AVISO_HORARIO`; no depende de la rutina. `clientes_aviso` con acción `ver` dice qué falta y las últimas 30 decisiones con las probabilidades, sin textos.
- **Qué va a Jev**: la foto (o el texto del PDF, hasta 4.000 caracteres: Jev no lee PDF), lo que venía escrito con ella, hasta 6 mensajes anteriores de ese chat y `COMPROBANTES_TITULAR`. Solo de chats prendidos o en prueba. Contesta dos preguntas, si es la constancia de un pago hecho y si es para el titular, y las dos tienen que llegar a `UMBRAL_COMPROBANTE` (0,9).
- **Ante la duda se calla**: sin clave, con Jev caído, un PDF escaneado, una foto en HD, muy chica o que no es JPEG, si ya contestó el dueño, si el mensaje tiene más de 30 min o con la sesión caída. Una respuesta por chat cada 30 min y 10 por hora entre todos. Cada mensaje se anota en `avisos_comprobantes` antes de mirarlo: un reinicio puede dejar uno sin contestar, nunca dos respuestas.
- **Se vuelve a mirar justo antes de salir de la cola** (`motivoParaCallar`): si mientras esperaba pasó el tiempo, se apagó, contestó el dueño o hubo un reinicio, no sale. Va por `metadata.controlDelBot`, que `lib/queue.js` revisa con la función registrada en `controlarAntesDeMandar`; sin función registrada, el envío no sale. `MCP_ENVIO=off` no la frena: se apaga con el modo del chat o sacando `COMPROBANTES_TITULAR`.
- Las imágenes son una función previa de la API de Jev (hay que pedirlas con el header `TypeSafe-Danger-Zone-Images`) y puede cambiar. Solo acepta entre 280 y 1568 px por lado y WhatsApp las manda de 1600: `lib/imagen.js` las achica, en el proceso aparte de `documentos-proceso.js`, con tope de 240 MB.
- La precisión con comprobantes reales no está medida: prender primero en `prueba` y mirar las decisiones.
