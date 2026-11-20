'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const fmt = require('./format');
const { validateSet } = require('./validate');
const { inspectDatabase } = require('./sqlite');
const { extractArchive, verifyTree } = require('./uploads');
const { sha256File, isInside, resolveReal, mkdirp } = require('./fsutil');

/**
 * Restore a backup set into an ISOLATED directory (never into production) and verify the result:
 *   <dest>/portfolio.db     the database snapshot
 *   <dest>/uploads/...      the extracted uploads
 * Refuses to run if <dest> is non-empty or overlaps the live database/uploads locations.
 */
async function extractSet(cfg, setDir, dest, { tmpBase } = {}) {
  const realDest = resolveReal(dest);
  const guards = [
    [cfg.uploadsDir, 'the live uploads directory'],
    [path.dirname(cfg.dbPath), 'the live database directory'],
    [cfg.paths.sets, 'the backup sets directory']
  ];
  for (const [p, label] of guards) {
    const rp = resolveReal(p);
    if (isInside(realDest, rp) || isInside(rp, realDest)) {
      throw new Error(`Refusing: --dest (${dest}) overlaps ${label} (${p}). Use a fresh directory elsewhere, e.g. under /tmp or your home directory.`);
    }
  }
  if (fs.existsSync(dest) && fs.readdirSync(dest).length > 0) throw new Error(`Refusing: --dest ${dest} already exists and is not empty.`);

  const val = await validateSet(setDir, { deep: true, tmpBase: tmpBase || os.tmpdir() });
  if (!val.valid) throw new Error(`Backup set is not valid, nothing restored: ${val.errors.join('; ')}`);
  const m = val.manifest;

  mkdirp(dest, 0o700);
  const dbDest = path.join(dest, 'portfolio.db');
  const upDest = path.join(dest, 'uploads');
  fs.copyFileSync(path.join(setDir, fmt.FILES.database), dbDest, fs.constants.COPYFILE_EXCL);
  fs.chmodSync(dbDest, 0o600);
  mkdirp(upDest, 0o700);
  await extractArchive(path.join(setDir, fmt.FILES.uploads), upDest);

  // Independent verification of what was actually written to <dest>
  const problems = [];
  const warnings = [...val.warnings];
  if ((await sha256File(dbDest)) !== m.database.sha256) problems.push('restored database checksum differs from manifest');
  const info = inspectDatabase(dbDest);
  if (!info.integrityOk) problems.push(`restored database failed integrity_check: ${info.integrity[0]}`);
  for (const [t, n] of Object.entries(m.database.tables)) if (info.counts[t] !== n) problems.push(`table ${t}: ${info.counts[t]} rows, manifest says ${n}`);
  if (info.schemaSha256 !== m.database.schema_sha256) problems.push('restored schema differs from manifest');
  for (const f of ['-wal', '-shm']) if (fs.existsSync(dbDest + f)) problems.push(`unexpected ${f} file next to restored database`);
  const tree = await verifyTree(upDest, m.uploads);
  problems.push(...tree.errors);
  warnings.push(...tree.warnings);
  return { ok: problems.length === 0, problems, warnings, manifest: m, dbDest, upDest, info };
}

/**
 * Compare a backup with the live database (opened read-only) so an older backup is not restored
 * over newer production content by accident. Returns a report; `liveIsNewer` is true if the live
 * database has newer content or more rows than the backup.
 */
function planRestore(cfg, setManifest) {
  const b = setManifest.database;
  let live;
  let liveError = null;
  try {
    live = inspectDatabase(cfg.dbPath);
  } catch (e) {
    liveError = e && e.message ? e.message : String(e);
  }
  if (!live) {
    const rows = Object.keys(b.tables).sort().map((t) => ({
      table: t, backup: b.tables[t] ?? null, live: null, delta: null
    }));
    return {
      backup_id: setManifest.backup_id,
      backup_created_at_utc: setManifest.created_at_utc,
      backup_latest_content: b.latest_content_timestamp,
      live_latest_content: null,
      live_integrity_ok: false,
      live_error: liveError,
      rows,
      liveIsNewer: false
    };
  }
  const rows = [];
  let liveIsNewer = false;
  for (const t of [...new Set([...Object.keys(b.tables), ...live.tables])].sort()) {
    const inBackup = b.tables[t];
    const inLive = live.counts[t];
    const delta = (inLive ?? 0) - (inBackup ?? 0);
    if (t !== 'sessions' && delta > 0) liveIsNewer = true;
    rows.push({ table: t, backup: inBackup ?? null, live: inLive ?? null, delta });
  }
  if (live.latestContentTimestamp && b.latest_content_timestamp && live.latestContentTimestamp > b.latest_content_timestamp) liveIsNewer = true;
  return {
    backup_id: setManifest.backup_id,
    backup_created_at_utc: setManifest.created_at_utc,
    backup_latest_content: b.latest_content_timestamp,
    live_latest_content: live.latestContentTimestamp,
    live_integrity_ok: live.integrityOk,
    live_error: live.integrityOk ? null : `integrity_check: ${live.integrity.slice(0, 3).join('; ')}`,
    rows,
    liveIsNewer
  };
}

module.exports = { extractSet, planRestore };
