const express = require('express');
const { db } = require('../db');
const v = require('../validate');
const { deleteMediaIfUnreferenced } = require('../mediaCleanup');

const publicRouter = express.Router();
const adminRouter = express.Router();

const TRACK_SCHEMA = {
  title: x => v.optText(x, v.LIMITS.short, 'title'),
  artist: x => v.optText(x, v.LIMITS.short, 'artist'),
  album: x => v.optText(x, v.LIMITS.short, 'album'),
  album_art_path: x => v.optMediaPath(x, 'images', 'album_art_path'),
  album_art_position: x => v.optImagePosition(x, 'album_art_position'),
  audio_path: v.optAudioPath
};

// Format is derived from the file extension rather than trusted from the client
function deriveFormat(audioPath) {
  if (!audioPath) return null;
  const ext = audioPath.split('?')[0].split('.').pop().toLowerCase();
  return v.AUDIO_EXT.includes(ext) ? ext : null;
}

function present(t) {
  return {
    ...t,
    is_current: !!t.is_current,
    album_art_position: v.parseImagePosition(t.album_art_position)
  };
}

// ===========================
// PUBLIC ROUTES (read-only)
// ===========================

// GET /api/tracks — public track metadata
publicRouter.get('/', (req, res) => {
  try {
    res.json(db.prepare('SELECT * FROM tracks ORDER BY created_at DESC, id DESC').all().map(present));
  } catch (err) {
    console.error('Error fetching tracks:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// GET /api/tracks/current — the persistently selected track
publicRouter.get('/current', (req, res) => {
  try {
    const track = db.prepare('SELECT * FROM tracks WHERE is_current = 1').get();
    if (!track) return res.status(404).json({ error: 'No current track set' });
    res.json(present(track));
  } catch (err) {
    console.error('Error fetching current track:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});


// ===========================
// ADMIN ROUTES (requireAdmin is applied in index.js)
// ===========================

// POST /api/admin/tracks — add a track
adminRouter.post('/', (req, res) => {
  try {
    const { data, error } = v.applySchema(req.body, TRACK_SCHEMA);
    if (error) return res.status(400).json({ error });
    if (!data.title) return res.status(400).json({ error: 'Title is required' });
    if (!data.audio_path) return res.status(400).json({ error: 'audio_path is required' });

    const result = db.prepare(`
      INSERT INTO tracks (title, artist, album, album_art_path, album_art_position, audio_path, audio_format, is_current)
      VALUES (?, ?, ?, ?, ?, ?, ?, 0)
    `).run(
      data.title, data.artist ?? null, data.album ?? null,
      data.album_art_path ?? null, data.album_art_position ?? null,
      data.audio_path, deriveFormat(data.audio_path)
    );

    res.status(201).json(present(db.prepare('SELECT * FROM tracks WHERE id = ?').get(result.lastInsertRowid)));
  } catch (err) {
    console.error('Error creating track:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// PUT /api/admin/tracks/:id — partial update
adminRouter.put('/:id', (req, res) => {
  try {
    const id = v.parseId(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid id' });
    const existing = db.prepare('SELECT id, album_art_path, audio_path FROM tracks WHERE id = ?').get(id);
    if (!existing) {
      return res.status(404).json({ error: 'Track not found' });
    }

    const { data, error } = v.applySchema(req.body, TRACK_SCHEMA);
    if (error) return res.status(400).json({ error });
    if ('title' in data && !data.title) return res.status(400).json({ error: 'Title cannot be empty' });
    if ('audio_path' in data && !data.audio_path) return res.status(400).json({ error: 'audio_path cannot be empty' });
    if ('audio_path' in data) data.audio_format = deriveFormat(data.audio_path);

    const cols = Object.keys(data);
    if (cols.length) {
      db.prepare(`UPDATE tracks SET ${cols.map(c => `${c} = ?`).join(', ')} WHERE id = ?`)
        .run(...cols.map(c => data[c]), id);

      if ('album_art_path' in data && existing.album_art_path && existing.album_art_path !== data.album_art_path) {
        deleteMediaIfUnreferenced(db, existing.album_art_path);
      }
      if ('audio_path' in data && existing.audio_path && existing.audio_path !== data.audio_path) {
        deleteMediaIfUnreferenced(db, existing.audio_path);
      }
    }
    res.json(present(db.prepare('SELECT * FROM tracks WHERE id = ?').get(id)));
  } catch (err) {
    console.error('Error updating track:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// PUT /api/admin/tracks/:id/set-current — select the track the site plays
adminRouter.put('/:id/set-current', (req, res) => {
  try {
    const id = v.parseId(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid id' });
    if (!db.prepare('SELECT id FROM tracks WHERE id = ?').get(id)) {
      return res.status(404).json({ error: 'Track not found' });
    }

    db.transaction(() => {
      db.prepare('UPDATE tracks SET is_current = 0 WHERE is_current = 1').run();
      db.prepare('UPDATE tracks SET is_current = 1 WHERE id = ?').run(id);
    })();

    res.json(present(db.prepare('SELECT * FROM tracks WHERE id = ?').get(id)));
  } catch (err) {
    console.error('Error setting current track:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// DELETE /api/admin/tracks/:id
adminRouter.delete('/:id', (req, res) => {
  try {
    const id = v.parseId(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid id' });
    const existing = db.prepare('SELECT id, album_art_path, audio_path FROM tracks WHERE id = ?').get(id);
    if (!existing) return res.status(404).json({ error: 'Track not found' });

    const r = db.prepare('DELETE FROM tracks WHERE id = ?').run(id);
    if (!r.changes) return res.status(404).json({ error: 'Track not found' });

    if (existing.album_art_path) deleteMediaIfUnreferenced(db, existing.album_art_path);
    if (existing.audio_path) deleteMediaIfUnreferenced(db, existing.audio_path);

    res.json({ message: 'Track deleted', id });
  } catch (err) {
    console.error('Error deleting track:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

module.exports = { publicRouter, adminRouter };
