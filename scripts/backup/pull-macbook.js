#!/usr/bin/env node
'use strict';

/**
 * OCI Object Storage -> MacBook off-site backup pull & local retention manager (Task 2B).
 *
 * Strictly READ-ONLY against OCI (listObjects / headObject / getObject only; NEVER calls
 * putObject or deleteObject). Uses OCI_AUTH_MODE=api_key (read-only IAM user).
 *
 * Responsibilities:
 *  1. Load ONLY OCI_* and MACBOOK_* keys from --require-env-from / --env-from files
 *     (never reading application secrets from .env).
 *  2. Validate MACBOOK_BACKUP_DIR: required, absolute, outside this repository, and
 *     never pointing into /var/lib/ioesspie, /var/backups/ioesspie, or /etc/ioesspie.
 *  3. Enforce restrictive permissions (0700 dirs, 0600 files).
 *  4. Acquire MACBOOK_BACKUP_DIR/pull-macbook.lock via lib/lock.js (exit 75 if busy).
 *  5. Clean stale tmp/*.partial and tmp/*.deleting leftovers at start of run.
 *  6. List remote OCI objects under OCI_PREFIX and identify COMPLETE remote sets only
 *     (all 4 files present: uploads.tar.gz, portfolio.db, manifest.json, SHA256SUMS).
 *  7. Skip sets already present in MACBOOK_BACKUP_DIR/sets/<id>/ (with SHA256SUMS).
 *  8. Check free disk space (MACBOOK_BACKUP_MIN_FREE_MB, default 1024) before each download.
 *  9. Download missing sets oldest-first into tmp/<id>.partial/, verify SHA256SUMS and
 *     run validateSet(partialDir, { deep: true, tmpBase: os.tmpdir() }), then atomically
 *     rename tmp/<id>.partial -> sets/<id>. On failure, remove .partial without touching
 *     existing valid sets.
 * 10. Apply MacBook local retention (MACBOOK_KEEP_SETS=5, min 1) ONLY if no download failed
 *     in this run. Never delete the last remaining valid set.
 * 11. Write sanitized MACBOOK_BACKUP_DIR/pull-status.json.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { parseArgs } = require('node:util');
const log = require('./lib/log');
const fmt = require('./lib/format');
const { parseEnvFile, REPO_ROOT } = require('./lib/config');
const { validateSet } = require('./lib/validate');
const { acquireLock } = require('./lib/lock');
const {
  fsyncPath,
  mkdirp,
  writeFileAtomic,
  rmrf,
  isInside,
  resolveReal,
  freeBytes
} = require('./lib/fsutil');
const {
  createOciClient,
  loadOciConfig,
  md5Base64,
  redactSecrets
} = require('./lib/oci');
const {
  inspectRemoteSets,
  objectKeyFor,
  UPLOAD_ORDER
} = require('./transfer-oci');

const PRODUCTION_PATHS = ['/var/lib/ioesspie', '/var/backups/ioesspie', '/etc/ioesspie'];
const DEFAULT_KEEP_SETS = 5;
const DEFAULT_MIN_FREE_MB = 1024;
const DEFAULT_FAILED_RECORDS_KEEP = 30;

// Only allow OCI_* and MACBOOK_* keys from env files; never read app secrets (.env).
const MACBOOK_ENV_KEY_ALLOWED = (k) => k.startsWith('OCI_') || k.startsWith('MACBOOK_');

class UsageError extends Error {}

const USAGE = `
ioesspie OCI Object Storage -> MacBook backup pull tool (Task 2B, read-only on OCI).

Usage:
  node scripts/backup/pull-macbook.js [sync|list|status] [options]

Commands:
  sync                      Pull missing complete remote sets, --deep validate, and prune (default)
  list                      List locally stored backup sets in MACBOOK_BACKUP_DIR/sets/
  status                    Show last pull status from MACBOOK_BACKUP_DIR/pull-status.json

Options:
  --require-env-from FILE   Required env file (repeatable; fails closed if missing/unreadable)
  --env-from FILE           Optional env file (repeatable; ignored if missing, fails closed if unreadable)
  --dry-run                 Inspect remote sets and local retention without downloading or deleting
  --json                    Print machine-readable JSON output
  -h, --help                Show this help text

Only OCI_* and MACBOOK_* variables are read from env files.
Exit codes: 0 ok, 1 failure, 2 usage error, 75 another pull is active.
`;

function intOption(val, name, def, min = 0) {
  if (val === undefined || val === null || val === '') return def;
  const n = Number(val);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < min) {
    throw new Error(`${name} must be an integer >= ${min} (got "${val}")`);
  }
  return n;
}

/**
 * Load ONLY OCI_* and MACBOOK_* keys from env files.
 * Precedence: real process environment > later file > earlier file.
 */
