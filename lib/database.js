require("dotenv").config();

const { Pool } = require("pg");

// On Vercel every function instance gets its own pool, so use Neon's pooled
// (PgBouncer) connection string and keep each pool tiny.
const pool = new Pool({
    connectionString: process.env.DATABASE_URL_POOLED || process.env.DATABASE_URL,
    max: 1,
    idleTimeoutMillis: 10000,
    connectionTimeoutMillis: 10000
});

// Neon closes idle connections when its compute suspends. Without this handler
// that emits an unhandled 'error' event and crashes the process.
pool.on("error", (err) => {
    console.error("Postgres pool error:", err.message);
});

// bigint ids come back from pg as strings; convert to numbers for the client.
const toMessage = (row) => ({ ...row, id: Number(row.id) });

// Create the table once per cold start (no-op if it already exists).
let schemaReady;
function ensureSchema() {
    if (!schemaReady) {
        schemaReady = pool.query(`
            CREATE TABLE IF NOT EXISTS messages (
                id         BIGSERIAL PRIMARY KEY,
                username   VARCHAR(24)   NOT NULL,
                message    TEXT          NOT NULL,
                created_at TIMESTAMPTZ   DEFAULT now()
            )
        `).catch((err) => {
            schemaReady = null; // retry on next request
            throw err;
        });
    }
    return schemaReady;
}

/**
 * Most recent messages (oldest first). If afterId is given, only newer ones.
 */
async function getMessages(afterId = 0, limit = 50) {
    await ensureSchema();

    if (afterId > 0) {
        const { rows } = await pool.query(
            `SELECT id, username, message, created_at
               FROM messages
              WHERE id > $1
              ORDER BY id ASC
              LIMIT $2`,
            [afterId, limit]
        );
        return rows.map(toMessage);
    }

    const { rows } = await pool.query(
        `SELECT * FROM (
             SELECT id, username, message, created_at
               FROM messages
              ORDER BY id DESC
              LIMIT $1
         ) recent
         ORDER BY id ASC`,
        [limit]
    );
    return rows.map(toMessage);
}

async function addMessage(username, message) {
    await ensureSchema();

    const { rows } = await pool.query(
        `INSERT INTO messages (username, message)
         VALUES ($1, $2)
         RETURNING id, username, message, created_at`,
        [username, message]
    );
    return toMessage(rows[0]);
}

/**
 * Lowest message id still in the table (null if empty). Clients use this to
 * notice the chat was cleared: if it's above ids they're showing, those are gone.
 */
async function getOldestId() {
    await ensureSchema();

    const { rows } = await pool.query(`SELECT MIN(id) AS oldest FROM messages`);
    return rows[0].oldest === null ? null : Number(rows[0].oldest);
}

/**
 * Delete every message. The id sequence is NOT reset, so new messages keep
 * getting higher ids and clients polling with ?after=<id> still see them.
 */
async function clearMessages() {
    await ensureSchema();

    const { rowCount } = await pool.query(`DELETE FROM messages`);
    return rowCount;
}

module.exports = { pool, getMessages, addMessage, getOldestId, clearMessages };
