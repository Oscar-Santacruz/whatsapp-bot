// Límites de tasa de ENTRADA: cuántos pedidos acepta la API, por org y por IP. Lo que pasa el límite
// responde 429 con `Retry-After` (segundos).
//
// No confundir con el anti-ban de la cola (lib/queue.js): ese espacia lo que SALE hacia WhatsApp
// (5-10 s entre mensajes por sesión) y no rechaza nada; esto frena lo que ENTRA antes de encolarlo.
//
// En memoria y sin dependencias: el bot corre una sola instancia (deploy-single en Oracle, una en Render;
// nunca dos con la misma sesión de Baileys), así que no hay contadores que compartir entre procesos. Un
// reinicio los pone en cero, y eso está bien: el peor caso es una ventana más de intentos.
//
// Cada límite es un balde de fichas: arranca lleno (`max`) y se rellena parejo, `max` por ventana. Una
// ráfaga de hasta `max` pasa entera (los recordatorios de cobranza de flota salen así, uno atrás de otro) y
// después se sostiene `max` por ventana. Con `max = 0` (env en 0) ese límite queda apagado.

/** Entero ≥ 0 del env, o el default si no está o no es un número. */
export function enteroEnv(valor, porDefecto) {
    if (valor === undefined || valor === null || String(valor).trim() === '') return porDefecto
    const n = Number(valor)
    return Number.isInteger(n) && n >= 0 ? n : porDefecto
}

export function crearLimitador({ max, ventanaMs, ahora = Date.now }) {
    const cubos = new Map()
    const tasa = max / ventanaMs // fichas por ms
    let proximaLimpieza = 0

    function cargar(clave, t) {
        let c = cubos.get(clave)
        if (!c) {
            c = { fichas: max, t }
            cubos.set(clave, c)
            return c
        }
        c.fichas = Math.min(max, c.fichas + (t - c.t) * tasa)
        c.t = t
        return c
    }

    // Un balde que ya se volvió a llenar es igual a uno que no existe: se borra, así el Map no crece con
    // cada IP o org que pasó una vez.
    function limpiar(t) {
        if (t < proximaLimpieza) return
        proximaLimpieza = t + ventanaMs
        for (const [k, c] of cubos) {
            if (c.fichas + (t - c.t) * tasa >= max) cubos.delete(k)
        }
    }

    /** Segundos hasta que el balde vuelva a tener una ficha entera (mínimo 1). */
    function espera(c) {
        return Math.max(1, Math.ceil((1 - c.fichas) / tasa / 1000))
    }

    return {
        max,
        ventanaMs,
        /** Gasta una ficha si hay. `{ ok: true }` o `{ ok: false, retryAfter }`. */
        consumir(clave) {
            if (max === 0) return { ok: true }
            const t = ahora()
            limpiar(t)
            const c = cargar(clave, t)
            if (c.fichas >= 1) {
                c.fichas -= 1
                return { ok: true }
            }
            return { ok: false, retryAfter: espera(c) }
        },
        /** Sin gastar nada: segundos de espera si el balde está vacío, o 0 si hay ficha. */
        bloqueado(clave) {
            if (max === 0) return 0
            const t = ahora()
            limpiar(t)
            if (!cubos.has(clave)) return 0
            const c = cargar(clave, t)
            return c.fichas >= 1 ? 0 : espera(c)
        },
        /** Gasta una ficha aunque no haya (no baja de 0). Devuelve la espera si con esto quedó vacío, o 0. */
        registrar(clave) {
            if (max === 0) return 0
            const t = ahora()
            limpiar(t)
            const c = cargar(clave, t)
            const antes = c.fichas
            c.fichas = Math.max(0, c.fichas - 1)
            return antes >= 1 && c.fichas < 1 ? espera(c) : 0
        },
        tamaño() {
            return cubos.size
        },
    }
}

export function responder429(res, retryAfter, error) {
    res.set('Retry-After', String(retryAfter))
    return res.status(429).json({ code: 'RATE_LIMITED', error, retryAfter })
}

// ── Intentos con token inválido, por IP ──────────────────────────────────────
//
// API_TOKEN y MCP_TOKEN se comparan en tiempo constante, pero sin esto se podían probar sin tope. Después de
// RATE_LIMIT_AUTH_FALLOS respuestas 401 desde una IP, esa IP recibe 429 en TODO (también con el token
// bueno: si el bloqueo dejara pasar el token correcto, el que adivina seguiría probando a la misma
// velocidad y sabría cuándo acertó) hasta que se rellena una ficha: una prueba más cada
// ventana / RATE_LIMIT_AUTH_FALLOS. Flota y KuSystem nunca reciben un 401 con el token bien puesto.
// `/health` queda afuera: es público y lo miran el deploy y Render.

const fallosAuth = crearLimitador({
    max: enteroEnv(process.env.RATE_LIMIT_AUTH_FALLOS, 10),
    ventanaMs: enteroEnv(process.env.RATE_LIMIT_AUTH_VENTANA_S, 900) * 1000 || 900_000,
})

