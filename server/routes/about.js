const express = require('express');
const { db } = require('../db');
const v = require('../validate');
const { deleteMediaIfUnreferenced } = require('../mediaCleanup');

const publicRouter = express.Router();
const adminRouter = express.Router();

const ABOUT_SCHEMA = {
  name: x => v.optText(x, v.LIMITS.short, 'name'),
  headline: x => v.optText(x, v.LIMITS.short, 'headline'),
  location: x => v.optText(x, v.LIMITS.short, 'location'),
  bio: x => v.optText(x, v.LIMITS.review, 'bio'),
  skills: x => v.optList(x, 'skills'),
  avatar_path: x => v.optMediaPath(x, 'images', 'avatar_path'),
  avatar_position: x => v.optImagePosition(x, 'avatar_position')
};

function present(row) {
  if (!row) return null;
  return {
    name: row.name,
    headline: row.headline,
    location: row.location,
    bio: row.bio,
    skills: row.skills ? row.skills.split(',').map(s => s.trim()).filter(Boolean) : [],
    skills_text: row.skills || '',
    avatar_path: row.avatar_path,
    avatar_position: v.parseImagePosition(row.avatar_position),
    updated_at: row.updated_at
  };
}

function getAbout() {
  return present(db.prepare('SELECT * FROM about WHERE id = 1').get());
}

// GET /api/about — public, read-only site profile
publicRouter.get('/', (req, res) => {
  try {
    const about = getAbout();
    if (!about) return res.status(404).json({ error: 'About profile not found' });
    res.json(about);
  } catch (err) {
    console.error('Error fetching about profile:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// GET /api/admin/about — admin read
adminRouter.get('/', (req, res) => {
  try {
    const about = getAbout();
    if (!about) return res.status(404).json({ error: 'About profile not found' });
    res.json(about);
  } catch (err) {
    console.error('Error fetching admin about profile:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// PUT /api/admin/about — update the single site-wide profile
adminRouter.put('/', (req, res) => {
  try {
    const { data, error } = v.applySchema(req.body, ABOUT_SCHEMA);
    if (error) return res.status(400).json({ error });

    const cols = Object.keys(data);
    if (!cols.length) return res.status(400).json({ error: 'No fields provided' });
    if ('name' in data && !data.name) return res.status(400).json({ error: 'Name is required' });
    if ('bio' in data && !data.bio) return res.status(400).json({ error: 'Bio is required' });

    const existing = db.prepare('SELECT avatar_path FROM about WHERE id = 1').get();

    db.prepare(
      `UPDATE about SET ${cols.map(c => `${c} = ?`).join(', ')}, updated_at = datetime('now') WHERE id = 1`
    ).run(...cols.map(c => data[c]));

    if ('avatar_path' in data && existing && existing.avatar_path && existing.avatar_path !== data.avatar_path) {
      deleteMediaIfUnreferenced(db, existing.avatar_path);
    }

    res.json(getAbout());
  } catch (err) {
    console.error('Error updating about profile:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

module.exports = { publicRouter, adminRouter };