function loadMacbookEnvFiles(files, env = process.env, { required = false, inherited } = {}) {
  const keep = inherited || new Set(Object.keys(env).filter((k) => env[k] !== undefined));
  for (const file of files) {
    let text;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch (e) {
      if (e.code === 'ENOENT' && !required) continue;
      throw new Error(`Cannot read env file ${file} (${e.code}). Check that the file exists and is readable by this user.`);
    }
    const parsed = parseEnvFile(text);
    for (const [k, v] of Object.entries(parsed)) {
      if (MACBOOK_ENV_KEY_ALLOWED(k) && !keep.has(k)) env[k] = v;
    }
  }
  return keep;
}

/**
 * Parse and validate MacBook local backup directory & retention configuration.
 */
function loadMacbookConfig(env = process.env) {
  const rawDir = (env.MACBOOK_BACKUP_DIR || '').trim();
  if (!rawDir) {
    throw new Error('MACBOOK_BACKUP_DIR is required (must be an absolute path outside this repository)');
  }
  if (!path.isAbsolute(rawDir)) {
    throw new Error(`MACBOOK_BACKUP_DIR must be an absolute path (got "${rawDir}")`);
  }

  const backupDir = path.resolve(rawDir);
  const realBackup = resolveReal(backupDir);
  const realRepo = resolveReal(REPO_ROOT);

  if (isInside(realBackup, realRepo)) {
    throw new Error(`MACBOOK_BACKUP_DIR (${backupDir}) must be outside this repository (${REPO_ROOT})`);
  }
  for (const prodPath of PRODUCTION_PATHS) {
    const realProd = resolveReal(prodPath);
    if (isInside(realBackup, realProd)) {
      throw new Error(`MACBOOK_BACKUP_DIR (${backupDir}) must not point into production path ${prodPath}`);
    }
  }

  const keepSets = intOption(env.MACBOOK_KEEP_SETS, 'MACBOOK_KEEP_SETS', DEFAULT_KEEP_SETS, 1);
  const minFreeMb = intOption(env.MACBOOK_BACKUP_MIN_FREE_MB, 'MACBOOK_BACKUP_MIN_FREE_MB', DEFAULT_MIN_FREE_MB, 0);

  return {
    backupDir,
    keepSets,
    minFreeMb,
    minFreeBytes: minFreeMb * 1024 * 1024,
    failedRecordsKeep: DEFAULT_FAILED_RECORDS_KEEP,
    paths: {
      sets: path.join(backupDir, 'sets'),
      tmp: path.join(backupDir, 'tmp'),
      failed: path.join(backupDir, 'failed'),
      lock: path.join(backupDir, 'pull-macbook.lock'),
      status: path.join(backupDir, 'pull-status.json')
    }
  };
}

/**
 * Parse and validate OCI configuration for MacBook pull (strictly api_key read-only mode).
 */
