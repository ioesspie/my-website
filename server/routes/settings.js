const express = require('express');
const { db } = require('../db');

const publicRouter = express.Router();
const adminRouter = express.Router();

// Whitelisted settings and how to validate/serialize them.
// Vinyl crackle is controlled here, independently of the music tracks.
const SETTINGS = {
  crackle_enabled: {
    parse: s => s === 'true',
    validate: x => typeof x === 'boolean',
    error: 'crackle_enabled must be true or false'
  },
  crackle_volume: {
    parse: s => Number(s),
    validate: x => typeof x === 'number' && x >= 0 && x <= 1,
    error: 'crackle_volume must be a number between 0 and 1'
  }
};

function readAll() {
  const out = {};
  for (const row of db.prepare('SELECT key, value FROM settings').all()) {
    if (SETTINGS[row.key]) out[row.key] = SETTINGS[row.key].parse(row.value);
  }
  return out;
}

// GET /api/settings — public, read-only
publicRouter.get('/', (req, res) => {
  try {
    res.json(readAll());
  } catch (err) {
    console.error('Error reading settings:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// PUT /api/admin/settings — update one or more whitelisted settings
adminRouter.put('/', (req, res) => {
  try {
    const body = req.body || {};
    const keys = Object.keys(body);
    if (!keys.length) return res.status(400).json({ error: 'No settings provided' });

    for (const k of keys) {
      if (!SETTINGS[k]) return res.status(400).json({ error: `Unknown setting: ${k}` });
      if (!SETTINGS[k].validate(body[k])) return res.status(400).json({ error: SETTINGS[k].error });
    }

    const upsert = db.prepare(`
      INSERT INTO settings (key, value, updated_at) VALUES (?, ?, datetime('now'))
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `);
    db.transaction(() => keys.forEach(k => upsert.run(k, String(body[k]))))();

    res.json(readAll());
  } catch (err) {
    console.error('Error updating settings:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

module.exports = { publicRouter, adminRouter };

