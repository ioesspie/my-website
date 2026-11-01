const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');

// DB_PATH can be overridden (used by the test suite to run against a throwaway DB)
const DB_PATH = process.env.DB_PATH
  ? path.resolve(process.env.DB_PATH)
  : path.join(__dirname, '..', 'data', 'portfolio.db');
const MIGRATIONS_DIR = path.join(__dirname, '..', 'migrations');

// Ensure data directory exists
const dataDir = path.dirname(DB_PATH);
if (!fs.existsSync(dataDir)) {
  fs.mkdirSync(dataDir, { recursive: true });
}

const db = new Database(DB_PATH);

// Enable WAL mode for better read concurrency and foreign keys
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

/**
 * Run any pending SQL migration files in order.
 * Tracks which migrations have been applied in a _migrations table.
 * Each migration runs inside a transaction: it is applied completely or not at all.
 * Migrations are append-only — never edit a file that has already been applied;
 * add a new numbered file instead (e.g. 003_add_xyz.sql).
 */
function runMigrations() {
  // Ensure migration tracking table exists
  db.exec(`
    CREATE TABLE IF NOT EXISTS _migrations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      filename TEXT UNIQUE NOT NULL,
      applied_at TEXT DEFAULT (datetime('now'))
    );
  `);

  const applied = new Set(
    db.prepare('SELECT filename FROM _migrations').all().map(r => r.filename)
  );

  if (!fs.existsSync(MIGRATIONS_DIR)) {
    console.log('No migrations directory found, skipping.');
    return;
  }

  const files = fs.readdirSync(MIGRATIONS_DIR)
    .filter(f => f.endsWith('.sql'))
    .sort();

  for (const file of files) {
    if (applied.has(file)) continue;

    const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8');
    console.log(`  Applying migration: ${file}`);
    const apply = db.transaction(() => {
      db.exec(sql);
      db.prepare('INSERT INTO _migrations (filename) VALUES (?)').run(file);
    });
    apply();
    console.log(`  ✓ Applied ${file}`);
  }
}

/**
 * Cleanly close the SQLite database connection if currently open.
 */
function closeDb() {
  if (db && db.open) {
    db.close();
  }
}

module.exports = { db, runMigrations, DB_PATH, closeDb };

