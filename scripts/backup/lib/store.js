'use strict';

const fs = require('fs');
const path = require('path');
const fmt = require('./format');
const { mkdirp, writeFileAtomic, fsyncPath, sha256File, rmrf } = require('./fsutil');

const DEST_RE = /^[a-z0-9_-]{1,32}$/;

function ensureLayout(cfg) {
  try {
    mkdirp(cfg.backupDir, 0o700);
    fs.chmodSync(cfg.backupDir, 0o700);
    for (const d of ['sets', 'tmp', 'failed', 'quarantine', 'state']) mkdirp(cfg.paths[d], 0o700);
  } catch (e) {
    throw new Error(`Backup directory ${cfg.backupDir} cannot be created/used by this user (${e.code}). ` +
      'Create it first: sudo install -d -o ioesspie -g ioesspie -m 0700 ' + cfg.backupDir);
  }
}

/** Ids of finished sets, oldest first. Anything not named like a backup id is ignored. */
function listSetIds(cfg) {
  if (!fs.existsSync(cfg.paths.sets)) return [];
  return fs.readdirSync(cfg.paths.sets, { withFileTypes: true })
    .filter((e) => e.isDirectory() && fmt.ID_RE.test(e.name))
    .map((e) => e.name).sort();
}

function setDirOf(cfg, id) {
  if (!fmt.ID_RE.test(id)) throw new Error(`Invalid backup id: ${id}`);
  return path.join(cfg.paths.sets, id);
}

/** A CLI argument may be a backup id (looked up in sets/) or a path to a set directory. */
function resolveSetArg(cfg, arg) {
  if (fmt.ID_RE.test(arg)) return setDirOf(cfg, arg);
  if (arg.includes('/') || arg.startsWith('.')) return path.resolve(arg);
  throw new Error(`"${arg}" is neither a backup id nor a path`);
}

function markerPath(cfg, id, destination) {
  if (!DEST_RE.test(destination)) throw new Error(`Invalid destination name: ${destination}`);
  return path.join(cfg.paths.state, `${id}.${destination}.json`);
}

function readMarker(cfg, id, destination) {
  try {
    const m = JSON.parse(fs.readFileSync(markerPath(cfg, id, destination), 'utf8'));
    return m && m.backup_id === id && m.destination === destination ? m : null;
  } catch (e) {
    return null;
  }
}

/**
 * Is `id` safely stored at `destination`? The marker only counts if it recorded the same
 * SHA256SUMS digest as the local set (so it proves the remote copy is byte-identical).
 */
async function isVerifiedAt(cfg, id, destination) {
  const m = readMarker(cfg, id, destination);
  if (!m) return false;
  try {
    const local = await sha256File(path.join(setDirOf(cfg, id), fmt.FILES.checksums));
    return m.checksums_sha256 === local;
  } catch (e) {
    return false;
  }
}

function writeMarker(cfg, id, destination, data) {
  writeFileAtomic(markerPath(cfg, id, destination), JSON.stringify({ backup_id: id, destination, ...data }, null, 2) + '\n');
}

function readStatus(cfg) {
  try { return JSON.parse(fs.readFileSync(cfg.paths.status, 'utf8')); } catch (e) { return {}; }
}

function updateStatus(cfg, patch) {
  writeFileAtomic(cfg.paths.status, JSON.stringify({ ...readStatus(cfg), ...patch }, null, 2) + '\n');
}

function recordFailure(cfg, id, error) {
  const finished = new Date().toISOString();
  const rec = { backup_id: id, failed_at_utc: finished, error: String(error && error.message || error) };
  writeFileAtomic(path.join(cfg.paths.failed, `${finished.replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')}-${id}.json`), JSON.stringify(rec, null, 2) + '\n');
  updateStatus(cfg, { last_run: { result: 'failure', backup_id: id, finished_at_utc: finished, error: rec.error } });
  const all = fs.readdirSync(cfg.paths.failed).filter((f) => f.endsWith('.json')).sort();
  for (const f of all.slice(0, Math.max(0, all.length - cfg.failedRecordsKeep))) fs.rmSync(path.join(cfg.paths.failed, f), { force: true });
}

/** Remove leftover backup-writer temp entries in tmp/ without disturbing unrelated scratch dirs. */
function cleanTmp(cfg) {
  const removed = [];
  for (const name of fs.readdirSync(cfg.paths.tmp)) {
    if (!name.endsWith('.partial') && !name.endsWith('.deleting')) continue;
    rmrf(path.join(cfg.paths.tmp, name));
    removed.push(name);
  }
  return removed;
}

/** Atomically publish a fully validated partial set. */
function finalizeSet(cfg, partialDir, id) {
  const finalDir = setDirOf(cfg, id);
  if (fs.existsSync(finalDir)) throw new Error(`Backup set ${id} already exists; refusing to overwrite`);
  for (const f of fs.readdirSync(partialDir)) fsyncPath(path.join(partialDir, f));
  fsyncPath(partialDir);
  fs.renameSync(partialDir, finalDir);
  fsyncPath(cfg.paths.sets);
  return finalDir;
}

module.exports = {
  ensureLayout, listSetIds, setDirOf, resolveSetArg, markerPath, readMarker, isVerifiedAt, writeMarker,
  readStatus, updateStatus, recordFailure, cleanTmp, finalizeSet, DEST_RE
};
