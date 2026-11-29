require("dotenv").config();

const crypto = require("crypto");

/*
 * Moderator auth for a serverless app.
 *
 * Credentials come from MOD_USERNAME / MOD_PASSWORD env vars. On login we hand
 * the browser a signed, httpOnly cookie: "<expiresAt>.<hmac>". Nothing is
 * stored server-side, so it works across Vercel function instances. The HMAC
 * key is derived from the password, so changing MOD_PASSWORD logs everyone out.
 */

const COOKIE_NAME = "chat_mod";
const SESSION_MS = 2 * 60 * 60 * 1000; // 2 hours

function isConfigured() {
    return Boolean(process.env.MOD_USERNAME && process.env.MOD_PASSWORD);
}

function signingKey() {
    return crypto.createHash("sha256")
        .update("chat-mod-session:" + process.env.MOD_PASSWORD)
        .digest();
}

function sign(value) {
    return crypto.createHmac("sha256", signingKey()).update(value).digest("hex");
}

// Constant-time string comparison (hash first so lengths always match).
function safeEqual(a, b) {
    const ha = crypto.createHash("sha256").update(String(a)).digest();
    const hb = crypto.createHash("sha256").update(String(b)).digest();
    return crypto.timingSafeEqual(ha, hb);
}

function checkCredentials(username, password) {
    if (!isConfigured()) return false;
    // Evaluate both so timing doesn't reveal which one was wrong.
    const userOk = safeEqual(username, process.env.MOD_USERNAME);
    const passOk = safeEqual(password, process.env.MOD_PASSWORD);
    return userOk && passOk;
}

function createToken() {
    const expiresAt = String(Date.now() + SESSION_MS);
    return `${expiresAt}.${sign(expiresAt)}`;
}

function verifyToken(token) {
    if (!isConfigured() || typeof token !== "string") return false;

    const [expiresAt, signature] = token.split(".");
    if (!expiresAt || !signature) return false;
    if (!safeEqual(signature, sign(expiresAt))) return false;

    return Number(expiresAt) > Date.now();
}

function readCookie(req, name) {
    const header = req.headers.cookie || "";
    for (const part of header.split(";")) {
        const [key, ...rest] = part.trim().split("=");
        if (key === name) return decodeURIComponent(rest.join("="));
    }
    return null;
}

function isModerator(req) {
    return verifyToken(readCookie(req, COOKIE_NAME));
}

function setSessionCookie(res) {
    res.cookie(COOKIE_NAME, createToken(), {
        httpOnly: true,     // page scripts can't read it
        secure: true,       // HTTPS only (browsers allow this on localhost too)
        sameSite: "strict", // not sent on cross-site requests (CSRF protection)
        path: "/chat",
        maxAge: SESSION_MS
    });
}

function clearSessionCookie(res) {
    res.clearCookie(COOKIE_NAME, {
        httpOnly: true,
        secure: true,
        sameSite: "strict",
        path: "/chat"
    });
}

function requireModerator(req, res, next) {
    if (!isModerator(req)) {
        return res.status(401).json({ error: "Moderator login required." });
    }
    next();
}

module.exports = {
    isConfigured,
    checkCredentials,
    isModerator,
    setSessionCookie,
    clearSessionCookie,
    requireModerator
};
