const express = require("express");
const router = express.Router();

const { getMessages, addMessage } = require("../lib/database");

/**
 * GET /chat
 * renders the chat page
 */
router.get("/", (req, res) => {
    res.render("chat");
});

/**
 * GET /chat/messages?after=<id>
 * returns messages newer than <id> (or the latest 50 if omitted)
 */
router.get("/messages", async (req, res) => {
    const after = Number.parseInt(req.query.after, 10);

    try {
        const messages = await getMessages(Number.isInteger(after) && after > 0 ? after : 0);
        res.set("Cache-Control", "no-store");
        res.json(messages);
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

module.exports = router;
