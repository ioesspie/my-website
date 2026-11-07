'use strict';

const fs = require('fs');
const path = require('path');
const log = require('./log');
const store = require('./store');
const { validateSet } = require('./validate');
const { rmrf } = require('./fsutil');

/**
 * Server-side staging retention. Call only after a NEW set was created and validated, while holding the lock.
 *
 * Rules (any doubt => keep):
 *  1. The newest `keepNewest` sets that currently pass validation are always kept (at least one valid copy
 *     always remains on the server). Sets that fail validation are NOT counted as valid and are never deleted
 *     automatically (they are reported; move them to quarantine/ after investigating).
 *  2. An older valid set is deleted only if EVERY required destination (default: "oci") has a verified marker
 *     whose recorded SHA256SUMS digest equals the local one. A set whose upload failed or has not happened
 *     yet is therefore kept so it can be retried.
 *  3. With BACKUP_REQUIRED_DESTINATIONS=none there is no external copy to wait for, so only rule 1 applies.
 *  4. Deletion is a rename into tmp/ followed by removal, so a crash never leaves a half-deleted set that
 *     looks complete.
 * Markers (state/) of sets that no longer exist are removed.
 */
async function pruneStaging(cfg, { dryRun = false, tmpBase } = {}) {
  const ids = store.listSetIds(cfg); // oldest first
  const protectedIds = [];
  const invalidIds = [];
  for (const id of [...ids].reverse()) {
    if (protectedIds.length >= cfg.keepNewest) break;
    const res = await validateSet(store.setDirOf(cfg, id), { deep: false, tmpBase: tmpBase || cfg.paths.tmp });
    if (res.valid) protectedIds.push(id);
    else { invalidIds.push(id); log.warn(`Set ${id} fails validation and is not counted as a valid backup: ${res.errors[0]}`); }
  }
  const out = { kept: [], deleted: [], invalid: invalidIds, pending: [] };
  if (protectedIds.length === 0) {
    if (ids.length) log.warn('Prune skipped: no set currently passes validation, so nothing is deleted.');
    return out;
  }
  const oldestProtected = protectedIds[protectedIds.length - 1];

  for (const id of ids) {
    if (protectedIds.includes(id)) { out.kept.push(id); continue; }
    if (invalidIds.includes(id)) { out.kept.push(id); continue; }
    if (id > oldestProtected) { out.kept.push(id); continue; } // newer sets we did not examine: keep
    // an older set: only removable once safely stored everywhere it is required
    let storedEverywhere = true;
    for (const dest of cfg.requiredDestinations) {
      if (!(await store.isVerifiedAt(cfg, id, dest))) { storedEverywhere = false; break; }
    }
    if (!storedEverywhere) {
      out.kept.push(id);
      out.pending.push(id);
      continue;
    }
    // Also never remove a set that does not itself validate: it would be reported rather than silently removed.
    const res = await validateSet(store.setDirOf(cfg, id), { deep: false, tmpBase: tmpBase || cfg.paths.tmp });
    if (!res.valid) { out.kept.push(id); out.invalid.push(id); log.warn(`Older set ${id} fails validation; keeping it for inspection.`); continue; }

    if (dryRun) { out.deleted.push(id); continue; }
    const trash = path.join(cfg.paths.tmp, `${id}.deleting`);
    fs.renameSync(store.setDirOf(cfg, id), trash);
    rmrf(trash);
    for (const f of fs.readdirSync(cfg.paths.state)) if (f.startsWith(`${id}.`)) fs.rmSync(path.join(cfg.paths.state, f), { force: true });
    out.deleted.push(id);
    log.info(`Pruned staged set ${id} (verified at: ${cfg.requiredDestinations.join(', ') || 'n/a (no external destination required)'})`);
  }

  if (!dryRun) {
    const live = new Set(store.listSetIds(cfg));
    for (const f of fs.readdirSync(cfg.paths.state)) {
      const id = f.split('.')[0];
      if (!live.has(id)) fs.rmSync(path.join(cfg.paths.state, f), { force: true });
    }
  }
  return out;
}

module.exports = { pruneStaging };
