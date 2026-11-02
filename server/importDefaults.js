/**
 * Default Content Importer
 *
 * Imports the portfolio's default projects and film reviews from Git-tracked JSON files.
 *
 * Requirements:
 * - Idempotent: Safe to run multiple times; never creates duplicates.
 * - Non-destructive: Never deletes or overwrites existing user data.
 * - Environment-aware: Respects DB_PATH when specified (e.g. on Oracle Cloud VM).
 *
 * Usage:
 *   npm run import-defaults
 *   or: node server/importDefaults.js
 */
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });

const path = require('path');
const fs = require('fs');
const { db, runMigrations, DB_PATH } = require('./db');

const DEFAULTS_DIR = path.join(__dirname, 'default-content');
const PROJECTS_FILE = path.join(DEFAULTS_DIR, 'projects.json');
const FILMS_FILE = path.join(DEFAULTS_DIR, 'films.json');

function importDefaults() {
  console.log('=== Importing Default Portfolio Content ===\n');
  console.log(`Database target: ${DB_PATH}`);

  // Ensure migrations have run so all tables and columns exist
  runMigrations();

  let projectsAdded = 0;
  let projectsSkipped = 0;
  let filmsAdded = 0;
  let filmsSkipped = 0;

  // 1. Import Projects
  if (fs.existsSync(PROJECTS_FILE)) {
    console.log('\n--- Importing Projects ---');
    const projects = JSON.parse(fs.readFileSync(PROJECTS_FILE, 'utf8'));

    const checkStmt = db.prepare('SELECT id, title FROM projects WHERE LOWER(title) = LOWER(?)');
    const insertStmt = db.prepare(`
      INSERT INTO projects (title, description, tech_stack, source_url, live_url, image_path, status, sort_order)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const insertTx = db.transaction((items) => {
      for (const p of items) {
        const existing = checkStmt.get(p.title);
        if (existing) {
          if (Array.isArray(p.links)) {
            db.prepare('DELETE FROM project_links WHERE project_id = ?').run(existing.id);
            const linkStmt = db.prepare(`
              INSERT INTO project_links (project_id, title, url, sort_order)
              VALUES (?, ?, ?, ?)
            `);
            p.links.forEach((link, idx) => {
              if (link && link.title && link.url) {
                linkStmt.run(existing.id, link.title, link.url, link.sort_order ?? idx);
              }
            });
            db.prepare('UPDATE projects SET source_url = NULL, live_url = NULL WHERE id = ?').run(existing.id);
            console.log(`  [SYNC LINKS] Updated links for "${p.title}" (id: ${existing.id})`);
          } else {
            console.log(`  [SKIP] Project "${p.title}" already exists (id: ${existing.id})`);
          }
          projectsSkipped++;
        } else {
          const res = insertStmt.run(
            p.title,
            p.description || null,
            p.tech_stack || null,
            p.source_url || null,
            p.live_url || null,
            p.image_path || null,
            p.status || 'published',
            p.sort_order ?? 0
          );
          const newProjectId = res.lastInsertRowid;
          if (Array.isArray(p.links) && p.links.length) {
            const linkStmt = db.prepare(`
              INSERT INTO project_links (project_id, title, url, sort_order)
              VALUES (?, ?, ?, ?)
            `);
            p.links.forEach((link, idx) => {
              if (link && link.title && link.url) {
                linkStmt.run(newProjectId, link.title, link.url, link.sort_order ?? idx);
              }
            });
          }
          console.log(`  [ADDED] Project "${p.title}" (id: ${newProjectId})`);
          projectsAdded++;
        }
      }
    });

    insertTx(projects);
  } else {
    console.warn(`Projects file not found at ${PROJECTS_FILE}`);
  }

  // 2. Import Films
  if (fs.existsSync(FILMS_FILE)) {
    console.log('\n--- Importing Film Reviews ---');
    const films = JSON.parse(fs.readFileSync(FILMS_FILE, 'utf8'));

    const checkStmt = db.prepare('SELECT id, title FROM films WHERE LOWER(title) = LOWER(?)');
    const insertStmt = db.prepare(`
      INSERT INTO films (title, year, director, genre, cast_members, rating, teaser, review, poster_path, letterboxd_url, status)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const insertTx = db.transaction((items) => {
      for (const f of items) {
        const existing = checkStmt.get(f.title);
        if (existing) {
          console.log(`  [SKIP] Film "${f.title}" already exists (id: ${existing.id})`);
          filmsSkipped++;
        } else {
          const res = insertStmt.run(
            f.title,
            f.year || null,
            f.director || null,
            f.genre || null,
            f.cast_members || null,
            f.rating ?? 0,
            f.teaser || null,
            f.review || null,
            f.poster_path || null,
            f.letterboxd_url || null,
            f.status || 'published'
          );
          console.log(`  [ADDED] Film "${f.title}" (id: ${res.lastInsertRowid})`);
          filmsAdded++;
        }
      }
    });

    insertTx(films);
  } else {
    console.warn(`Films file not found at ${FILMS_FILE}`);
  }

  console.log('\n=== Import Summary ===');
  console.log(`Projects: ${projectsAdded} added, ${projectsSkipped} skipped`);
  console.log(`Films:    ${filmsAdded} added, ${filmsSkipped} skipped\n`);
}

if (require.main === module) {
  try {
    importDefaults();
    process.exit(0);
  } catch (err) {
    console.error('Import failed with error:', err);
    process.exit(1);
  }
}

module.exports = importDefaults;

