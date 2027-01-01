import Database from 'better-sqlite3'
import path from 'path'
import fs from 'fs'

const dataDir = process.env.DATA_DIR || path.join(process.cwd(), 'data')
if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true })

const dbPath = path.join(dataDir, 'bot.db')
export const db = new Database(dbPath)

db.pragma('journal_mode = WAL')
db.pragma('foreign_keys = ON')

// ── Schema ────────────────────────────────────────────────────────────────────

db.exec(`
CREATE TABLE IF NOT EXISTS outgoing_queue (
    id                  INTEGER PRIMARY KEY AUTOINCREMENT,
    org_id              TEXT    NOT NULL,
    batch_id            TEXT,
    phone               TEXT    NOT NULL,
    kind                TEXT    NOT NULL,           -- text | document | compound | image | video | gif | audio | sticker | location | contact | delete | react | edit | forward | status
    message             TEXT,
    document_base64     TEXT,
    document_filename   TEXT,
    document_mimetype   TEXT,
    metadata_json       TEXT,                       -- opaque JSON passthrough
    status              TEXT    NOT NULL DEFAULT 'pending',
    error               TEXT,
    attempts            INTEGER NOT NULL DEFAULT 0,
    created_at          INTEGER NOT NULL,
    sent_at             INTEGER
);
CREATE INDEX IF NOT EXISTS idx_queue_status ON outgoing_queue(org_id, status);
CREATE INDEX IF NOT EXISTS idx_queue_batch  ON outgoing_queue(batch_id);
-- Los UPDATE de arranque de lib/queue.js filtran solo por status, y el índice de arriba arranca por
-- org_id: sin esto recorren la tabla entera, y con GBs de document_base64 eso tarda minutos.
CREATE INDEX IF NOT EXISTS idx_queue_status_created ON outgoing_queue(status, created_at);
-- Solo indexa los envíos que todavía cargan el archivo. La purga de payload (lib/queue.js) busca ahí:
-- cada envío purgado sale del índice, así que la hora siguiente no vuelve a recorrer los miles que ya limpió.
-- Se mide desde el envío (sent_at), no desde el encolado: un mensaje que esperó horas en la cola sale recién ahora.
-- Los envíos failed no tienen sent_at y caen a created_at.
CREATE INDEX IF NOT EXISTS idx_queue_payload ON outgoing_queue(status, COALESCE(sent_at, created_at)) WHERE document_base64 IS NOT NULL;

CREATE TABLE IF NOT EXISTS batches (
    id           TEXT    PRIMARY KEY,
    org_id       TEXT    NOT NULL,
    total        INTEGER NOT NULL,
    sent         INTEGER NOT NULL DEFAULT 0,
    failed       INTEGER NOT NULL DEFAULT 0,
    status       TEXT    NOT NULL DEFAULT 'processing',
    callback_url TEXT,
    created_at   INTEGER NOT NULL,
    completed_at INTEGER,
    notified_at  INTEGER
);

CREATE TABLE IF NOT EXISTS message_store (
    org_id       TEXT    NOT NULL,
    remote_jid   TEXT    NOT NULL,
    message_id   TEXT    NOT NULL,
    from_me      INTEGER NOT NULL,
    message_json TEXT    NOT NULL,
    created_at   INTEGER NOT NULL,
    PRIMARY KEY (org_id, remote_jid, message_id, from_me)
);
CREATE INDEX IF NOT EXISTS idx_msg_store_created ON message_store(created_at);
CREATE INDEX IF NOT EXISTS idx_msg_store_org_msg ON message_store(org_id, message_id);

-- Inbound webhooks: por orgId, a dónde mandar notificaciones cuando llega un msg.
-- Si una org no tiene fila acá → comportamiento idéntico al pre-feature
-- (el handler de mensajes solo guarda en message_store, no notifica afuera).
CREATE TABLE IF NOT EXISTS inbound_webhooks (
    org_id     TEXT    PRIMARY KEY,
    url        TEXT    NOT NULL,
    secret     TEXT    NOT NULL,
    enabled    INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

-- Rutas del webhook OMNICHANNEL registradas por la app dueña de la sesión (KuSystem
-- la manda al vincular la línea). Se suman a ORG_INBOUND_ROUTES, que las tapa
-- cuando una org está en los dos. Distinta de inbound_webhooks, que es del
-- webhook clásico. Vive en DATA_DIR, o sea en el disco: sobrevive a los deploys.
-- Configuración por sesión que se cambia en caliente desde el admin de flota (sin tocar envs ni deployar).
-- reenviar_rechazos: si un envío a un grupo que WhatsApp rechaza se reenvía una vez (ver
-- handleServerRejection). Apagado por defecto: sin fila = apagado.
CREATE TABLE IF NOT EXISTS org_settings (
    org_id             TEXT    PRIMARY KEY,
    reenviar_rechazos  INTEGER NOT NULL DEFAULT 0,
    updated_at         INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS org_inbound_routes (
    org_id     TEXT    PRIMARY KEY,
    url        TEXT    NOT NULL,
    secret     TEXT    NOT NULL,
    updated_at INTEGER NOT NULL
);

-- Address book sincronizado por sesión. Alimenta la audiencia "todos mis
-- contactos" al publicar un estado. Se llena desde los eventos de Baileys
-- (messaging-history.set / contacts.upsert / contacts.set).
CREATE TABLE IF NOT EXISTS contacts (
    org_id     TEXT    NOT NULL,
    jid        TEXT    NOT NULL,            -- @s.whatsapp.net (número real)
    name       TEXT,                        -- nombre agendado por el usuario
    notify     TEXT,                        -- push name del contacto
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (org_id, jid)
);
CREATE INDEX IF NOT EXISTS idx_contacts_org ON contacts(org_id);
`)

