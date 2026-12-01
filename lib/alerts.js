// Alertas del bot por todos los canales configurados a la vez.
//
// El 30/11/2026 las 24 sesiones cayeron con "stream error 405" y nadie se enteró: el bot reintentaba en
// silencio y el único canal de salida era el webhook de Discord de los batches. Acá cada alerta sale por
// todos los canales que tengan su env cargada, en paralelo y con timeout: uno caído no frena a los demás.
// El WhatsApp mismo no es canal a propósito: es lo que se cae.

const TIMEOUT_MS = Number(process.env.ALERT_TIMEOUT_MS ?? 10_000)
const BOT_NAME = process.env.ALERT_BOT_NAME || 'whatsapp-bot'

const LEVELS = {
    critical: { emoji: '🚨', color: 0xef4444, ntfyPriority: 5, ntfyTags: 'rotating_light' },
    warning: { emoji: '⚠️', color: 0xf59e0b, ntfyPriority: 4, ntfyTags: 'warning' },
    resolved: { emoji: '✅', color: 0x22c55e, ntfyPriority: 3, ntfyTags: 'white_check_mark' },
    info: { emoji: 'ℹ️', color: 0x3b82f6, ntfyPriority: 2, ntfyTags: 'information_source' },
}

const list = (v) => String(v ?? '').split(',').map((s) => s.trim()).filter(Boolean)

function withTimeout(url, init) {
    return fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) }).then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text().catch(() => '')).slice(0, 200)}`)
        return res
    })
}

/** Canales activos según el env. Se lee en cada envío: los tests y un cambio de env no necesitan reiniciar el módulo. */
export function configuredChannels(env = process.env) {
    const channels = []

    if (env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_IDS) {
        channels.push({
            name: 'telegram',
            send: ({ title, body, level }) => Promise.all(list(env.TELEGRAM_CHAT_IDS).map((chatId) =>
                withTimeout(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        chat_id: chatId,
                        text: `${title}\n\n${body}`,
                        // Un warning o un resolved no tiene que despertar a nadie; un critical sí.
                        disable_notification: level === 'info' || level === 'resolved',
                    }),
                }))),
        })
    }

    if (env.NTFY_URL) {
        channels.push({
            name: 'ntfy',
            send: ({ title, body, level }) => {
                const l = LEVELS[level] ?? LEVELS.info
                const headers = {
                    // Los headers HTTP no aceptan emojis ni tildes sin codificar: ntfy lee RFC 2047.
                    Title: `=?UTF-8?B?${Buffer.from(title).toString('base64')}?=`,
                    Priority: String(l.ntfyPriority),
                    Tags: l.ntfyTags,
                }
                if (env.NTFY_TOKEN) headers.Authorization = `Bearer ${env.NTFY_TOKEN}`
                return withTimeout(env.NTFY_URL, { method: 'POST', headers, body })
            },
        })
    }

    const discordUrl = env.ALERT_DISCORD_WEBHOOK_URL || env.DISCORD_WEBHOOK_URL
    if (discordUrl) {
        channels.push({
            name: 'discord',
            send: ({ title, body, level }) => withTimeout(discordUrl, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    // @everyone solo en critical: es lo que hace sonar el celular.
                    content: level === 'critical' ? '@everyone' : undefined,
                    embeds: [{
                        title: title.slice(0, 256),
                        description: body.slice(0, 4000),
                        color: (LEVELS[level] ?? LEVELS.info).color,
                        timestamp: new Date().toISOString(),
                    }],
                }),
            }),
        })
    }

    if (env.SLACK_WEBHOOK_URL) {
        channels.push({
            name: 'slack',
            send: ({ title, body, level }) => withTimeout(env.SLACK_WEBHOOK_URL, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ text: `${level === 'critical' ? '<!channel> ' : ''}*${title}*\n${body}` }),
            }),
        })
    }

    if (env.RESEND_API_KEY && env.ALERT_EMAIL_TO) {
        channels.push({
            name: 'email',
            send: ({ title, body }) => withTimeout('https://api.resend.com/emails', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${env.RESEND_API_KEY}` },
                body: JSON.stringify({
                    from: env.ALERT_EMAIL_FROM || 'alertas@resend.dev',
                    to: list(env.ALERT_EMAIL_TO),
                    subject: title,
                    text: body,
                }),
            }),
        })
    }

    if (env.ALERT_WEBHOOK_URL) {
        channels.push({
            name: 'webhook',
            send: (alert) => withTimeout(env.ALERT_WEBHOOK_URL, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ bot: BOT_NAME, ...alert, at: new Date().toISOString() }),
            }),
        })
    }

    return channels
}

/**
 * Manda la alerta por todos los canales a la vez. Nunca tira: devuelve qué canal salió y cuál no.
 * @param {{ level: 'critical'|'warning'|'resolved'|'info', title: string, body?: string }} alert
 */
export async function sendAlert({ level = 'info', title, body = '' }, env = process.env) {
    const fullTitle = `${(LEVELS[level] ?? LEVELS.info).emoji} [${BOT_NAME}] ${title}`
    const channels = configuredChannels(env)
    const log = level === 'critical' ? console.error : console.warn
    log(`[alerts] ${level}: ${title}${body ? ` | ${body.replace(/\n/g, ' | ')}` : ''}`)
    if (channels.length === 0) {
        console.warn('[alerts] sin canales configurados: la alerta solo quedó en el log')
        return { sent: [], failed: [] }
    }
    const results = await Promise.allSettled(channels.map((c) => c.send({ level, title: fullTitle, body })))
    const sent = []
    const failed = []
    results.forEach((r, i) => {
        if (r.status === 'fulfilled') sent.push(channels[i].name)
        else {
            failed.push(channels[i].name)
            console.error(`[alerts] ${channels[i].name} falló: ${r.reason?.message ?? r.reason}`)
        }
    })
    return { sent, failed }
}