function loadMacbookOciConfig(env = process.env) {
  const rawMode = (env.OCI_AUTH_MODE || 'api_key').trim();
  if (rawMode !== 'api_key') {
    throw new Error(`MacBook pull requires OCI_AUTH_MODE=api_key (read-only IAM user); got "${rawMode}"`);
  }
  return loadOciConfig({ ...env, OCI_AUTH_MODE: 'api_key' });
}

/**
 * Wrap an OCI client to guarantee strictly read-only operations (listObjects, headObject, getObject).
 */
function makeReadOnlyOciClient(client) {
  return Object.freeze({
    listObjects: (...args) => client.listObjects(...args),
    headObject: (...args) => client.headObject(...args),
    getObject: (...args) => client.getObject(...args)
  });
}

function ensureMacbookLayout(macCfg) {
  const dirs = [
    macCfg.backupDir,
    macCfg.paths.sets,
    macCfg.paths.tmp,
    macCfg.paths.failed
  ];
  for (const d of dirs) {
    mkdirp(d, 0o700);
    try {
      fs.chmodSync(d, 0o700);
    } catch (e) { /* best effort on non-POSIX */ }
  }
}

function cleanMacbookTmp(macCfg) {
  if (!fs.existsSync(macCfg.paths.tmp)) return [];
  const removed = [];
  for (const name of fs.readdirSync(macCfg.paths.tmp)) {
    if (name.endsWith('.partial') || name.endsWith('.deleting')) {
      rmrf(path.join(macCfg.paths.tmp, name));
      removed.push(name);
    }
  }
  return removed;
}

function listLocalSetIds(macCfg) {
  if (!fs.existsSync(macCfg.paths.sets)) return [];
  return fs
    .readdirSync(macCfg.paths.sets, { withFileTypes: true })
    .filter((ent) => ent.isDirectory() && fmt.ID_RE.test(ent.name))
    .map((ent) => ent.name)
    .sort();
}

function hasLocalSet(macCfg, id) {
  const setDir = path.join(macCfg.paths.sets, id);
  const sumsPath = path.join(setDir, fmt.FILES.checksums);
  try {
    return fs.statSync(setDir).isDirectory() && fs.statSync(sumsPath).isFile();
  } catch (e) {
    return false;
  }
}

function readPullStatus(macCfg) {
  try {
    return JSON.parse(fs.readFileSync(macCfg.paths.status, 'utf8'));
  } catch (e) {
    return {};
  }
}

function writePullStatus(macCfg, ociCfg, patch) {
  const prev = readPullStatus(macCfg);
  const localIds = listLocalSetIds(macCfg);
  const next = {
    source: 'oci',
    scope: 'macbook_pull',
    updated_at_utc: new Date().toISOString(),
    target: {
      auth_mode: ociCfg ? ociCfg.authMode : (prev.target && prev.target.auth_mode) || 'api_key',
      region: ociCfg ? ociCfg.region : (prev.target && prev.target.region) || null,
      bucket: ociCfg ? ociCfg.bucket : (prev.target && prev.target.bucket) || null,
      prefix: ociCfg ? ociCfg.prefix : (prev.target && prev.target.prefix) || null,
      keep_sets: macCfg.keepSets,
      min_free_mb: macCfg.minFreeMb
    },
    local_sets_count: localIds.length,
    local_set_ids: localIds,
    last_success: prev.last_success || null,
    last_run: prev.last_run || null,
    ...patch
  };
  writeFileAtomic(macCfg.paths.status, JSON.stringify(next, null, 2) + '\n', 0o600);
  return next;
}

function recordFailure(macCfg, { id, error }) {
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const safeId = id || 'run';
  const file = path.join(macCfg.paths.failed, `${ts}-${safeId}.json`);
  const doc = {
    recorded_at_utc: new Date().toISOString(),
    backup_id: id || null,
    error: redactSecrets(error)
  };
  writeFileAtomic(file, JSON.stringify(doc, null, 2) + '\n', 0o600);

  // Keep only the newest failedRecordsKeep failure records
  const files = fs.readdirSync(macCfg.paths.failed).filter((f) => f.endsWith('.json')).sort();
  while (files.length > macCfg.failedRecordsKeep) {
    const oldest = files.shift();
    try { fs.unlinkSync(path.join(macCfg.paths.failed, oldest)); } catch (e) { /* ignore */ }
  }
}