// ── Migrations (columns added after initial schema) ───────────────────────────
// Safely add columns that may not exist on older DBs — errors are ignored.

const migrations = [
    `ALTER TABLE outgoing_queue ADD COLUMN metadata_json TEXT`,
    `ALTER TABLE batches ADD COLUMN callback_url TEXT`,
    `ALTER TABLE outgoing_queue ADD COLUMN quoted_message_id TEXT`,
    `ALTER TABLE outgoing_queue ADD COLUMN status_options TEXT`,
    // Quién escribió el mensaje en un grupo: sin esto no se puede responder citándolo.
    `ALTER TABLE message_store ADD COLUMN participant TEXT`,
    // Responder a un envío anterior de la cola: quien encola conoce el número del envío, no el id del
    // mensaje, que recién existe cuando sale. Cada envío guarda el id con el que salió.
    `ALTER TABLE outgoing_queue ADD COLUMN quoted_job_id INTEGER`,
    `ALTER TABLE outgoing_queue ADD COLUMN sent_message_id TEXT`,
    // Cuántas veces se reenvió porque WhatsApp lo rechazó después de salir (ver handleServerRejection).
    `ALTER TABLE outgoing_queue ADD COLUMN rejected_resends INTEGER NOT NULL DEFAULT 0`,
    // Lo que el MCP de solo lectura (lib/mcp.js) muestra de cada mensaje: el nombre que el contacto se puso
    // (pushName), la hora en que se mandó (ms; el history sync llega con horas viejas y created_at es la
    // llegada al bot) y el jid alternativo de Baileys 7 (el número cuando el chat vino como @lid).
    `ALTER TABLE message_store ADD COLUMN push_name TEXT`,
    `ALTER TABLE message_store ADD COLUMN sent_at INTEGER`,
    `ALTER TABLE message_store ADD COLUMN remote_jid_alt TEXT`,
]
for (const sql of migrations) {
    try { db.exec(sql) } catch { /* column already exists */ }
}

// El MCP lista los chats de una sesión y lee uno: sin esto cada consulta recorre el store de todas las
// sesiones. Sobre una base grande se crea una vez, en el primer arranque tras el deploy.
db.exec(`CREATE INDEX IF NOT EXISTS idx_msg_store_org_chat ON message_store(org_id, remote_jid, created_at)`)

// Cuánto tardó el arranque hasta acá (node + abrir la base + crear índices): una base de GBs en un
// disco de red se nota en esta línea. Después siguen la recuperación de la cola y el listen.
console.log(`[boot] base lista en ${process.uptime().toFixed(1)}s`)

export function now() {
    return Date.now()
}

// ── Inbound webhooks API ──────────────────────────────────────────────────────

