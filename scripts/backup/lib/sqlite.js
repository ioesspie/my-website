'use strict';

const fs = require('fs');
const Database = require('better-sqlite3');
const { sha256String } = require('./fsutil');

const quoteIdent = (name) => `"${String(name).replace(/"/g, '""')}"`;

// Matches "/uploads/images/abc.jpg" style references stored in any text column.
const UPLOAD_REF_RE = /\/uploads\/([A-Za-z0-9_\-./]+)/g;

/**
 * Take a consistent snapshot of a live SQLite database using SQLite's Online Backup API
 * (better-sqlite3 `db.backup()`).
 *
 *  - The source is opened READ-ONLY: this process can never write to or checkpoint-reset production data.
 *  - In WAL mode readers do not block the application's writers, and the backup includes every
 *    committed transaction (including the ones that still only live in the -wal file).
 *  - The whole database is copied in one backup step so SQLite holds a single read snapshot;
 *    this means concurrent writes can never force the backup to restart or yield a torn copy.
 *  - The resulting snapshot is converted to journal_mode=DELETE so that it is one self-contained
 *    file with no -wal/-shm companions.
 */
async function snapshotDatabase(srcPath, destPath) {
  if (fs.existsSync(destPath)) throw new Error(`Refusing to overwrite existing snapshot file ${destPath}`);

  const src = new Database(srcPath, { readonly: true, fileMustExist: true, timeout: 30000 });
  let sourceJournalMode;
  try {
    sourceJournalMode = src.pragma('journal_mode', { simple: true });
    await src.backup(destPath, { progress: () => 1 << 30 });
  } finally {
    src.close();
  }

  const snap = new Database(destPath, { fileMustExist: true });
  try {
    snap.pragma('journal_mode = DELETE');
  } finally {
    snap.close();
  }
  for (const suffix of ['-wal', '-shm']) {
    if (fs.existsSync(destPath + suffix)) throw new Error(`Unexpected ${suffix} file next to the snapshot`);
  }
  return { sourceJournalMode };
}

/**
 * Read-only inspection of a database file. Used when creating, validating and restoring.
 * Never modifies the file.
 */
function inspectDatabase(file, { scanReferences = false } = {}) {
  const db = new Database(file, { readonly: true, fileMustExist: true });
  try {
    const integrity = db.pragma('integrity_check').map((r) => r.integrity_check);
    const fkViolations = db.pragma('foreign_key_check').length;
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all().map((r) => r.name);

    const counts = {};
    const latestCandidates = [];
    const references = new Set();
    for (const t of tables) {
      counts[t] = db.prepare(`SELECT COUNT(*) AS c FROM ${quoteIdent(t)}`).get().c;
      const cols = db.prepare(`PRAGMA table_info(${quoteIdent(t)})`).all().map((c) => c.name);
      for (const col of ['updated_at', 'created_at']) {
        if (cols.includes(col)) {
          const v = db.prepare(`SELECT MAX(${quoteIdent(col)}) AS m FROM ${quoteIdent(t)}`).get().m;
          if (typeof v === 'string') latestCandidates.push(v);
        }
      }
      if (scanReferences) {
        for (const row of db.prepare(`SELECT * FROM ${quoteIdent(t)}`).iterate()) {
          for (const val of Object.values(row)) {
            if (typeof val !== 'string' || !val.includes('/uploads/')) continue;
            for (const m of val.matchAll(UPLOAD_REF_RE)) references.add(m[1].replace(/[.]+$/, ''));
          }
        }
      }
    }

    const schemaRows = db
      .prepare("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name")
      .all();
    const latestMigration = tables.includes('_migrations')
      ? (db.prepare('SELECT filename FROM _migrations ORDER BY id DESC LIMIT 1').get() || {}).filename || null
      : null;

    return {
      integrity,
      integrityOk: integrity.length === 1 && integrity[0] === 'ok',
      fkViolations,
      tables,
      counts,
      schemaSha256: sha256String(JSON.stringify(schemaRows)),
      userVersion: db.pragma('user_version', { simple: true }),
      journalMode: db.pragma('journal_mode', { simple: true }),
      latestMigration,
      latestContentTimestamp: latestCandidates.length ? latestCandidates.sort().pop() : null,
      references: [...references].sort(),
      sqliteVersion: db.prepare('select sqlite_version() as v').get().v
    };
  } finally {
    db.close();
  }
}

module.exports = { snapshotDatabase, inspectDatabase, quoteIdent };
