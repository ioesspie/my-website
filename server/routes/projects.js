const express = require('express');
const { db } = require('../db');
const v = require('../validate');
const { deleteMediaIfUnreferenced } = require('../mediaCleanup');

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

function getProjectLinks(projectId) {
  try {
    return db.prepare(
      'SELECT id, title, url, sort_order FROM project_links WHERE project_id = ? ORDER BY sort_order ASC, id ASC'
    ).all(projectId);
  } catch {
    return [];
  }
}

function getAllProjectLinksMap() {
  const map = new Map();
  try {
    const rows = db.prepare(
      'SELECT id, project_id, title, url, sort_order FROM project_links ORDER BY sort_order ASC, id ASC'
    ).all();
    for (const row of rows) {
      if (!map.has(row.project_id)) map.set(row.project_id, []);
      map.get(row.project_id).push({
        id: row.id,
        title: row.title,
        url: row.url,
        sort_order: row.sort_order
      });
    }
  } catch {
    // If table doesn't exist yet, return empty map
  }
  return map;
}

function present(project, linksMap = null) {
  let links = linksMap ? (linksMap.get(project.id) || []) : getProjectLinks(project.id);
  // Backwards compatibility fallback if project_links has no entries for an existing project
  if (!links || links.length === 0) {
    const fallback = [];
    if (project.source_url) fallback.push({ id: 0, title: 'Source Code', url: project.source_url, sort_order: 0 });
    if (project.live_url) fallback.push({ id: 0, title: 'Live Demo', url: project.live_url, sort_order: 1 });
    if (fallback.length) links = fallback;
  }
  return {
    ...project,
    image_position: v.parseImagePosition(project.image_position),
    links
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
    const linksMap = getAllProjectLinksMap();
    const projects = db.prepare(
      "SELECT * FROM projects WHERE status = 'published' ORDER BY sort_order ASC, created_at DESC, id DESC"
    ).all().map(p => present(p, linksMap));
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
    const linksMap = getAllProjectLinksMap();
    const projects = db.prepare('SELECT * FROM projects ORDER BY sort_order ASC, updated_at DESC, id DESC').all();
    res.json(projects.map(p => present(p, linksMap)));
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

    let links = null;
    if ('links' in req.body) {
      const linksRes = v.optProjectLinks(req.body.links);
      if (linksRes.error) return res.status(400).json({ error: linksRes.error });
      if (!linksRes.skip) links = linksRes.value;
    }

    // Keep source_url and live_url in sync with links for backwards compatibility
    if (links && links.length) {
      if (!data.source_url) {
        const src = links.find(l => /source|code|repo/i.test(l.title)) || links[0];
        if (src) data.source_url = src.url;
      }
      if (!data.live_url) {
        const demo = links.find(l => /demo|live|site|game|page|app|video|showcase/i.test(l.title)) || (links.length > 1 ? links[1] : null);
        if (demo && demo.url !== data.source_url) data.live_url = demo.url;
      }
    }

    const cols = PROJECT_COLUMNS.filter(c => data[c] !== undefined);
    const insertTx = db.transaction(() => {
      const result = db.prepare(
        `INSERT INTO projects (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`
      ).run(...cols.map(c => data[c]));

      const projectId = result.lastInsertRowid;

      if (links) {
        const linkInsert = db.prepare(
          'INSERT INTO project_links (project_id, title, url, sort_order) VALUES (?, ?, ?, ?)'
        );
        links.forEach((l, idx) => {
          linkInsert.run(projectId, l.title, l.url, l.sort_order ?? idx);
        });
      } else {
        // Fallback: create default links from source_url / live_url if provided
        const linkInsert = db.prepare(
          'INSERT INTO project_links (project_id, title, url, sort_order) VALUES (?, ?, ?, ?)'
        );
        let order = 0;
        if (data.source_url) {
          linkInsert.run(projectId, 'Source Code', data.source_url, order++);
        }
        if (data.live_url) {
          linkInsert.run(projectId, 'Live Demo', data.live_url, order++);
        }
      }

      return projectId;
    });

    const newId = insertTx();
    const project = db.prepare('SELECT * FROM projects WHERE id = ?').get(newId);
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
    const existing = db.prepare('SELECT id, image_path FROM projects WHERE id = ?').get(id);
    if (!existing) return res.status(404).json({ error: 'Project not found' });

    const { data, error } = v.applySchema(req.body, PROJECT_SCHEMA);
    if (error) return res.status(400).json({ error });
    if ('title' in data && !data.title) return res.status(400).json({ error: 'Title cannot be empty' });

    let links = null;
    let hasLinksField = false;
    if ('links' in req.body) {
      hasLinksField = true;
      const linksRes = v.optProjectLinks(req.body.links);
      if (linksRes.error) return res.status(400).json({ error: linksRes.error });
      if (!linksRes.skip) links = linksRes.value;
    }

    // Keep source_url and live_url in sync if links array is explicitly updated
    if (hasLinksField && links !== null) {
      const src = links.find(l => /source|code|repo/i.test(l.title)) || (links.length ? links[0] : null);
      data.source_url = src ? src.url : null;
      const demo = links.find(l => /demo|live|site|game|page|app|video|showcase/i.test(l.title)) || (links.length > 1 ? links[1] : null);
      data.live_url = demo ? demo.url : null;
    }

    const updateTx = db.transaction(() => {
      const cols = Object.keys(data);
      if (cols.length) {
        db.prepare(
          `UPDATE projects SET ${cols.map(c => `${c} = ?`).join(', ')}, updated_at = datetime('now') WHERE id = ?`
        ).run(...cols.map(c => data[c]), id);
      }

      if (hasLinksField && links !== null) {
        db.prepare('DELETE FROM project_links WHERE project_id = ?').run(id);
        const linkInsert = db.prepare(
          'INSERT INTO project_links (project_id, title, url, sort_order) VALUES (?, ?, ?, ?)'
        );
        links.forEach((l, idx) => {
          linkInsert.run(id, l.title, l.url, l.sort_order ?? idx);
        });
      }
    });

    updateTx();
    if ('image_path' in data && existing.image_path && existing.image_path !== data.image_path) {
      deleteMediaIfUnreferenced(db, existing.image_path);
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
    const existing = db.prepare('SELECT id, image_path FROM projects WHERE id = ?').get(id);
    if (!existing) return res.status(404).json({ error: 'Project not found' });

    const r = db.prepare('DELETE FROM projects WHERE id = ?').run(id);
    if (!r.changes) return res.status(404).json({ error: 'Project not found' });

    if (existing.image_path) {
      deleteMediaIfUnreferenced(db, existing.image_path);
    }

    res.json({ message: 'Project deleted', id });
  } catch (err) {
    console.error('Error deleting project:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

module.exports = { publicRouter, adminRouter };
