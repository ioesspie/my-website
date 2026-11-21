const express = require('express');
const { db } = require('../db');
const v = require('../validate');
const { deleteMediaIfUnreferenced } = require('../mediaCleanup');

const publicRouter = express.Router();
const adminRouter = express.Router();

// Fields accepted when creating/updating a review
const FILM_SCHEMA = {
  title: x => v.optText(x, v.LIMITS.short, 'title'),
  year: v.optYear,
  director: x => v.optText(x, v.LIMITS.short, 'director'),
  genre: x => v.optList(x, 'genre'),
  cast_members: x => v.optList(x, 'cast_members'),
  rating: v.optRating,
  teaser: x => v.optText(x, v.LIMITS.teaser, 'teaser'),
  review: x => v.optText(x, v.LIMITS.review, 'review'),
  poster_path: x => v.optMediaPath(x, 'images', 'poster_path'),
  poster_position: x => v.optImagePosition(x, 'poster_position'),
  letterboxd_url: v.optLetterboxd,
  status: v.optStatus,
  metadata: v.optMetadata
};
const FILM_COLUMNS = Object.keys(FILM_SCHEMA);

const getImagesStmt = db.prepare('SELECT * FROM film_images WHERE film_id = ? ORDER BY sort_order, id');

function presentImage(im) {
  if (!im) return null;
  return {
    ...im,
    image_position: v.parseImagePosition(im.image_position)
  };
}

// Shape a DB row for API output
function present(film) {
  let metadata = null;
  try { metadata = film.metadata ? JSON.parse(film.metadata) : null; } catch { metadata = null; }
  return {
    ...film,
    poster_position: v.parseImagePosition(film.poster_position),
    metadata,
    genres: film.genre ? film.genre.split(',').map(s => s.trim()).filter(Boolean) : [],
    cast: film.cast_members ? film.cast_members.split(',').map(s => s.trim()).filter(Boolean) : [],
    stars: film.rating / 2,
    images: getImagesStmt.all(film.id).map(presentImage)
  };
}

function badId(res) {
  return res.status(400).json({ error: 'Invalid id' });
}

// ===========================
// PUBLIC ROUTES (no auth) — only published reviews are ever returned
// ===========================

