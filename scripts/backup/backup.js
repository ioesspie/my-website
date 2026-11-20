#!/usr/bin/env node
'use strict';

/**
 * ioesspie backup tool.  Commands:
 *
 *   create                       Create, validate and publish one new backup set (db + uploads).
 *   validate <id|path>|--all|--latest [--deep]
 *   list [--json]                List staged sets.
 *   status [--json]              Health summary (exit 0 healthy, 1 problem).
 *   pending --destination NAME [--json]   Valid sets not yet verified at NAME (oldest first)  [Task 2 interface]
 *   path <id>                    Print the directory of a staged set                           [Task 2 interface]
 *   mark-transferred <id> --destination NAME --checksums-sha256 HEX [--remote-ref TEXT]       [Task 2 interface]
 *   prune [--dry-run]            Apply server-side staging retention.
 *
 * Options: --env-from FILE (optional; repeatable)  --require-env-from FILE (must exist/be readable; repeatable)
 *          Only DB_PATH, UPLOADS_DIR and BACKUP_* keys are read.
 * Exit codes: 0 ok, 1 failure/invalid, 2 usage, 75 another run is active (nothing changed).
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { parseArgs } = require('node:util');
const log = require('./lib/log');
const fmt = require('./lib/format');
const store = require('./lib/store');
const { loadConfig, loadEnvFiles } = require('./lib/config');
const { createBackup } = require('./lib/create');
const { validateSet } = require('./lib/validate');
const { pruneStaging } = require('./lib/prune');
const { acquireLock } = require('./lib/lock');
const { freeBytes, sha256File } = require('./lib/fsutil');

const cleanups = [];
function runCleanups() { while (cleanups.length) { try { cleanups.pop()(); } catch (e) { /* best effort */ } } }
for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => {
    log.error(`Received ${sig}; cleaning up temporary files and exiting. No completed backup set is touched.`);
    runCleanups();
    process.exit(128 + (sig === 'SIGTERM' ? 15 : 2));
  });
}

const USAGE = `
ioesspie backup tool.  Commands:

  create                       Create, validate and publish one new backup set (db + uploads).
  validate <id|path>|--all|--latest [--deep]
  list [--json]                List staged sets.
  status [--json]              Health summary (exit 0 healthy, 1 problem).
  pending --destination NAME [--json]   Valid sets not yet verified at NAME (oldest first)  [Task 2 interface]
  path <id>                    Print the directory of a staged set                           [Task 2 interface]
  mark-transferred <id> --destination NAME --checksums-sha256 HEX [--remote-ref TEXT]       [Task 2 interface]
  prune [--dry-run]            Apply server-side staging retention.

Options: --env-from FILE (optional; repeatable)  --require-env-from FILE (required; repeatable)
         Only DB_PATH, UPLOADS_DIR and BACKUP_* keys are read.
Exit codes: 0 ok, 1 failure/invalid, 2 usage, 75 another run is active (nothing changed).
`;

class UsageError extends Error {}

