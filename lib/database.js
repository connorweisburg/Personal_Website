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

// Chat resets every day at midnight in this timezone (IANA name).
const TIMEZONE = process.env.CHAT_TIMEZONE || "America/Los_Angeles";

// SQL for "the most recent midnight" in TIMEZONE, as a timestamptz. $1 = TIMEZONE.
// Postgres handles daylight-saving changes.
const LAST_MIDNIGHT = `(date_trunc('day', now() AT TIME ZONE $1) AT TIME ZONE $1)`;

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
            );

            -- Hashed sender IP, used only for rate limiting (never sent to clients)
            ALTER TABLE messages ADD COLUMN IF NOT EXISTS ip_hash TEXT;

            CREATE INDEX IF NOT EXISTS messages_ip_hash_created_at_idx
                ON messages (ip_hash, created_at);
        `).catch((err) => {
            schemaReady = null; // retry on next request
            throw err;
        });
    }
    return schemaReady;
}

/*
 * Daily reset.
 * Every read only returns messages created since the last midnight, so old
 * messages disappear at exactly midnight. The rows themselves are deleted
 * lazily: at most once a minute per function instance, on the next request.
 */
const CLEANUP_INTERVAL_MS = 60 * 1000;
let lastCleanup = 0;

async function deleteExpiredMessages() {
    if (Date.now() - lastCleanup < CLEANUP_INTERVAL_MS) return;
    lastCleanup = Date.now();

    try {
        await pool.query(
            `DELETE FROM messages WHERE created_at < ${LAST_MIDNIGHT}`,
            [TIMEZONE]
        );
    } catch (err) {
        lastCleanup = 0; // try again next request
        console.error("Daily cleanup failed:", err.message);
    }
}

async function prepare() {
    await ensureSchema();
    await deleteExpiredMessages();
}

/**
 * Today's messages (oldest first). If afterId is given, only newer ones.
 */
async function getMessages(afterId = 0, limit = 50) {
    await prepare();

    if (afterId > 0) {
        const { rows } = await pool.query(
            `SELECT id, username, message, created_at
               FROM messages
              WHERE id > $2
                AND created_at >= ${LAST_MIDNIGHT}
              ORDER BY id ASC
              LIMIT $3`,
            [TIMEZONE, afterId, limit]
        );
        return rows.map(toMessage);
    }

    const { rows } = await pool.query(
        `SELECT * FROM (
             SELECT id, username, message, created_at
               FROM messages
              WHERE created_at >= ${LAST_MIDNIGHT}
              ORDER BY id DESC
              LIMIT $2
         ) recent
         ORDER BY id ASC`,
        [TIMEZONE, limit]
    );
    return rows.map(toMessage);
}

// Rate limit: at most RATE_LIMIT_COUNT messages per RATE_LIMIT_SECONDS per IP.
const RATE_LIMIT_COUNT = 5;
const RATE_LIMIT_SECONDS = 10;

/**
 * Saves a message, unless this IP has hit the rate limit.
 * The check and insert are one statement, so there's no gap between them.
 * Returns the saved message, or null if rate-limited.
 */
async function addMessage(username, message, ipHash) {
    await ensureSchema();

    const { rows } = await pool.query(
        `INSERT INTO messages (username, message, ip_hash)
         SELECT $1, $2, $3
          WHERE (
              SELECT count(*) FROM messages
               WHERE ip_hash = $3
                 AND created_at > now() - make_interval(secs => $4)
          ) < $5
         RETURNING id, username, message, created_at`,
        [username, message, ipHash, RATE_LIMIT_SECONDS, RATE_LIMIT_COUNT]
    );
    return rows.length ? toMessage(rows[0]) : null;
}

/**
 * Lowest id among today's messages (null if none). Clients use this to notice
 * the chat was cleared: if it's above ids they're showing, those are gone.
 */
async function getOldestId() {
    await ensureSchema();

    const { rows } = await pool.query(
        `SELECT MIN(id) AS oldest FROM messages WHERE created_at >= ${LAST_MIDNIGHT}`,
        [TIMEZONE]
    );
    return rows[0].oldest === null ? null : Number(rows[0].oldest);
}

/**
 * When the next daily reset happens (next midnight in TIMEZONE).
 * Computed in JS so it costs no query.
 */
function getNextReset(now = new Date()) {
    // Today's date in TIMEZONE, e.g. "2026-11-29"
    const ymd = new Intl.DateTimeFormat("en-CA", {
        timeZone: TIMEZONE, year: "numeric", month: "2-digit", day: "2-digit"
    }).format(now);
    const [y, m, d] = ymd.split("-").map(Number);

    // Midnight of the next day, expressed as if it were UTC...
    const guess = Date.UTC(y, m - 1, d + 1);

    // ...then shift by TIMEZONE's UTC offset at that moment (handles DST).
    const offsetAt = (t) => {
        const parts = new Intl.DateTimeFormat("en-US", {
            timeZone: TIMEZONE, hourCycle: "h23",
            year: "numeric", month: "2-digit", day: "2-digit",
            hour: "2-digit", minute: "2-digit", second: "2-digit"
        }).formatToParts(new Date(t));
        const get = (type) => Number(parts.find((p) => p.type === type).value);
        const asUtc = Date.UTC(get("year"), get("month") - 1, get("day"),
            get("hour"), get("minute"), get("second"));
        return asUtc - t;
    };

    let reset = guess - offsetAt(guess);
    reset = guess - offsetAt(reset); // second pass in case DST shifts at midnight
    return new Date(reset);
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

module.exports = {
    pool,
    TIMEZONE,
    RATE_LIMIT_SECONDS,
    getMessages,
    addMessage,
    getOldestId,
    getNextReset,
    clearMessages
};
