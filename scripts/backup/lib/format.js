'use strict';

// ---------------------------------------------------------------------------------------------
// Backup set format, version 1  (the contract shared by Task 1 and Task 2 -- do not change lightly)
//
//   <backup_id>/                 e.g. 20261108T010000Z-3f9a1c7e   (UTC time + 8 random hex chars)
//     manifest.json              metadata + checksums + inventories (see buildManifest)
//     portfolio.db               self-contained SQLite snapshot (journal_mode=DELETE, no -wal/-shm)
//     uploads.tar.gz             gzip tar of the uploads directory; entry paths are relative to the
//                                uploads directory ("./images/x.jpg"), so it extracts straight into it
//     SHA256SUMS                 `sha256sum -c` compatible list for the three files above
//
// A set is ONE directory. It is built under <BACKUP_DIR>/tmp/<id>.partial and only renamed into
// <BACKUP_DIR>/sets/<id> after it has been fully validated, so a directory in sets/ is complete.
// ---------------------------------------------------------------------------------------------

const fs = require('fs');
const path = require('path');

const FORMAT_NAME = 'ioesspie-backup-set';
const FORMAT_VERSION = 1;
const TOOL_VERSION = '1.0.0';
const FILES = Object.freeze({
  manifest: 'manifest.json',
  database: 'portfolio.db',
  uploads: 'uploads.tar.gz',
  checksums: 'SHA256SUMS'
});
const ID_RE = /^\d{8}T\d{6}Z-[0-9a-f]{8}$/;
// Tables every valid snapshot of this application must contain (see migrations/).
const EXPECTED_TABLES = Object.freeze(['_migrations', 'admins', 'films', 'film_images', 'tracks', 'settings', 'projects', 'about']);

function parseChecksums(text) {
  const map = new Map();
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    const m = line.match(/^([0-9a-f]{64}) [ *](.+)$/);
    if (!m) throw new Error(`Malformed SHA256SUMS line: ${line.slice(0, 80)}`);
    map.set(m[2], m[1]);
  }
  return map;
}

function formatChecksums(entries) {
  return entries.map(([name, sha]) => `${sha}  ${name}\n`).join('');
}

function readManifest(setDir) {
  return JSON.parse(fs.readFileSync(path.join(setDir, FILES.manifest), 'utf8'));
}

/** Structural check of a manifest. Returns a list of problems (empty = fine). */
function checkManifestShape(m) {
  const errors = [];
  const need = (cond, msg) => { if (!cond) errors.push(`manifest: ${msg}`); };
  need(m && typeof m === 'object', 'not an object');
  if (errors.length) return errors;
  need(m.format === FORMAT_NAME, `format must be "${FORMAT_NAME}"`);
  need(Number.isInteger(m.format_version), 'format_version missing');
  if (Number.isInteger(m.format_version) && m.format_version > FORMAT_VERSION) {
    errors.push(`manifest: format_version ${m.format_version} is newer than this tool supports (${FORMAT_VERSION})`);
  }
  need(typeof m.backup_id === 'string' && ID_RE.test(m.backup_id), 'backup_id invalid');
  need(typeof m.created_at_utc === 'string' && !Number.isNaN(Date.parse(m.created_at_utc)), 'created_at_utc invalid');
  const db = m.database;
  need(db && db.file === FILES.database && /^[0-9a-f]{64}$/.test(db.sha256 || '') && Number.isInteger(db.size), 'database section invalid');
  need(db && db.tables && typeof db.tables === 'object', 'database.tables missing');
  const up = m.uploads;
  need(up && up.file === FILES.uploads && /^[0-9a-f]{64}$/.test(up.sha256 || '') && Number.isInteger(up.size), 'uploads section invalid');
  need(up && Array.isArray(up.files) && Array.isArray(up.directories), 'uploads inventory missing');
  return errors;
}

module.exports = {
  FORMAT_NAME, FORMAT_VERSION, TOOL_VERSION, FILES, ID_RE, EXPECTED_TABLES,
  parseChecksums, formatChecksums, readManifest, checkManifestShape
};
