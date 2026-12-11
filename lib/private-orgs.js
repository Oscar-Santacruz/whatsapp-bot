// Sesiones privadas: lo que llega no sale del bot.
//
// Una sesión que solo se vincula para leer (por ejemplo, el número personal de alguien, que se consulta por el
// MCP de solo lectura) no tiene que mandar sus conversaciones a ningún webhook. Sin esto, una org nueva sin
// ruta propia cae al destino por defecto (`ORG_INBOUND_WEBHOOK_URL`, hoy flota) y sus chats viajan ahí, y el
// history sync del vínculo los reenvía también.
//
// `PRIVATE_ORG_IDS`: orgIds separados por coma. Para esas sesiones:
//   - no se dispara ningún webhook (ni el clásico ni el omnichannel), tampoco el replay manual;
//   - el history sync que llega al vincular se guarda en `message_store` en vez de reenviarse.
// Se lee en cada llamada: un test (o un cambio de env sin reinicio, si alguna vez lo hay) no queda pegado.

function parseLista(valor) {
    return new Set(
        String(valor ?? '')
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
    )
}

export function esOrgPrivada(orgId) {
    if (!orgId) return false
    return parseLista(process.env.PRIVATE_ORG_IDS).has(orgId)
}

export { parseLista }