// GET /api/films?genre=Sci-Fi
publicRouter.get('/', (req, res) => {
  try {
    let films = db.prepare(
      "SELECT * FROM films WHERE status = 'published' ORDER BY created_at DESC, id DESC"
    ).all().map(present);

    const { genre } = req.query;
    if (typeof genre === 'string' && genre && genre !== 'all') {
      films = films.filter(f => f.genres.includes(genre));
    }
    res.json(films);
  } catch (err) {
    console.error('Error fetching films:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// GET /api/films/genres — distinct genres across published reviews
publicRouter.get('/genres', (req, res) => {
  try {
    const rows = db.prepare(
      "SELECT genre FROM films WHERE status = 'published' AND genre IS NOT NULL"
    ).all();
    const set = new Set();
    rows.forEach(r => r.genre.split(',').map(s => s.trim()).filter(Boolean).forEach(g => set.add(g)));
    res.json([...set].sort());
  } catch (err) {
    console.error('Error fetching genres:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// GET /api/films/:id — single published review
publicRouter.get('/:id', (req, res) => {
  try {
    const id = v.parseId(req.params.id);
    if (!id) return badId(res);
    const film = db.prepare("SELECT * FROM films WHERE id = ? AND status = 'published'").get(id);
    if (!film) return res.status(404).json({ error: 'Film not found' });
    res.json(present(film));
  } catch (err) {
    console.error('Error fetching film:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});


// ===========================
// ADMIN ROUTES (requireAdmin is applied in index.js)
// ===========================

// GET /api/admin/films — all reviews including drafts
adminRouter.get('/', (req, res) => {
  try {
    const films = db.prepare('SELECT * FROM films ORDER BY updated_at DESC, id DESC').all();
    res.json(films.map(present));
  } catch (err) {
    console.error('Error fetching admin films:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// GET /api/admin/films/:id — any review including drafts
adminRouter.get('/:id', (req, res) => {
  const id = v.parseId(req.params.id);
  if (!id) return badId(res);
  const film = db.prepare('SELECT * FROM films WHERE id = ?').get(id);
  if (!film) return res.status(404).json({ error: 'Film not found' });
  res.json(present(film));
});

// POST /api/admin/films — create
adminRouter.post('/', (req, res) => {
  try {
    const { data, error } = v.applySchema(req.body, FILM_SCHEMA);
    if (error) return res.status(400).json({ error });
    if (!data.title) return res.status(400).json({ error: 'Title is required' });

    const cols = FILM_COLUMNS.filter(c => data[c] !== undefined);
    const result = db.prepare(
      `INSERT INTO films (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`
    ).run(...cols.map(c => data[c]));

    const film = db.prepare('SELECT * FROM films WHERE id = ?').get(result.lastInsertRowid);
    res.status(201).json(present(film));
  } catch (err) {
    console.error('Error creating film:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// PUT /api/admin/films/:id — partial update (only provided fields change)
adminRouter.put('/:id', (req, res) => {
  try {
    const id = v.parseId(req.params.id);
    if (!id) return badId(res);
    const existing = db.prepare('SELECT id, poster_path FROM films WHERE id = ?').get(id);
    if (!existing) return res.status(404).json({ error: 'Film not found' });

    const { data, error } = v.applySchema(req.body, FILM_SCHEMA);
    if (error) return res.status(400).json({ error });
    if ('title' in data && !data.title) return res.status(400).json({ error: 'Title cannot be empty' });

    const cols = Object.keys(data);
    if (cols.length) {
      db.prepare(
        `UPDATE films SET ${cols.map(c => `${c} = ?`).join(', ')}, updated_at = datetime('now') WHERE id = ?`
      ).run(...cols.map(c => data[c]), id);

      if ('poster_path' in data && existing.poster_path && existing.poster_path !== data.poster_path) {
        deleteMediaIfUnreferenced(db, existing.poster_path);
      }
    }
    res.json(present(db.prepare('SELECT * FROM films WHERE id = ?').get(id)));
  } catch (err) {
    console.error('Error updating film:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// POST /api/admin/films/:id/publish  and  /unpublish
function setStatus(status) {
  return (req, res) => {
    const id = v.parseId(req.params.id);
    if (!id) return badId(res);
    const r = db.prepare("UPDATE films SET status = ?, updated_at = datetime('now') WHERE id = ?").run(status, id);
    if (!r.changes) return res.status(404).json({ error: 'Film not found' });
    res.json(present(db.prepare('SELECT * FROM films WHERE id = ?').get(id)));
  };
}
adminRouter.post('/:id/publish', setStatus('published'));
adminRouter.post('/:id/unpublish', setStatus('draft'));

// DELETE /api/admin/films/:id — delete review (stills cascade via FK)
adminRouter.delete('/:id', (req, res) => {
  try {
    const id = v.parseId(req.params.id);
    if (!id) return badId(res);
    const existing = db.prepare('SELECT id, poster_path FROM films WHERE id = ?').get(id);
    if (!existing) return res.status(404).json({ error: 'Film not found' });

    const stillRows = db.prepare('SELECT image_path FROM film_images WHERE film_id = ?').all(id);
    const r = db.prepare('DELETE FROM films WHERE id = ?').run(id);
    if (!r.changes) return res.status(404).json({ error: 'Film not found' });

    const candidatePaths = new Set();
    if (existing.poster_path) candidatePaths.add(existing.poster_path);
    for (const row of stillRows) {
      if (row.image_path) candidatePaths.add(row.image_path);
    }
    for (const mediaPath of candidatePaths) {
      deleteMediaIfUnreferenced(db, mediaPath);
    }

    res.json({ message: 'Film deleted', id });
  } catch (err) {
    console.error('Error deleting film:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// POST /api/admin/films/:id/images — attach a still image
adminRouter.post('/:id/images', (req, res) => {
  try {
    const id = v.parseId(req.params.id);
    if (!id) return badId(res);
    if (!db.prepare('SELECT id FROM films WHERE id = ?').get(id)) {
      return res.status(404).json({ error: 'Film not found' });
    }

    const img = v.optMediaPath(req.body.image_path, 'images', 'image_path');
    if (img.error) return res.status(400).json({ error: img.error });
    if (!img.value) return res.status(400).json({ error: 'image_path is required' });
    const cap = v.optText(req.body.caption, v.LIMITS.short, 'caption');
    if (cap.error) return res.status(400).json({ error: cap.error });
    const pos = v.optImagePosition(req.body.image_position, 'image_position');
    if (pos.error) return res.status(400).json({ error: pos.error });
    const order = Number.isInteger(Number(req.body.sort_order)) ? Number(req.body.sort_order) : 0;

    const result = db.prepare(
      'INSERT INTO film_images (film_id, image_path, image_position, caption, sort_order) VALUES (?, ?, ?, ?, ?)'
    ).run(id, img.value, pos.value ?? null, cap.value || null, order);
    db.prepare("UPDATE films SET updated_at = datetime('now') WHERE id = ?").run(id);

    res.status(201).json(presentImage(db.prepare('SELECT * FROM film_images WHERE id = ?').get(result.lastInsertRowid)));
  } catch (err) {
    console.error('Error adding film image:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// PUT /api/admin/films/images/:imageId — update still image positioning or caption
adminRouter.put('/images/:imageId', (req, res) => {
  try {
    const id = v.parseId(req.params.imageId);
    if (!id) return badId(res);
    const existing = db.prepare('SELECT * FROM film_images WHERE id = ?').get(id);
    if (!existing) return res.status(404).json({ error: 'Image not found' });

    const updates = {};
    if (req.body && req.body.caption !== undefined) {
      const cap = v.optText(req.body.caption, v.LIMITS.short, 'caption');
      if (cap.error) return res.status(400).json({ error: cap.error });
      updates.caption = cap.value;
    }
    if (req.body && req.body.image_position !== undefined) {
      const pos = v.optImagePosition(req.body.image_position, 'image_position');
      if (pos.error) return res.status(400).json({ error: pos.error });
      updates.image_position = pos.value;
    }
    if (req.body && req.body.sort_order !== undefined) {
      const ord = v.optSortOrder(req.body.sort_order);
      if (ord.error) return res.status(400).json({ error: ord.error });
      updates.sort_order = ord.value;
    }

    const cols = Object.keys(updates);
    if (cols.length) {
      db.prepare(`UPDATE film_images SET ${cols.map(c => `${c} = ?`).join(', ')} WHERE id = ?`)
        .run(...cols.map(c => updates[c]), id);
      db.prepare("UPDATE films SET updated_at = datetime('now') WHERE id = ?").run(existing.film_id);
    }

    res.json(presentImage(db.prepare('SELECT * FROM film_images WHERE id = ?').get(id)));
  } catch (err) {
    console.error('Error updating film image:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// DELETE /api/admin/films/images/:imageId — remove a still image
adminRouter.delete('/images/:imageId', (req, res) => {
  try {
    const id = v.parseId(req.params.imageId);
    if (!id) return badId(res);
    const existing = db.prepare('SELECT id, image_path FROM film_images WHERE id = ?').get(id);
    if (!existing) return res.status(404).json({ error: 'Image not found' });

    const r = db.prepare('DELETE FROM film_images WHERE id = ?').run(id);
    if (!r.changes) return res.status(404).json({ error: 'Image not found' });

    if (existing.image_path) {
      deleteMediaIfUnreferenced(db, existing.image_path);
    }

    res.json({ message: 'Image removed', id });
  } catch (err) {
    console.error('Error removing film image:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

module.exports = { publicRouter, adminRouter };
