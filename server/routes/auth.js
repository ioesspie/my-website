const express = require('express');
const { db } = require('../db');
const { verifyPassword } = require('../password');
const requireAdmin = require('../middleware/requireAdmin');

const router = express.Router();

// --- Simple in-memory login throttle: max 5 failed attempts per IP per 15 min ---
const WINDOW_MS = 15 * 60 * 1000;
const MAX_FAILS = 5;
const failures = new Map(); // ip -> { count, first }

function isLocked(ip) {
  const f = failures.get(ip);
  if (!f) return false;
  if (Date.now() - f.first > WINDOW_MS) { failures.delete(ip); return false; }
  return f.count >= MAX_FAILS;
}
function recordFailure(ip) {
  const f = failures.get(ip);
  if (!f || Date.now() - f.first > WINDOW_MS) failures.set(ip, { count: 1, first: Date.now() });
  else f.count++;
}

// Used to keep response timing similar when the username doesn't exist
const DUMMY_HASH = 'scrypt$00000000000000000000000000000000$' + '0'.repeat(128);

// POST /api/auth/login  { username, password }
router.post('/login', async (req, res) => {
  try {
    const ip = req.ip;
    if (isLocked(ip)) {
      return res.status(429).json({ error: 'Too many failed attempts. Try again in 15 minutes.' });
    }

    const { username, password } = req.body || {};
    if (typeof username !== 'string' || typeof password !== 'string' || !username || !password) {
      return res.status(400).json({ error: 'Username and password are required' });
    }

    const admin = db.prepare('SELECT * FROM admins WHERE username = ?').get(username);
    const valid = await verifyPassword(password, admin ? admin.password_hash : DUMMY_HASH);
    if (!admin || !valid) {
      recordFailure(ip);
      return res.status(401).json({ error: 'Invalid credentials' });
    }

    failures.delete(ip);
    // New session id on login prevents session fixation
    req.session.regenerate((err) => {
      if (err) return res.status(500).json({ error: 'Internal server error' });
      req.session.adminId = admin.id;
      req.session.adminUsername = admin.username;
      req.session.save((err2) => {
        if (err2) return res.status(500).json({ error: 'Internal server error' });
        res.json({ message: 'Logged in', username: admin.username });
      });
    });
  } catch (err) {
    console.error('Login error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// POST /api/auth/logout
router.post('/logout', (req, res) => {
  req.session.destroy((err) => {
    if (err) return res.status(500).json({ error: 'Logout failed' });
    res.clearCookie('hifi.sid');
    res.json({ message: 'Logged out' });
  });
});

// GET /api/auth/check — is the current session authenticated?
router.get('/check', requireAdmin, (req, res) => {
  res.json({ authenticated: true, username: req.session.adminUsername });
});

module.exports = router;