function writeBufferFile(filePath, buf, mode = 0o600) {
  const fd = fs.openSync(filePath, 'w', mode);
  try {
    fs.writeFileSync(fd, buf);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try { fs.chmodSync(filePath, mode); } catch (e) { /* best effort */ }
}

/**
 * Download a single complete remote set into tmp/<id>.partial/, run --deep validation,
 * and atomically rename to sets/<id>/. Cleans up .partial on any failure.
 */
async function downloadAndVerifySet(macCfg, ociCfg, client, remoteEntry) {
  const id = remoteEntry.id;
  const setBytes = remoteEntry.objects.reduce((sum, o) => sum + (Number(o.size) || 0), 0);
  // Reserve enough space for the downloaded set + deep extraction scratch margin + configured reserve
  const neededBytes = setBytes + macCfg.minFreeBytes;
  const availBytes = freeBytes(macCfg.backupDir);
  if (availBytes < neededBytes) {
    throw new Error(
      `Insufficient free disk space for set ${id}: available ${Math.floor(availBytes / (1024 * 1024))} MB, ` +
      `need at least ${Math.ceil(neededBytes / (1024 * 1024))} MB (MACBOOK_BACKUP_MIN_FREE_MB=${macCfg.minFreeMb})`
    );
  }

  const partialDir = path.join(macCfg.paths.tmp, `${id}.partial`);
  const finalDir = path.join(macCfg.paths.sets, id);

  rmrf(partialDir);
  mkdirp(partialDir, 0o700);
  try { fs.chmodSync(partialDir, 0o700); } catch (e) { /* best effort */ }

  try {
    for (const fileName of UPLOAD_ORDER) {
      const key = objectKeyFor(ociCfg.prefix, id, fileName);
      const obj = await client.getObject(key);
      if (Number.isFinite(obj.contentLength) && obj.body.length !== obj.contentLength) {
        throw new Error(
          `Truncated download for ${id}/${fileName}: received ${obj.body.length} bytes, expected ${obj.contentLength}`
        );
      }
      if (obj.contentMd5) {
        const actualMd5 = md5Base64(obj.body);
        if (actualMd5 !== obj.contentMd5) {
          throw new Error(
            `Content-MD5 mismatch downloading ${id}/${fileName}: expected ${obj.contentMd5}, got ${actualMd5}`
          );
        }
      }
      writeBufferFile(path.join(partialDir, fileName), obj.body, 0o600);
    }

    // Verify SHA256SUMS + full --deep validation (extracts uploads.tar.gz to os.tmpdir() and hashes every file)
    const validation = await validateSet(partialDir, { deep: true, tmpBase: os.tmpdir() });
    if (!validation.valid) {
      throw new Error(`Validation failed for downloaded set ${id}: ${validation.errors.join('; ')}`);
    }

    fsyncPath(partialDir);
    fs.renameSync(partialDir, finalDir);
    fsyncPath(macCfg.paths.sets);

    log.info(
      `MACBOOK PULL VERIFIED id=${id} db=${validation.manifest.database.size}B ` +
      `uploads=${validation.manifest.uploads.size}B files=${validation.manifest.uploads.file_count}`
    );

    return {
      id,
      manifest: validation.manifest,
      warnings: validation.warnings
    };
  } catch (err) {
    rmrf(partialDir);
    throw err;
  }
}

/**
 * Prune older local sets in MACBOOK_BACKUP_DIR/sets/, keeping the newest MACBOOK_KEEP_SETS
 * valid sets. Never deletes the last remaining valid set.
 */
async function pruneMacbookSets(macCfg, { dryRun = false } = {}) {
  const ids = listLocalSetIds(macCfg); // oldest first
  const protectedIds = [];
  const invalidIds = [];

  for (const id of [...ids].reverse()) {
    if (protectedIds.length >= macCfg.keepSets) break;
    const res = await validateSet(path.join(macCfg.paths.sets, id), { deep: false, tmpBase: os.tmpdir() });
    if (res.valid) {
      protectedIds.push(id);
    } else {
      invalidIds.push(id);
      log.warn(`Local set ${id} fails validation and is not counted toward retention: ${res.errors[0]}`);
    }
  }

  const kept = [];
  const deleted = [];

  // Safety: if no valid sets exist, delete nothing.
  if (protectedIds.length === 0) {
    if (ids.length) log.warn('MacBook prune skipped: no local set currently passes validation, so nothing is deleted.');
    return { kept: [...ids], deleted, invalid: invalidIds };
  }

  const oldestProtected = protectedIds[protectedIds.length - 1];

  for (const id of ids) {
    if (protectedIds.includes(id) || invalidIds.includes(id) || id > oldestProtected) {
      kept.push(id);
      continue;
    }
    // Never delete the last remaining valid set (protectedIds.length >= 1 guarantees at least one stays)
    if (!dryRun) {
      const trash = path.join(macCfg.paths.tmp, `${id}.deleting`);
      fs.renameSync(path.join(macCfg.paths.sets, id), trash);
      rmrf(trash);
      log.info(`Pruned local MacBook backup set ${id} (keeping newest ${macCfg.keepSets} valid sets)`);
    }
    deleted.push(id);
  }

  return { kept, deleted, invalid: invalidIds };
}

/**
 * Execute a full MacBook pull + deep verification + local retention run.
 */
async function runPullMacbook({ macCfg, ociCfg, client, dryRun = false } = {}) {
  ensureMacbookLayout(macCfg);
  const releaseLock = acquireLock(macCfg.paths.lock);
  const startedAtUtc = new Date().toISOString();

  try {
    const cleanedTmp = dryRun ? [] : cleanMacbookTmp(macCfg);
    const rawClient = client || createOciClient(ociCfg);
    const roClient = makeReadOnlyOciClient(rawClient);

    const { completeIds, incompleteSets, byId } = await inspectRemoteSets(roClient, ociCfg);
    // Only consider the newest MACBOOK_KEEP_SETS complete remote sets (oldest-first among those)
    // so we never waste bandwidth downloading or re-downloading sets older than local retention.
    const targetRemoteIds = completeIds.slice(-macCfg.keepSets);
    const skippedExistingIds = [];
    const missingIds = [];

    for (const id of targetRemoteIds) {
      if (hasLocalSet(macCfg, id)) {
        skippedExistingIds.push(id);
      } else {
        missingIds.push(id);
      }
    }

    if (dryRun) {
      // Simulate retention if all missing sets were downloaded
      const projectedIds = [...new Set([...listLocalSetIds(macCfg), ...missingIds])].sort();
      const wouldPrune = projectedIds.length > macCfg.keepSets
        ? projectedIds.slice(0, projectedIds.length - macCfg.keepSets)
        : [];
      return {
        dry_run: true,
        started_at_utc: startedAtUtc,
        finished_at_utc: new Date().toISOString(),
        remote_complete_ids: completeIds,
        ignored_incomplete_ids: incompleteSets.map((x) => x.id),
        skipped_existing_ids: skippedExistingIds,
        would_download_ids: missingIds,
        would_prune_local_ids: wouldPrune
      };
    }

    const downloadedIds = [];
    let pullError = null;
    let failedId = null;

    for (const id of missingIds) {
      try {
        await downloadAndVerifySet(macCfg, ociCfg, roClient, byId.get(id));
        downloadedIds.push(id);
      } catch (err) {
        pullError = err;
        failedId = id;
        const msg = redactSecrets(err && err.message ? err.message : String(err));
        log.error(`MacBook pull failed for set ${id}: ${msg}`);
        recordFailure(macCfg, { id, error: msg });
        break;
      }
    }

    if (pullError) {
      const finishedAtUtc = new Date().toISOString();
      const errMsg = redactSecrets(pullError.message || String(pullError));
      writePullStatus(macCfg, ociCfg, {
        last_run: {
          result: 'failure',
          started_at_utc: startedAtUtc,
          finished_at_utc: finishedAtUtc,
          cleaned_stale_tmp: cleanedTmp,
          remote_complete_sets: completeIds.length,
          ignored_incomplete_ids: incompleteSets.map((x) => x.id),
          skipped_existing_ids: skippedExistingIds,
          downloaded_ids: downloadedIds,
          failed_id: failedId,
          pruned_local_ids: [],
          error: errMsg
        }
      });
      throw pullError;
    }

    // Apply MacBook local retention ONLY when no download failed in this run
    const retention = await pruneMacbookSets(macCfg, { dryRun: false });
    const finishedAtUtc = new Date().toISOString();
    const localIdsAfter = listLocalSetIds(macCfg);
    const newestLocalId = localIdsAfter.length ? localIdsAfter[localIdsAfter.length - 1] : null;

    const statusDoc = writePullStatus(macCfg, ociCfg, {
      last_success: {
        finished_at_utc: finishedAtUtc,
        newest_local_backup_id: newestLocalId,
        downloaded_ids: downloadedIds,
        local_sets_count: localIdsAfter.length
      },
      last_run: {
        result: 'success',
        started_at_utc: startedAtUtc,
        finished_at_utc: finishedAtUtc,
        cleaned_stale_tmp: cleanedTmp,
        remote_complete_sets: completeIds.length,
        ignored_incomplete_ids: incompleteSets.map((x) => x.id),
        skipped_existing_ids: skippedExistingIds,
        downloaded_ids: downloadedIds,
        failed_id: null,
        pruned_local_ids: retention.deleted,
        error: null
      }
    });

    return {
      dry_run: false,
      started_at_utc: startedAtUtc,
      finished_at_utc: finishedAtUtc,
      cleaned_stale_tmp: cleanedTmp,
      remote_complete_ids: completeIds,
      ignored_incomplete_ids: incompleteSets.map((x) => x.id),
      skipped_existing_ids: skippedExistingIds,
      downloaded_ids: downloadedIds,
      pruned_local_ids: retention.deleted,
      kept_local_ids: localIdsAfter,
      status: statusDoc
    };
  } finally {
    releaseLock();
  }
}

async function main(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      'env-from': { type: 'string', multiple: true },
      'require-env-from': { type: 'string', multiple: true },
      'dry-run': { type: 'boolean' },
      json: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' }
    }
  });

  if (values.help) {
    console.log(USAGE);
    return 0;
  }

  if (values.json) {
    log.info = () => {};
  }

  const command = positionals[0] || 'sync';
  if (!['sync', 'run', 'list', 'status'].includes(command) || positionals.length > 1) {
    throw new UsageError(`Unknown command or unexpected arguments: ${positionals.join(' ')}`);
  }

  const inherited = loadMacbookEnvFiles(values['require-env-from'] || [], process.env, { required: true });
  loadMacbookEnvFiles(values['env-from'] || [], process.env, { required: false, inherited });
  const macCfg = loadMacbookConfig(process.env);

  if (command === 'list') {
    ensureMacbookLayout(macCfg);
    const ids = listLocalSetIds(macCfg);
    const items = ids.map((id) => {
      const dir = path.join(macCfg.paths.sets, id);
      let manifest = null;
      try { manifest = fmt.readManifest(dir); } catch (e) { /* ignore */ }
      return {
        id,
        dir,
        created_at_utc: manifest ? manifest.created_at_utc : null,
        database_bytes: manifest && manifest.database ? manifest.database.size : null,
        uploads_bytes: manifest && manifest.uploads ? manifest.uploads.size : null,
        uploads_files: manifest && manifest.uploads ? manifest.uploads.file_count : null
      };
    });
    if (values.json) {
      console.log(JSON.stringify({ backup_dir: macCfg.backupDir, sets: items }, null, 2));
    } else if (items.length === 0) {
      console.log(`No backup sets stored in ${macCfg.paths.sets}`);
    } else {
      for (const it of items) {
        console.log(`${it.id}  created=${it.created_at_utc || 'unknown'}  db=${it.database_bytes ?? '?'}B  uploads=${it.uploads_bytes ?? '?'}B (${it.uploads_files ?? '?'} files)`);
      }
    }
    return 0;
  }

  if (command === 'status') {
    ensureMacbookLayout(macCfg);
    const st = readPullStatus(macCfg);
    const localIds = listLocalSetIds(macCfg);
    if (values.json) {
      console.log(JSON.stringify({ ...st, local_sets_count: localIds.length, local_set_ids: localIds }, null, 2));
    } else if (!st.last_run) {
      console.log('No MacBook OCI pull runs recorded yet.');
      console.log(`Local sets stored    : ${localIds.length} (keep=${macCfg.keepSets})`);
    } else {
      const targetStr = st.target && st.target.bucket
        ? `${st.target.bucket}/${st.target.prefix || ''}`
        : 'n/a';
      console.log(`Source               : OCI (${targetStr})`);
      console.log(`Last pull result     : ${st.last_run.result} (${st.last_run.finished_at_utc})`);
      console.log(`Local sets stored    : ${localIds.length} (keep=${macCfg.keepSets})`);
      console.log(`Remote complete sets : ${st.last_run.remote_complete_sets ?? 'n/a'}`);
      if (st.last_run.error) console.log(`Last error           : ${st.last_run.error}`);
    }
    return st.last_run && st.last_run.result === 'success' ? 0 : 1;
  }

  const ociCfg = loadMacbookOciConfig(process.env);
  const result = await runPullMacbook({
    macCfg,
    ociCfg,
    dryRun: Boolean(values['dry-run'])
  });

  if (values.json) {
    console.log(JSON.stringify(result, null, 2));
  } else if (result.dry_run) {
    log.info(
      `MACBOOK PULL DRY-RUN would_download=${result.would_download_ids.length} ` +
      `skipped_existing=${result.skipped_existing_ids.length} ` +
      `ignored_incomplete=${result.ignored_incomplete_ids.length} ` +
      `would_prune=${result.would_prune_local_ids.length}`
    );
  } else {
    log.info(
      `MACBOOK PULL OK downloaded=${result.downloaded_ids.length} ` +
      `skipped=${result.skipped_existing_ids.length} ` +
      `pruned=${result.pruned_local_ids.length} ` +
      `local_sets=${result.kept_local_ids.length}`
    );
  }
  return 0;
}

if (require.main === module) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err) => {
      if (err instanceof UsageError || (err && err.code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION')) {
        log.error(`${redactSecrets(err.message)}  (run with --help)`);
        process.exit(2);
      }
      const msg = redactSecrets(err && err.message ? err.message : String(err));
      log.error(err && err.code === 'LOCKED' ? msg : `MACBOOK PULL FAILED: ${msg}`);
      process.exit(err && err.code === 'LOCKED' ? 75 : 1);
    }
  );
}

module.exports = {
  loadMacbookEnvFiles,
  loadMacbookConfig,
  loadMacbookOciConfig,
  makeReadOnlyOciClient,
  ensureMacbookLayout,
  cleanMacbookTmp,
  listLocalSetIds,
  hasLocalSet,
  readPullStatus,
  writePullStatus,
  downloadAndVerifySet,
  pruneMacbookSets,
  runPullMacbook
};
