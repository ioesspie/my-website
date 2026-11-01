const express = require('express');
const { db } = require('../db');
const v = require('../validate');

const publicRouter = express.Router();
const adminRouter = express.Router();

const PROJECT_SCHEMA = {
  title: x => v.optText(x, v.LIMITS.short, 'title'),
  description: x => v.optText(x, v.LIMITS.review, 'description'),
  tech_stack: x => v.optText(x, v.LIMITS.short, 'tech_stack'),
  source_url: x => v.optHttpUrl(x, 'source_url'),
  live_url: x => v.optHttpUrl(x, 'live_url'),
  image_path: x => v.optMediaPath(x, 'images', 'image_path'),
  image_position: x => v.optImagePosition(x, 'image_position'),
  status: v.optStatus,
  sort_order: v.optSortOrder
};
const PROJECT_COLUMNS = Object.keys(PROJECT_SCHEMA);

function present(project) {
  return {
    ...project,
    image_position: v.parseImagePosition(project.image_position)
  };
}

function badId(res) {
  return res.status(400).json({ error: 'Invalid id' });
}

// ===========================
// PUBLIC ROUTES (no auth) — only published projects are returned
// ===========================

// GET /api/projects
publicRouter.get('/', (req, res) => {
  try {
    const projects = db.prepare(
      "SELECT * FROM projects WHERE status = 'published' ORDER BY sort_order ASC, created_at DESC, id DESC"
    ).all().map(present);
    res.json(projects);
  } catch (err) {
    console.error('Error fetching projects:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// GET /api/projects/:id — single published project
publicRouter.get('/:id', (req, res) => {
  try {
    const id = v.parseId(req.params.id);
    if (!id) return badId(res);
    const project = db.prepare("SELECT * FROM projects WHERE id = ? AND status = 'published'").get(id);
    if (!project) return res.status(404).json({ error: 'Project not found' });
    res.json(present(project));
  } catch (err) {
    console.error('Error fetching project:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});


// ===========================
// ADMIN ROUTES (requireAdmin is applied in index.js)
// ===========================

// GET /api/admin/projects — all projects including drafts
adminRouter.get('/', (req, res) => {
  try {
    const projects = db.prepare('SELECT * FROM projects ORDER BY sort_order ASC, updated_at DESC, id DESC').all();
    res.json(projects.map(present));
  } catch (err) {
    console.error('Error fetching admin projects:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// GET /api/admin/projects/:id — single project including drafts
adminRouter.get('/:id', (req, res) => {
  const id = v.parseId(req.params.id);
  if (!id) return badId(res);
  const project = db.prepare('SELECT * FROM projects WHERE id = ?').get(id);
  if (!project) return res.status(404).json({ error: 'Project not found' });
  res.json(present(project));
});

// POST /api/admin/projects — create project (defaults to 'published')
adminRouter.post('/', (req, res) => {
  try {
    const { data, error } = v.applySchema(req.body, PROJECT_SCHEMA);
    if (error) return res.status(400).json({ error });
    if (!data.title) return res.status(400).json({ error: 'Title is required' });

    const cols = PROJECT_COLUMNS.filter(c => data[c] !== undefined);
    const result = db.prepare(
      `INSERT INTO projects (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`
    ).run(...cols.map(c => data[c]));

    const project = db.prepare('SELECT * FROM projects WHERE id = ?').get(result.lastInsertRowid);
    res.status(201).json(present(project));
  } catch (err) {
    console.error('Error creating project:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// PUT /api/admin/projects/:id — partial update
adminRouter.put('/:id', (req, res) => {
  try {
    const id = v.parseId(req.params.id);
    if (!id) return badId(res);
    const existing = db.prepare('SELECT id FROM projects WHERE id = ?').get(id);
    if (!existing) return res.status(404).json({ error: 'Project not found' });

    const { data, error } = v.applySchema(req.body, PROJECT_SCHEMA);
    if (error) return res.status(400).json({ error });
    if ('title' in data && !data.title) return res.status(400).json({ error: 'Title cannot be empty' });

    const cols = Object.keys(data);
    if (cols.length) {
      db.prepare(
        `UPDATE projects SET ${cols.map(c => `${c} = ?`).join(', ')}, updated_at = datetime('now') WHERE id = ?`
      ).run(...cols.map(c => data[c]), id);
    }
    res.json(present(db.prepare('SELECT * FROM projects WHERE id = ?').get(id)));
  } catch (err) {
    console.error('Error updating project:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// POST /api/admin/projects/:id/publish  and  /unpublish
function setStatus(status) {
  return (req, res) => {
    const id = v.parseId(req.params.id);
    if (!id) return badId(res);
    const r = db.prepare("UPDATE projects SET status = ?, updated_at = datetime('now') WHERE id = ?").run(status, id);
    if (!r.changes) return res.status(404).json({ error: 'Project not found' });
    res.json(present(db.prepare('SELECT * FROM projects WHERE id = ?').get(id)));
  };
}
adminRouter.post('/:id/publish', setStatus('published'));
adminRouter.post('/:id/unpublish', setStatus('draft'));

// DELETE /api/admin/projects/:id
adminRouter.delete('/:id', (req, res) => {
  try {
    const id = v.parseId(req.params.id);
    if (!id) return badId(res);
    const r = db.prepare('DELETE FROM projects WHERE id = ?').run(id);
    if (!r.changes) return res.status(404).json({ error: 'Project not found' });
    res.json({ message: 'Project deleted', id });
  } catch (err) {
    console.error('Error deleting project:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

module.exports = { publicRouter, adminRouter };