const upsertInboundWebhookStmt = db.prepare(`
    INSERT INTO inbound_webhooks (org_id, url, secret, enabled, created_at, updated_at)
    VALUES (@orgId, @url, @secret, @enabled, @now, @now)
    ON CONFLICT(org_id) DO UPDATE SET
        url        = excluded.url,
        secret     = excluded.secret,
        enabled    = excluded.enabled,
        updated_at = excluded.updated_at
`)

const selectEnabledInboundWebhookStmt = db.prepare(`
    SELECT org_id, url, secret, enabled
    FROM inbound_webhooks
    WHERE org_id = ? AND enabled = 1
`)

const selectInboundWebhookStmt = db.prepare(`
    SELECT org_id, url, secret, enabled
    FROM inbound_webhooks
    WHERE org_id = ?
`)

const deleteInboundWebhookStmt = db.prepare(`DELETE FROM inbound_webhooks WHERE org_id = ?`)

export function upsertInboundWebhook({ orgId, url, secret, enabled = 1 }) {
    upsertInboundWebhookStmt.run({
        orgId,
        url,
        secret,
        enabled: enabled ? 1 : 0,
        now: now(),
    })
}

/**
 * Devuelve el webhook SOLO si está habilitado. El handler de mensajes usa esto
 * para decidir si emitir o no — early return cuando no hay configuración.
 */
export function getEnabledInboundWebhook(orgId) {
    return selectEnabledInboundWebhookStmt.get(orgId)
}

/**
 * Devuelve la fila completa (incluso si está disabled). Para la API de gestión.
 */
export function getInboundWebhook(orgId) {
    return selectInboundWebhookStmt.get(orgId)
}

export function deleteInboundWebhook(orgId) {
    deleteInboundWebhookStmt.run(orgId)
}

// ── Rutas del webhook omnichannel registradas por la app ──────────────────────

const upsertOrgInboundRouteStmt = db.prepare(`
    INSERT INTO org_inbound_routes (org_id, url, secret, updated_at)
    VALUES (@orgId, @url, @secret, @now)
    ON CONFLICT(org_id) DO UPDATE SET
        url        = excluded.url,
        secret     = excluded.secret,
        updated_at = excluded.updated_at
`)

const selectOrgInboundRouteStmt = db.prepare(`
    SELECT org_id, url, secret, updated_at
    FROM org_inbound_routes
    WHERE org_id = ?
`)

const selectOrgSettingsStmt = db.prepare(`SELECT org_id, reenviar_rechazos, updated_at FROM org_settings WHERE org_id = ?`)
const listOrgSettingsStmt = db.prepare(`SELECT org_id, reenviar_rechazos, updated_at FROM org_settings ORDER BY org_id`)
const upsertOrgSettingsStmt = db.prepare(`
    INSERT INTO org_settings (org_id, reenviar_rechazos, updated_at) VALUES (@orgId, @reenviarRechazos, @now)
    ON CONFLICT(org_id) DO UPDATE SET reenviar_rechazos = excluded.reenviar_rechazos, updated_at = excluded.updated_at
`)
const aSettings = (row, orgId) => ({
    orgId: row?.org_id ?? orgId,
    reenviarRechazos: row?.reenviar_rechazos === 1,
    updatedAt: row?.updated_at ?? null,
})

/** Configuración de una sesión. Sin fila, todo apagado. */
export function getOrgSettings(orgId) {
    return aSettings(selectOrgSettingsStmt.get(orgId), orgId)
}

export function listOrgSettings() {
    return listOrgSettingsStmt.all().map((r) => aSettings(r))
}

export function setOrgSettings(orgId, { reenviarRechazos }) {
    upsertOrgSettingsStmt.run({ orgId, reenviarRechazos: reenviarRechazos ? 1 : 0, now: now() })
    return getOrgSettings(orgId)
}

export function upsertOrgInboundRoute({ orgId, url, secret }) {
    upsertOrgInboundRouteStmt.run({ orgId, url, secret, now: now() })
}

/** `{ org_id, url, secret, updated_at }` o `undefined` si la org no registró ruta. */
export function getOrgInboundRoute(orgId) {
    return selectOrgInboundRouteStmt.get(orgId)
}
