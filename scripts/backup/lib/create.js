'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const log = require('./log');
const fmt = require('./format');
const store = require('./store');
const { acquireLock } = require('./lock');
const { snapshotDatabase, inspectDatabase } = require('./sqlite');
const { scanUploads, createArchive, verifyArchive } = require('./uploads');
const { validateSet } = require('./validate');
const { pruneStaging } = require('./prune');
const { sha256File, writeFileAtomic, freeBytes, treeBytes, rmrf, fsyncPath } = require('./fsutil');

function newBackupId(now = new Date()) {
  const ts = now.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  return `${ts}-${crypto.randomBytes(4).toString('hex')}`;
}

function localIso(d) {
  const pad = (n) => String(n).padStart(2, '0');
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${sign}${pad(Math.floor(Math.abs(off) / 60))}:${pad(Math.abs(off) % 60)}`;
}

function preflight(cfg) {
  let dbStat;
  try { dbStat = fs.statSync(cfg.dbPath); } catch (e) {
    throw new Error(`Database not found or inaccessible: ${cfg.dbPath} (${e.code}). No backup was created.`);
  }
  if (!dbStat.isFile()) throw new Error(`Database path is not a regular file: ${cfg.dbPath}`);
  try { fs.accessSync(cfg.dbPath, fs.constants.R_OK); } catch (e) {
    throw new Error(`Database is not readable by this user: ${cfg.dbPath}. No backup was created.`);
  }
  let upStat;
  try { upStat = fs.statSync(cfg.uploadsDir); } catch (e) {
    throw new Error(`Uploads directory not found or inaccessible: ${cfg.uploadsDir} (${e.code}). No backup was created.`);
  }
  if (!upStat.isDirectory()) throw new Error(`Uploads path is not a directory: ${cfg.uploadsDir}`);

  let walBytes = 0;
  try {
    walBytes = fs.statSync(`${cfg.dbPath}-wal`).size;
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  const dbBytes = dbStat.size + walBytes;
  const uploadBytes = treeBytes(cfg.uploadsDir);
  // snapshot + archive + a scratch extraction for verification, plus a safety margin
  const needed = cfg.minFreeBytes + dbBytes * 2 + uploadBytes * 2;
  const free = freeBytes(cfg.backupDir);
  if (free < needed) {
    throw new Error(`Not enough free disk space in ${cfg.backupDir}: ${Math.round(free / 1048576)} MiB free, ` +
      `${Math.round(needed / 1048576)} MiB required (incl. ${Math.round(cfg.minFreeBytes / 1048576)} MiB reserve). Nothing was deleted.`);
  }
  return { dbBytes, uploadBytes, free };
}

async function buildSet(cfg, id, partialDir, startedAt) {
  const dbOut = path.join(partialDir, fmt.FILES.database);
  const upOut = path.join(partialDir, fmt.FILES.uploads);

  // 1. Database snapshot first. Its start time is the cut-off for the uploads archive.
  const snapshotStartedMs = Date.now();
  log.info(`Snapshotting database ${cfg.dbPath} (SQLite online backup API, read-only source)...`);
  const { sourceJournalMode } = await snapshotDatabase(cfg.dbPath, dbOut);
  fs.chmodSync(dbOut, 0o600);
  const dbInfo = inspectDatabase(dbOut, { scanReferences: true });
  if (!dbInfo.integrityOk) throw new Error(`Snapshot failed SQLite integrity_check: ${dbInfo.integrity.slice(0, 3).join('; ')}`);
  const missingTables = fmt.EXPECTED_TABLES.filter((t) => !dbInfo.tables.includes(t));
  if (missingTables.length) throw new Error(`Snapshot is missing expected table(s): ${missingTables.join(', ')}. Is DB_PATH pointing at the right database?`);
  log.info(`Database snapshot OK (integrity_check=ok, ${dbInfo.tables.length} tables, journal_mode of source: ${sourceJournalMode}).`);

  // 2. Uploads archive (retry if a file changed underneath us)
  let inventory;
  const listFile = path.join(partialDir, '.uploads.list');
  for (let attempt = 1; ; attempt++) {
    inventory = await scanUploads(cfg.uploadsDir, snapshotStartedMs);
    log.info(`Archiving uploads: ${inventory.files.length} file(s), ${inventory.directories.length} dir(s)` +
      (inventory.skipped.length ? `, ${inventory.skipped.length} skipped` : '') + '...');
    try {
      await createArchive(cfg.uploadsDir, inventory, upOut, listFile);
      const v = await verifyArchive(upOut, inventory, { deep: true, tmpBase: partialDir });
      if (v.errors.length === 0) break;
      throw new Error(`Uploads archive failed verification: ${v.errors.slice(0, 3).join('; ')}`);
    } catch (e) {
      fs.rmSync(upOut, { force: true });
      if (attempt >= 3) {
        if (/^Uploads archive failed verification:/.test(e.message)) throw e;
        throw new Error(`Uploads archive failed (attempt ${attempt}): ${e.message}`);
      }
      log.warn(`Uploads archive failed (attempt ${attempt}): ${e.message}; retrying...`);
    }
  }

  // 3. Referential check: anything the DB snapshot points at must be in the archive (or already absent on disk).
  const archived = new Set(inventory.files.map((f) => f.path));
  const skippedByPath = new Map(inventory.skipped.map((s) => [s.path, s.reason]));
  const referencedMissing = [];
  for (const ref of dbInfo.references) {
    if (archived.has(ref)) continue;
    if (skippedByPath.has(ref)) {
      throw new Error(`Upload "${ref}" is referenced by the database but was skipped (${skippedByPath.get(ref)}). Failing so the next run can take a consistent set.`);
    }
    referencedMissing.push(ref);
  }
  if (referencedMissing.length) {
    log.warn(`${referencedMissing.length} upload file(s) referenced by the database do not exist on disk (pre-existing dangling references): ${referencedMissing.slice(0, 5).join(', ')}${referencedMissing.length > 5 ? ', ...' : ''}`);
  }

  // 4. Manifest + checksums
  const dbSha = await sha256File(dbOut);
  const upSha = await sha256File(upOut);
  const now = new Date();
  const manifest = {
    format: fmt.FORMAT_NAME,
    format_version: fmt.FORMAT_VERSION,
    backup_id: id,
    created_at_utc: now.toISOString(),
    created_at_local: localIso(now),
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    hostname: os.hostname(),
    tool: { name: 'ioesspie-backup', version: fmt.TOOL_VERSION, node: process.version, better_sqlite3: require('better-sqlite3/package.json').version, sqlite: dbInfo.sqliteVersion },
    source: { db_path: cfg.dbPath, uploads_dir: cfg.uploadsDir, journal_mode: sourceJournalMode },
    database: {
      file: fmt.FILES.database,
      size: fs.statSync(dbOut).size,
      sha256: dbSha,
      snapshot_started_at_utc: new Date(snapshotStartedMs).toISOString(),
      integrity_check: 'ok',
      foreign_key_violations: dbInfo.fkViolations,
      schema_sha256: dbInfo.schemaSha256,
      user_version: dbInfo.userVersion,
      latest_migration: dbInfo.latestMigration,
      latest_content_timestamp: dbInfo.latestContentTimestamp,
      tables: Object.fromEntries(Object.keys(dbInfo.counts).sort().map((t) => [t, dbInfo.counts[t]]))
    },
    uploads: {
      file: fmt.FILES.uploads,
      size: fs.statSync(upOut).size,
      sha256: upSha,
      root: 'archive paths are relative to the uploads directory',
      cutoff_utc: new Date(snapshotStartedMs).toISOString(),
      file_count: inventory.files.length,
      directory_count: inventory.directories.length,
      total_bytes: inventory.files.reduce((a, f) => a + f.size, 0),
      skipped: inventory.skipped,
      referenced_but_missing_on_disk: referencedMissing,
      directories: inventory.directories,
      files: inventory.files
    },
    duration_ms: Date.now() - startedAt
  };
  const manifestPath = path.join(partialDir, fmt.FILES.manifest);
  writeFileAtomic(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
  const manifestSha = await sha256File(manifestPath);
  writeFileAtomic(path.join(partialDir, fmt.FILES.checksums), fmt.formatChecksums([
    [fmt.FILES.manifest, manifestSha], [fmt.FILES.database, dbSha], [fmt.FILES.uploads, upSha]
  ]));
  return manifest;
}

/**
 * Create one complete backup set (database + uploads + manifest + checksums), validate it, and publish it atomically.
 * Throws on any failure; nothing half-built is ever left in sets/.
 */
async function createBackup(cfg, { onCleanup } = {}) {
  const startedAt = Date.now();
  store.ensureLayout(cfg);
  const release = acquireLock(cfg.paths.lock); // throws LockError if another run is active
  const id = newBackupId();
  const partialDir = path.join(cfg.paths.tmp, `${id}.partial`);
  const cleanup = () => { try { rmrf(partialDir); } finally { release(); } };
  if (onCleanup) onCleanup(cleanup);
  try {
    const stale = store.cleanTmp(cfg);
    if (stale.length) log.warn(`Removed ${stale.length} leftover temporary item(s) from an earlier interrupted run: ${stale.join(', ')}`);
    const pre = preflight(cfg);
    log.info(`Starting backup ${id} (db ${Math.round(pre.dbBytes / 1024)} KiB, uploads ${Math.round(pre.uploadBytes / 1048576)} MiB, ${Math.round(pre.free / 1048576)} MiB free).`);
    fs.mkdirSync(partialDir, { mode: 0o700 });

    const manifest = await buildSet(cfg, id, partialDir, startedAt);

    // Validate the finished set exactly as any later consumer (Task 2, restore) will.
    const res = await validateSet(partialDir, { deep: false, tmpBase: cfg.paths.tmp });
    if (!res.valid) throw new Error(`Final validation failed: ${res.errors.join('; ')}`);

    const finalDir = store.finalizeSet(cfg, partialDir, id);
    const check = await validateSet(finalDir, { deep: false, tmpBase: cfg.paths.tmp });
    if (!check.valid) throw new Error(`Published set failed re-validation: ${check.errors.join('; ')}`);

    const finishedAt = new Date().toISOString();
    store.updateStatus(cfg, { last_run: { result: 'success', backup_id: id, finished_at_utc: finishedAt }, last_success: { backup_id: id, finished_at_utc: finishedAt } });
    log.info(`BACKUP OK id=${id} db=${manifest.database.size}B uploads=${manifest.uploads.size}B files=${manifest.uploads.file_count} duration=${Date.now() - startedAt}ms path=${finalDir}`);
    for (const w of res.warnings) log.warn(w);

    // Retention runs only now that a replacement exists and is verified. A prune problem must never fail the backup.
    try {
      const pr = await pruneStaging(cfg);
      if (pr.pending.length > cfg.pendingWarnCount) {
        log.warn(`${pr.pending.length} backup sets are waiting for external verification (${cfg.requiredDestinations.join(', ')}); check the transfer stage.`);
      }
    } catch (e) {
      log.warn(`Retention step failed (backup itself is fine): ${e.message}`);
    }
    return { id, dir: finalDir, manifest };
  } catch (err) {
    rmrf(partialDir);
    if (err.code !== 'LOCKED') {
      try { store.recordFailure(cfg, id, err); } catch (e) { log.warn(`Could not write failure record: ${e.message}`); }
    }
    throw err;
  } finally {
    release();
  }
}

module.exports = { createBackup, newBackupId };
