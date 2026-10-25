const express = require('express');
const { db } = require('../db');

const publicRouter = express.Router();
const adminRouter = express.Router();

// ===========================
// PUBLIC ROUTES (no auth)
// ===========================

// GET /api/films — list published films
publicRouter.get('/', (req, res) => {
  try {
    const { genre } = req.query;
    let films;

    if (genre && genre !== 'all') {
      films = db.prepare(
        'SELECT * FROM films WHERE status = ? AND genre = ? ORDER BY created_at DESC'
      ).all('published', genre);
    } else {
      films = db.prepare(
        'SELECT * FROM films WHERE status = ? ORDER BY created_at DESC'
      ).all('published');
    }

    // Attach still images to each film
    const getImages = db.prepare(
      'SELECT * FROM film_images WHERE film_id = ? ORDER BY sort_order'
    );
    films = films.map(f => ({
      ...f,
      images: getImages.all(f.id)
    }));

    res.json(films);
  } catch (err) {
    console.error('Error fetching films:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// GET /api/films/genres — list distinct genres from published films
publicRouter.get('/genres', (req, res) => {
  try {
    const genres = db.prepare(
      "SELECT DISTINCT genre FROM films WHERE status = 'published' AND genre IS NOT NULL ORDER BY genre"
    ).all().map(r => r.genre);

    res.json(genres);
  } catch (err) {
    console.error('Error fetching genres:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// GET /api/films/:id — single published film
publicRouter.get('/:id', (req, res) => {
  try {
    const film = db.prepare(
      'SELECT * FROM films WHERE id = ? AND status = ?'
    ).get(req.params.id, 'published');

    if (!film) {
      return res.status(404).json({ error: 'Film not found' });
    }

    film.images = db.prepare(
      'SELECT * FROM film_images WHERE film_id = ? ORDER BY sort_order'
    ).all(film.id);

    res.json(film);
  } catch (err) {
    console.error('Error fetching film:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});


// ===========================
// ADMIN ROUTES (auth required — applied via middleware in index.js)
// ===========================

// GET /api/admin/films — list all films including drafts
adminRouter.get('/', (req, res) => {
  try {
    const films = db.prepare('SELECT * FROM films ORDER BY updated_at DESC').all();

    const getImages = db.prepare(
      'SELECT * FROM film_images WHERE film_id = ? ORDER BY sort_order'
    );

    res.json(films.map(f => ({ ...f, images: getImages.all(f.id) })));
  } catch (err) {
    console.error('Error fetching admin films:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// POST /api/admin/films — create a new film review
adminRouter.post('/', (req, res) => {
  try {
    const {
      title, year, director, genre, cast_members,
      rating, teaser, review, poster_path, letterboxd_url, status
    } = req.body;

    if (!title || !title.trim()) {
      return res.status(400).json({ error: 'Title is required' });
    }

    const ratingVal = Math.max(0, Math.min(10, parseInt(rating) || 0));
    const statusVal = status === 'published' ? 'published' : 'draft';

    const result = db.prepare(`
      INSERT INTO films (title, year, director, genre, cast_members, rating, teaser, review, poster_path, letterboxd_url, status)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      title.trim(),
      year || null,
      director || null,
      genre || null,
      cast_members || null,
      ratingVal,
      teaser || null,
      review || null,
      poster_path || null,
      letterboxd_url || null,
      statusVal
    );

    const film = db.prepare('SELECT * FROM films WHERE id = ?').get(result.lastInsertRowid);
    res.status(201).json(film);
  } catch (err) {
    console.error('Error creating film:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// PUT /api/admin/films/:id — update a film review
adminRouter.put('/:id', (req, res) => {
  try {
    const existing = db.prepare('SELECT * FROM films WHERE id = ?').get(req.params.id);
    if (!existing) {
      return res.status(404).json({ error: 'Film not found' });
    }

    const {
      title, year, director, genre, cast_members,
      rating, teaser, review, poster_path, letterboxd_url, status
    } = req.body;

    if (title !== undefined && !title.trim()) {
      return res.status(400).json({ error: 'Title cannot be empty' });
    }

    const ratingVal = rating !== undefined
      ? Math.max(0, Math.min(10, parseInt(rating) || 0))
      : existing.rating;
    const statusVal = status !== undefined
      ? (status === 'published' ? 'published' : 'draft')
      : existing.status;

    db.prepare(`
      UPDATE films SET
        title = ?, year = ?, director = ?, genre = ?, cast_members = ?,
        rating = ?, teaser = ?, review = ?, poster_path = ?,
        letterboxd_url = ?, status = ?, updated_at = datetime('now')
      WHERE id = ?
    `).run(
      title !== undefined ? title.trim() : existing.title,
      year !== undefined ? year : existing.year,
      director !== undefined ? director : existing.director,
      genre !== undefined ? genre : existing.genre,
      cast_members !== undefined ? cast_members : existing.cast_members,
      ratingVal,
      teaser !== undefined ? teaser : existing.teaser,
      review !== undefined ? review : existing.review,
      poster_path !== undefined ? poster_path : existing.poster_path,
      letterboxd_url !== undefined ? letterboxd_url : existing.letterboxd_url,
      statusVal,
      req.params.id
    );

    const updated = db.prepare('SELECT * FROM films WHERE id = ?').get(req.params.id);
    res.json(updated);
  } catch (err) {
    console.error('Error updating film:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// DELETE /api/admin/films/:id — delete a film and its associated images
adminRouter.delete('/:id', (req, res) => {
  try {
    const existing = db.prepare('SELECT * FROM films WHERE id = ?').get(req.params.id);
    if (!existing) {
      return res.status(404).json({ error: 'Film not found' });
    }

    // Cascade deletes film_images via FK ON DELETE CASCADE,
    // but we run an explicit delete for clarity and to support cleanup later.
    db.prepare('DELETE FROM film_images WHERE film_id = ?').run(req.params.id);
    db.prepare('DELETE FROM films WHERE id = ?').run(req.params.id);

    res.json({ message: 'Film deleted', id: parseInt(req.params.id) });
  } catch (err) {
    console.error('Error deleting film:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// POST /api/admin/films/:id/images — add a still image to a film
adminRouter.post('/:id/images', (req, res) => {
  try {
    const film = db.prepare('SELECT * FROM films WHERE id = ?').get(req.params.id);
    if (!film) {
      return res.status(404).json({ error: 'Film not found' });
    }

    const { image_path, caption, sort_order } = req.body;
    if (!image_path) {
      return res.status(400).json({ error: 'image_path is required' });
    }

    const result = db.prepare(
      'INSERT INTO film_images (film_id, image_path, caption, sort_order) VALUES (?, ?, ?, ?)'
    ).run(req.params.id, image_path, caption || null, parseInt(sort_order) || 0);

    const image = db.prepare('SELECT * FROM film_images WHERE id = ?').get(result.lastInsertRowid);
    res.status(201).json(image);
  } catch (err) {
    console.error('Error adding film image:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// DELETE /api/admin/films/images/:imageId — remove a still image
adminRouter.delete('/images/:imageId', (req, res) => {
  try {
    const existing = db.prepare('SELECT * FROM film_images WHERE id = ?').get(req.params.imageId);
    if (!existing) {
      return res.status(404).json({ error: 'Image not found' });
    }

    db.prepare('DELETE FROM film_images WHERE id = ?').run(req.params.imageId);
    res.json({ message: 'Image removed', id: parseInt(req.params.imageId) });
  } catch (err) {
    console.error('Error removing film image:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

module.exports = { publicRouter, adminRouter };

