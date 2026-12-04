const WEBHOOK_URL = process.env.DISCORD_WEBHOOK_URL || ''

function formatDuration(ms) {
    const totalSec = Math.floor(ms / 1000)
    const min = Math.floor(totalSec / 60)
    const sec = totalSec % 60
    if (min === 0) return `${sec}s`
    return `${min}m ${sec}s`
}

export async function notifyBatchComplete({ batch, errors }) {
    if (!WEBHOOK_URL) {
        console.warn('[discord] DISCORD_WEBHOOK_URL not set, skipping notification')
        return
    }

    const duration = batch.completed_at - batch.created_at
    const allOk = batch.failed === 0
    const color = allOk ? 0x22c55e : (batch.sent > 0 ? 0xf59e0b : 0xef4444)
    const emoji = allOk ? '✅' : (batch.sent > 0 ? '⚠️' : '❌')

    const fields = [
        { name: 'Org', value: `\`${batch.org_id}\``, inline: true },
        { name: 'Enviados', value: `${batch.sent} / ${batch.total}`, inline: true },
        { name: 'Fallidos', value: `${batch.failed}`, inline: true },
        { name: 'Duración', value: formatDuration(duration), inline: true },
        { name: 'Batch ID', value: `\`${batch.id}\``, inline: false }
    ]

    if (errors && errors.length > 0) {
        const errList = errors.slice(0, 10).map(e => `• \`${e.phone}\` — ${e.error}`).join('\n')
        const more = errors.length > 10 ? `\n_...y ${errors.length - 10} más_` : ''
        fields.push({ name: 'Errores', value: errList + more, inline: false })
    }

    const payload = {
        embeds: [{
            title: `${emoji} Batch de WhatsApp completado`,
            color,
            fields,
            timestamp: new Date(batch.completed_at).toISOString()
        }]
    }

    try {
        const res = await fetch(WEBHOOK_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
        })
        if (!res.ok) {
            const txt = await res.text()
            console.error(`[discord] webhook failed ${res.status}: ${txt}`)
        }
    } catch (e) {
        console.error('[discord] webhook error:', e.message)
    }
}

/** Aviso de sesión de WhatsApp que lleva demasiado sin conectar. Nunca lanza. */
export async function notifySessionStuck({ orgId, desdeMs }) {
    if (!WEBHOOK_URL) {
        console.warn('[discord] DISCORD_WEBHOOK_URL not set, skipping notification')
        return false
    }
    try {
        const res = await fetch(WEBHOOK_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                embeds: [{
                    title: '🔴 Sesión de WhatsApp sin conectar',
                    color: 0xef4444,
                    description: `La sesión \`${orgId}\` lleva ${formatDuration(desdeMs)} sin conectar. El bot reintenta solo; si no vuelve, reiniciala con POST /api/session/restart.`,
                    timestamp: new Date().toISOString()
                }]
            })
        })
        if (!res.ok) console.error(`[discord] webhook failed ${res.status}: ${await res.text()}`)
        return res.ok
    } catch (e) {
        console.error('[discord] webhook error:', e.message)
        return false
    }
}

// Hora de Paraguay (UTC-3) para los avisos.
const horaPy = (ts) => new Date(ts - 3 * 3600_000).toISOString().slice(11, 19) + ' (UTC-3)'
const listaOrgs = (orgIds) => orgIds.slice(0, 15).map((o) => `\`${o}\``).join(', ') + (orgIds.length > 15 ? ` y ${orgIds.length - 15} más` : '')

async function postEmbed(embed) {
    if (!WEBHOOK_URL) {
        console.warn('[discord] DISCORD_WEBHOOK_URL not set, skipping notification')
        return false
    }
    try {
        const res = await fetch(WEBHOOK_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ embeds: [embed] })
        })
        if (!res.ok) console.error(`[discord] webhook failed ${res.status}: ${await res.text()}`)
        return res.ok
    } catch (e) {
        console.error('[discord] webhook error:', e.message)
        return false
    }
}

export function notifyWaveStart({ count, orgIds, at, windowMs }) {
    return postEmbed({
        title: '🌊 Ola de caídas de WhatsApp (503)',
        color: 0xf59e0b,
        description: `${count} sesiones cerraron con 503 en ${Math.round(windowMs / 60_000)} min (desde ${horaPy(at)}). Es una caída general de WhatsApp, no algo local; las sesiones reconectan solas.
Sesiones: ${listaOrgs(orgIds)}`,
        timestamp: new Date(at).toISOString()
    })
}

export function notifyWaveEnd({ count, reconectadas, caidas, startedAt, endedAt }) {
    return postEmbed({
        title: caidas === 0 ? '✅ Terminó la ola de caídas de WhatsApp' : '⚠️ Terminó la ola de caídas, quedan sesiones caídas',
        color: caidas === 0 ? 0x22c55e : 0xef4444,
        description: `Ola de ${horaPy(startedAt)} a ${horaPy(endedAt)}: ${count} sesiones afectadas, ${reconectadas} reconectaron, ${caidas} siguen caídas.`,
        timestamp: new Date(endedAt).toISOString()
    })
}

export function notifySessionBack({ orgId, caidaMs, at }) {
    return postEmbed({
        title: '🟢 Volvió una sesión de WhatsApp',
        color: 0x22c55e,
        description: `Volvió \`${orgId}\` a las ${horaPy(at)}; estuvo caída ${formatDuration(caidaMs)}.`,
        timestamp: new Date(at).toISOString()
    })
}