const fmtBytes = (n) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MiB` : `${(n / 1024).toFixed(1)} KiB`);

async function main(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      'env-from': { type: 'string', multiple: true },
      'require-env-from': { type: 'string', multiple: true },
      json: { type: 'boolean' }, deep: { type: 'boolean' }, all: { type: 'boolean' }, latest: { type: 'boolean' },
      'dry-run': { type: 'boolean' }, destination: { type: 'string' }, 'checksums-sha256': { type: 'string' },
      'remote-ref': { type: 'string' }, help: { type: 'boolean', short: 'h' }
    }
  });
  const [command, ...rest] = positionals;
  if (!command || values.help) {
    console.log(USAGE);
    return command ? 0 : 2;
  }
  const inherited = loadEnvFiles(values['require-env-from'] || [], process.env, { required: true });
  loadEnvFiles(values['env-from'] || [], process.env, { required: false, inherited });
  const cfg = loadConfig();

  switch (command) {
    case 'create': {
      await createBackup(cfg, { onCleanup: (fn) => cleanups.push(fn) });
      return 0;
    }

    case 'validate': {
      store.ensureLayout(cfg);
      let targets;
      if (values.all) targets = store.listSetIds(cfg).map((id) => store.setDirOf(cfg, id));
      else if (values.latest) {
        const ids = store.listSetIds(cfg);
        if (!ids.length) { log.error('No backup sets exist.'); return 1; }
        targets = [store.setDirOf(cfg, ids[ids.length - 1])];
      } else if (rest[0]) targets = [store.resolveSetArg(cfg, rest[0])];
      else throw new UsageError('validate needs <id|path>, --latest or --all');
      let bad = 0;
      for (const t of targets) {
        const r = await validateSet(t, { deep: Boolean(values.deep), tmpBase: os.tmpdir() });
        for (const w of r.warnings) log.warn(`${r.id}: ${w}`);
        if (r.valid) {
          const m = r.manifest;
          log.info(`VALID   ${r.id}  created ${m.created_at_utc}  db=${fmtBytes(m.database.size)} uploads=${fmtBytes(m.uploads.size)} (${m.uploads.file_count} files)${values.deep ? '  [deep]' : ''}`);
        } else {
          bad++;
          log.error(`INVALID ${r.id}`);
          for (const e of r.errors) log.error(`  - ${e}`);
        }
      }
      return bad ? 1 : 0;
    }

    case 'list':
    case 'status': {
      store.ensureLayout(cfg);
      const ids = store.listSetIds(cfg);
      const sets = [];
      for (const id of ids) {
        let m = null;
        try { m = fmt.readManifest(store.setDirOf(cfg, id)); } catch (e) { /* shown as unreadable */ }
        const verified = {};
        for (const d of cfg.requiredDestinations) verified[d] = await store.isVerifiedAt(cfg, id, d);
        sets.push({ id, created_at_utc: m && m.created_at_utc, db_bytes: m && m.database.size, uploads_bytes: m && m.uploads.size, upload_files: m && m.uploads.file_count, manifest_readable: Boolean(m), verified_at: verified });
      }
      if (command === 'list') {
        if (values.json) console.log(JSON.stringify(sets, null, 2));
        else if (!sets.length) console.log('No backup sets.');
        else for (const s of sets) console.log(`${s.id}  ${s.created_at_utc || '(manifest unreadable)'}  db=${fmtBytes(s.db_bytes || 0)} uploads=${fmtBytes(s.uploads_bytes || 0)}  verified_at=${JSON.stringify(s.verified_at)}`);
        return 0;
      }
      const st = store.readStatus(cfg);
      const free = freeBytes(cfg.backupDir);
      const last = st.last_success ? Date.parse(st.last_success.finished_at_utc) : null;
      const ageH = last ? (Date.now() - last) / 3600000 : null;
      const failedRecords = fs.readdirSync(cfg.paths.failed).filter((f) => f.endsWith('.json')).length;
      const quarantined = fs.readdirSync(cfg.paths.quarantine).length;
      const partials = fs.readdirSync(cfg.paths.tmp).length;
      const pending = cfg.requiredDestinations.length ? sets.filter((s) => Object.values(s.verified_at).some((v) => !v)).length : 0;
      const problems = [];
      if (ageH === null) problems.push('no successful backup recorded yet');
      else if (ageH > cfg.maxAgeHours) problems.push(`last successful backup is ${ageH.toFixed(1)} h old (limit ${cfg.maxAgeHours} h)`);
      if (st.last_run && st.last_run.result === 'failure') problems.push(`last run FAILED: ${st.last_run.error}`);
      if (free < cfg.minFreeBytes) problems.push(`free disk space ${fmtBytes(free)} is below the ${fmtBytes(cfg.minFreeBytes)} reserve`);
      if (cfg.requiredDestinations.length && pending > cfg.pendingWarnCount) {
        problems.push(`${pending} backup sets are waiting for external verification (limit ${cfg.pendingWarnCount})`);
      }
      const summary = { backup_dir: cfg.backupDir, db_path: cfg.dbPath, uploads_dir: cfg.uploadsDir, required_destinations: cfg.requiredDestinations,
        valid_sets_staged: sets.length, sets_waiting_for_external_verification: pending, last_run: st.last_run || null, last_success: st.last_success || null,
        hours_since_last_success: ageH === null ? null : Number(ageH.toFixed(1)), free_bytes: free, failure_records: failedRecords, quarantined_sets: quarantined, leftover_tmp_items: partials, healthy: problems.length === 0, problems };
      if (values.json) console.log(JSON.stringify(summary, null, 2));
      else {
        console.log(`Backup directory     : ${cfg.backupDir}`);
        console.log(`Database / uploads   : ${cfg.dbPath}  |  ${cfg.uploadsDir}`);
        console.log(`Sets staged          : ${sets.length} (waiting for external verification: ${pending}; required destinations: ${cfg.requiredDestinations.join(',') || 'none'})`);
        console.log(`Last successful run  : ${st.last_success ? `${st.last_success.backup_id} at ${st.last_success.finished_at_utc} (${ageH.toFixed(1)} h ago)` : 'never'}`);
        console.log(`Last run result      : ${st.last_run ? `${st.last_run.result} (${st.last_run.finished_at_utc})` : 'n/a'}`);
        console.log(`Free disk space      : ${fmtBytes(free)}`);
        console.log(`Failure records      : ${failedRecords}   Quarantined sets: ${quarantined}   Leftover tmp items: ${partials}`);
        console.log(problems.length ? `HEALTH: PROBLEM\n  - ${problems.join('\n  - ')}` : 'HEALTH: OK');
      }
      return problems.length ? 1 : 0;
    }

    case 'pending': {
      if (!values.destination) throw new UsageError('pending needs --destination NAME');
      store.markerPath(cfg, 'x', values.destination); // validates the name
      const out = [];
      for (const id of store.listSetIds(cfg)) {
        if (await store.isVerifiedAt(cfg, id, values.destination)) continue;
        const r = await validateSet(store.setDirOf(cfg, id), { deep: false, tmpBase: cfg.paths.tmp });
        if (r.valid) out.push({ id, dir: store.setDirOf(cfg, id), created_at_utc: r.manifest.created_at_utc });
        else log.warn(`Skipping invalid set ${id}: ${r.errors[0]}`);
      }
      if (values.json) console.log(JSON.stringify(out, null, 2));
      else for (const s of out) console.log(s.id);
      return 0;
    }

    case 'path': {
      if (!rest[0]) throw new UsageError('path needs <id>');
      const dir = store.setDirOf(cfg, rest[0]);
      if (!fs.existsSync(dir)) { log.error(`No such set: ${rest[0]}`); return 1; }
      console.log(dir);
      return 0;
    }

    case 'mark-transferred': {
      const id = rest[0];
      if (!id || !values.destination || !values['checksums-sha256']) throw new UsageError('mark-transferred needs <id> --destination NAME --checksums-sha256 HEX');
      store.ensureLayout(cfg);
      const release = acquireLock(cfg.paths.lock);
      try {
        const dir = store.setDirOf(cfg, id);
        const r = await validateSet(dir, { deep: false, tmpBase: cfg.paths.tmp });
        if (!r.valid) { log.error(`Set ${id} is not valid locally; refusing to mark it: ${r.errors[0]}`); return 1; }
        const local = await sha256File(path.join(dir, fmt.FILES.checksums));
        if (values['checksums-sha256'].toLowerCase() !== local) {
          log.error(`The SHA256SUMS digest reported for ${values.destination} (${values['checksums-sha256']}) does not match the local set (${local}). NOT marked as verified.`);
          return 1;
        }
        store.writeMarker(cfg, id, values.destination, { verified_at_utc: new Date().toISOString(), checksums_sha256: local, remote_ref: values['remote-ref'] || null });
        log.info(`Marked ${id} as verified at "${values.destination}".`);
        return 0;
      } finally { release(); }
    }

    case 'prune': {
      store.ensureLayout(cfg);
      const release = acquireLock(cfg.paths.lock);
      try {
        const r = await pruneStaging(cfg, { dryRun: Boolean(values['dry-run']) });
        log.info(`${values['dry-run'] ? 'Would delete' : 'Deleted'}: ${r.deleted.join(', ') || 'nothing'}; kept: ${r.kept.length}; waiting for external verification: ${r.pending.length}; invalid: ${r.invalid.length}`);
        return 0;
      } finally { release(); }
    }

    default:
      throw new UsageError(`Unknown command: ${command}`);
  }
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (err) => {
    runCleanups();
    if (err instanceof UsageError || err.code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION') {
      log.error(`${err.message}  (run with --help)`);
      process.exit(2);
    }
    log.error(err.code === 'LOCKED' ? err.message : `BACKUP FAILED: ${err.message}`);
    process.exit(err.code === 'LOCKED' ? 75 : 1);
  }
);
