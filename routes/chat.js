const express = require("express");
const router = express.Router();

const {
    TIMEZONE,
    getMessages,
    addMessage,
    getOldestId,
    getNextReset,
    clearMessages
} = require("../lib/database");
const mod = require("../lib/modAuth");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * GET /chat
 * renders the chat page
 */
router.get("/", (req, res) => {
    res.render("chat");
});

/**
 * GET /chat/messages?after=<id>
 * returns { messages, oldestId, resetAt, timeZone }
 *   messages: today's messages newer than <id> (or the latest 50 if omitted)
 *   oldestId: lowest id still stored, so clients can detect a cleared chat
 *   resetAt:  ISO time of the next daily wipe (midnight in timeZone)
 */
router.get("/messages", async (req, res) => {
    const after = Number.parseInt(req.query.after, 10);

    try {
        const [messages, oldestId] = await Promise.all([
            getMessages(Number.isInteger(after) && after > 0 ? after : 0),
            getOldestId()
        ]);
        res.set("Cache-Control", "no-store");
        res.json({
            messages,
            oldestId,
            resetAt: getNextReset().toISOString(),
            serverTime: new Date().toISOString(),
            timeZone: TIMEZONE
        });
    } catch (err) {
        console.error("Failed to load messages:", err);
        res.status(500).json({ error: "Could not load messages." });
    }
});

/**
 * POST /chat/messages  { username, message }
 * saves a message and returns it
 */
router.post("/messages", async (req, res) => {
    const username = typeof req.body?.username === "string" ? req.body.username.trim() : "";
    const message = typeof req.body?.message === "string" ? req.body.message.trim() : "";

    if (!username || username.length > 24) {
        return res.status(400).json({ error: "Username must be 1-24 characters." });
    }
    if (!message || message.length > 2000) {
        return res.status(400).json({ error: "Message must be 1-2000 characters." });
    }

    try {
        const saved = await addMessage(username, message);
        res.status(201).json(saved);
    } catch (err) {
        console.error("Failed to save message:", err);
        res.status(500).json({ error: "Could not send message." });
    }
});

/**
 * DELETE /chat/messages  (moderator only)
 * wipes the whole chat from the database
 */
router.delete("/messages", mod.requireModerator, async (req, res) => {
    try {
        const deleted = await clearMessages();
        res.json({ deleted });
    } catch (err) {
        console.error("Failed to clear messages:", err);
        res.status(500).json({ error: "Could not clear chat." });
    }
});

/* --------------------
   MODERATOR SESSION
---------------------*/

// GET /chat/mod  ->  { moderator: true|false }
router.get("/mod", (req, res) => {
    res.set("Cache-Control", "no-store");
    res.json({ moderator: mod.isModerator(req) });
});

// POST /chat/mod/login  { username, password }
router.post("/mod/login", async (req, res) => {
    const username = typeof req.body?.username === "string" ? req.body.username : "";
    const password = typeof req.body?.password === "string" ? req.body.password : "";

    if (!mod.isConfigured()) {
        return res.status(503).json({ error: "Moderator login is not set up." });
    }

    if (!mod.checkCredentials(username, password)) {
        await sleep(1000); // slow down password guessing
        return res.status(401).json({ error: "Invalid credentials." });
    }

    mod.setSessionCookie(res);
    res.json({ moderator: true });
});

// POST /chat/mod/logout
router.post("/mod/logout", (req, res) => {
    mod.clearSessionCookie(res);
    res.json({ moderator: false });
});

module.exports = router;