export function ipDelPedido(req) {
    return req.ip || req.socket?.remoteAddress || '-'
}

export function bloqueoPorFallosDeAuth(req, res, next) {
    if (req.path === '/health') return next()
    const ip = ipDelPedido(req)
    const espera = fallosAuth.bloqueado(ip)
    if (espera) return responder429(res, espera, 'Too many requests with an invalid token. Retry later.')
    res.on('finish', () => {
        if (res.statusCode !== 401) return
        const bloqueo = fallosAuth.registrar(ip)
        if (bloqueo) {
            console.warn(`[rate-limit] ${ip} bloqueada: ${fallosAuth.max} pedidos con token inválido (una prueba más en ${bloqueo}s)`)
        }
    })
    next()
}

// ── Pedidos autenticados, por org ────────────────────────────────────────────
//
// Van después de requireAuth (o del token del MCP): un pedido sin token no gasta el cupo de nadie. Flota y
// KuSystem usan el mismo API_TOKEN, así que "por token" sería un solo cupo para todos: el balde es por
// categoría y org (orgId del path, del body o del query; sin orgId, un balde común de la categoría).
// Los números están muy por encima del uso real (ver AGENTS.md, "Límites de tasa").

const POR_MIN = 60_000

const DEFINICIONES = {
    // Encolan un envío real (texto, archivo, borrado, estado, batch). La cola los saca de a uno cada 5-10 s,
    // así que 300 por minuto ya son ~40 min de cola para esa sesión.
    envio: { env: 'RATE_LIMIT_ENVIO_POR_MIN', max: 300, ventanaMs: POR_MIN },
    // /send-sync manda YA, sin cola ni pausa anti-ban (es de prueba).
    'send-sync': { env: 'RATE_LIMIT_SEND_SYNC_POR_MIN', max: 10, ventanaMs: POR_MIN },
    // "Escribiendo…": va directo a WhatsApp, sin cola.
    presencia: { env: 'RATE_LIMIT_PRESENCIA_POR_MIN', max: 120, ventanaMs: POR_MIN },
    // Le preguntan a WhatsApp (foto de perfil, grupos): muchas seguidas y WhatsApp limita o marca el número.
    'consulta-wa': { env: 'RATE_LIMIT_CONSULTA_WA_POR_MIN', max: 60, ventanaMs: POR_MIN },
    // Lecturas de la base local. KuSystem sondea /api/job cada 600 ms por envío y las pantallas de QR, el
    // status cada 3 s: alto a propósito.
    lectura: { env: 'RATE_LIMIT_LECTURA_POR_MIN', max: 3000, ventanaMs: POR_MIN },
    // Cambian configuración o reenvían al SAAS (rutas, webhooks, ajustes, cancelar cola, replay, import).
    config: { env: 'RATE_LIMIT_CONFIG_POR_MIN', max: 30, ventanaMs: POR_MIN },
    // Abren o cierran el socket de una sesión (connect, logout, release, load).
    sesion: { env: 'RATE_LIMIT_SESION_POR_MIN', max: 20, ventanaMs: POR_MIN },
    // Pedir un código de vinculación le pide a WhatsApp un código nuevo cada vez: 5 cada 10 minutos por org.
    pair: { env: 'RATE_LIMIT_PAIR_POR_10_MIN', max: 5, ventanaMs: 10 * POR_MIN },
    // MCP de solo lectura (un solo token, un solo cupo).
    mcp: { env: 'RATE_LIMIT_MCP_POR_MIN', max: 120, ventanaMs: POR_MIN },
}

const limitadores = Object.fromEntries(
    Object.entries(DEFINICIONES).map(([cat, d]) => [cat, crearLimitador({ max: enteroEnv(process.env[d.env], d.max), ventanaMs: d.ventanaMs })])
)

export function orgIdDelPedido(req) {
    const v = req.params?.orgId ?? req.body?.orgId ?? req.query?.orgId
    return typeof v === 'string' && v ? v.slice(0, 100) : '-'
}

// Un aviso por balde cuando empieza a cortar, no uno por pedido rechazado.
const avisados = new Set()

/** true si pasa; si no, ya respondió 429. */
export function pasaLimite(categoria, clave, res) {
    const lim = limitadores[categoria]
    if (!lim) throw new Error(`categoría de límite desconocida: ${categoria}`)
    const k = `${categoria}:${clave}`
    const r = lim.consumir(clave)
    if (r.ok) {
        avisados.delete(k)
        return true
    }
    if (!avisados.has(k)) {
        avisados.add(k)
        console.warn(`[rate-limit] ${categoria} ${clave}: más de ${lim.max} pedidos en ${lim.ventanaMs / 1000}s, 429 por ${r.retryAfter}s`)
    }
    responder429(res, r.retryAfter, 'Too many requests. Retry later.')
    return false
}

/** Middleware por categoría, para poner después de requireAuth. */
export function limitar(categoria) {
    if (!limitadores[categoria]) throw new Error(`categoría de límite desconocida: ${categoria}`)
    return (req, res, next) => {
        if (pasaLimite(categoria, orgIdDelPedido(req), res)) next()
    }
}
