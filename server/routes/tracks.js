const express = require('express');
const { db } = require('../db');

const publicRouter = express.Router();
const adminRouter = express.Router();

// ===========================
// PUBLIC ROUTES (no auth)
// ===========================

// GET /api/tracks — list all tracks (public metadata only)
publicRouter.get('/', (req, res) => {
  try {
    const tracks = db.prepare('SELECT * FROM tracks ORDER BY created_at DESC').all();
    res.json(tracks);
  } catch (err) {
    console.error('Error fetching tracks:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// GET /api/tracks/current — get the currently selected track
publicRouter.get('/current', (req, res) => {
  try {
    const track = db.prepare('SELECT * FROM tracks WHERE is_current = 1').get();
    if (!track) {
      return res.status(404).json({ error: 'No current track set' });
    }
    res.json(track);
  } catch (err) {
    console.error('Error fetching current track:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});


// ===========================
// ADMIN ROUTES (auth required — applied via middleware in index.js)
// ===========================

// POST /api/admin/tracks — add a new track
adminRouter.post('/', (req, res) => {
  try {
    const { title, artist, album, album_art_path, audio_path, audio_format } = req.body;

    if (!title || !title.trim()) {
      return res.status(400).json({ error: 'Title is required' });
    }

    const result = db.prepare(`
      INSERT INTO tracks (title, artist, album, album_art_path, audio_path, audio_format, is_current)
      VALUES (?, ?, ?, ?, ?, ?, 0)
    `).run(
      title.trim(),
      artist || null,
      album || null,
      album_art_path || null,
      audio_path || null,
      audio_format || null
    );

    const track = db.prepare('SELECT * FROM tracks WHERE id = ?').get(result.lastInsertRowid);
    res.status(201).json(track);
  } catch (err) {
    console.error('Error creating track:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// PUT /api/admin/tracks/:id — update a track
adminRouter.put('/:id', (req, res) => {
  try {
    const existing = db.prepare('SELECT * FROM tracks WHERE id = ?').get(req.params.id);
    if (!existing) {
      return res.status(404).json({ error: 'Track not found' });
    }

    const { title, artist, album, album_art_path, audio_path, audio_format } = req.body;

    if (title !== undefined && !title.trim()) {
      return res.status(400).json({ error: 'Title cannot be empty' });
    }

    db.prepare(`
      UPDATE tracks SET
        title = ?, artist = ?, album = ?, album_art_path = ?,
        audio_path = ?, audio_format = ?
      WHERE id = ?
    `).run(
      title !== undefined ? title.trim() : existing.title,
      artist !== undefined ? artist : existing.artist,
      album !== undefined ? album : existing.album,
      album_art_path !== undefined ? album_art_path : existing.album_art_path,
      audio_path !== undefined ? audio_path : existing.audio_path,
      audio_format !== undefined ? audio_format : existing.audio_format,
      req.params.id
    );

    const updated = db.prepare('SELECT * FROM tracks WHERE id = ?').get(req.params.id);
    res.json(updated);
  } catch (err) {
    console.error('Error updating track:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// PUT /api/admin/tracks/:id/set-current — set a track as the current playing track
adminRouter.put('/:id/set-current', (req, res) => {
  try {
    const track = db.prepare('SELECT * FROM tracks WHERE id = ?').get(req.params.id);
    if (!track) {
      return res.status(404).json({ error: 'Track not found' });
    }

    // Clear all current flags, then set the selected one
    const setCurrent = db.transaction(() => {
      db.prepare('UPDATE tracks SET is_current = 0 WHERE is_current = 1').run();
      db.prepare('UPDATE tracks SET is_current = 1 WHERE id = ?').run(req.params.id);
    });
    setCurrent();

    const updated = db.prepare('SELECT * FROM tracks WHERE id = ?').get(req.params.id);
    res.json(updated);
  } catch (err) {
    console.error('Error setting current track:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// DELETE /api/admin/tracks/:id — delete a track
adminRouter.delete('/:id', (req, res) => {
  try {
    const existing = db.prepare('SELECT * FROM tracks WHERE id = ?').get(req.params.id);
    if (!existing) {
      return res.status(404).json({ error: 'Track not found' });
    }

    db.prepare('DELETE FROM tracks WHERE id = ?').run(req.params.id);
    res.json({ message: 'Track deleted', id: parseInt(req.params.id) });
  } catch (err) {
    console.error('Error deleting track:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

module.exports = { publicRouter, adminRouter };

