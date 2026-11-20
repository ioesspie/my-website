#!/usr/bin/env node
'use strict';

/**
 * Oracle VM -> OCI Object Storage off-site backup uploader & cloud retention manager (Task 2A).
 *
 * Responsibilities:
 *  1. Load ONLY DB_PATH, UPLOADS_DIR, BACKUP_*, and OCI_* from --require-env-from / --env-from files
 *     (never reading application secrets from portfolio.env).
 *  2. Acquire dedicated transfer lock (BACKUP_DIR/transfer-oci.lock) via lib/lock.js (exit 75 if busy).
 *  3. Discover pending valid local sets for destination "oci" (oldest first; never reads tmp/, never deletes sets/).
 *  4. Upload each set to [OCI_PREFIX/]<id>/ in strict order:
 *       uploads.tar.gz -> portfolio.db -> manifest.json -> SHA256SUMS (LAST, atomic completion marker).
 *  5. Verify remote copy before marking transferred:
 *       - GET <id>/SHA256SUMS from OCI and verify its SHA-256 matches local SHA256SUMS
 *       - HEAD portfolio.db, uploads.tar.gz, manifest.json, and SHA256SUMS to verify size and Content-MD5
 *       - Record state/<id>.oci.json marker under backup.lock (with bounded retries on exit 75 lock contention)
 *  6. Apply cloud retention on OCI Object Storage (only when all uploads in the run succeeded):
 *       - Keep newest OCI_KEEP_SETS (default 5, min 1) complete sets (all 4 files present)
 *       - Delete older complete sets (deleting SHA256SUMS first)
 *       - Clean up abandoned incomplete remote prefixes older than OCI_INCOMPLETE_MAX_AGE_HOURS (default 24h)
 *  7. Write sanitized transfer summary to BACKUP_DIR/transfer-status.json.
 */

const fs = require('fs');
const path = require('path');
const { parseArgs } = require('node:util');
const log = require('./lib/log');
const fmt = require('./lib/format');
const store = require('./lib/store');
const { loadConfig } = require('./lib/config');
const { validateSet } = require('./lib/validate');
const { acquireLock } = require('./lib/lock');
const { sha256File, writeFileAtomic } = require('./lib/fsutil');
const {
  createOciClient,
  loadOciConfig,
  loadTransferEnvFiles,
  md5Base64,
  sha256Hex,
  redactSecrets
} = require('./lib/oci');

const DESTINATION = 'oci';
const UPLOAD_ORDER = Object.freeze([
  fmt.FILES.uploads,   // 1. uploads.tar.gz
  fmt.FILES.database,  // 2. portfolio.db
  fmt.FILES.manifest,  // 3. manifest.json
  fmt.FILES.checksums  // 4. SHA256SUMS (MUST BE LAST)
]);
const DELETE_ORDER = Object.freeze([
  fmt.FILES.checksums, // Delete completion marker first so interrupted delete is treated as incomplete
  fmt.FILES.manifest,
  fmt.FILES.database,
  fmt.FILES.uploads
]);

class UsageError extends Error {}

const USAGE = `
ioesspie OCI Object Storage backup transfer tool (Task 2A).

Usage:
  node scripts/backup/transfer-oci.js [run|status] [options]

Options:
  --require-env-from FILE   Required env file (repeatable; fails closed if missing/unreadable)
  --env-from FILE           Optional env file (repeatable; ignored if missing, fails closed if unreadable)
  --dry-run                 Inspect pending sets and remote retention without uploading or deleting
  --json                    Print machine-readable JSON output
  -h, --help                Show this help text

Only DB_PATH, UPLOADS_DIR, BACKUP_*, and OCI_* variables are read from env files.
Exit codes: 0 ok, 1 failure, 2 usage error, 75 another transfer/backup lock is active.
`;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function objectKeyFor(ociPrefix, backupId, fileName) {
  return ociPrefix ? `${ociPrefix}/${backupId}/${fileName}` : `${backupId}/${fileName}`;
}

function setPrefixFor(ociPrefix, backupId) {
  return ociPrefix ? `${ociPrefix}/${backupId}` : `${backupId}`;
}

function parseBackupIdTimestampMs(backupId) {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z-[0-9a-f]{8}$/.exec(backupId);
  if (!m) return null;
  return Date.UTC(
    Number(m[1]),
    Number(m[2]) - 1,
    Number(m[3]),
    Number(m[4]),
    Number(m[5]),
    Number(m[6])
  );
}

function transferStatusPath(cfg) {
  return path.join(cfg.backupDir, 'transfer-status.json');
}

function transferLockPath(cfg) {
  return path.join(cfg.backupDir, 'transfer-oci.lock');
}

function readTransferStatus(cfg) {
  try {
    return JSON.parse(fs.readFileSync(transferStatusPath(cfg), 'utf8'));
  } catch (e) {
    return {};
  }
}

function writeTransferStatus(cfg, ociCfg, patch) {
  const prev = readTransferStatus(cfg);
  const localSt = store.readStatus(cfg);
  const localIds = store.listSetIds(cfg);
  const next = {
    destination: DESTINATION,
    scope: 'offsite_transfer',
    updated_at_utc: new Date().toISOString(),
    target: {
      auth_mode: ociCfg.authMode,
      region: ociCfg.region,
      bucket: ociCfg.bucket,
      prefix: ociCfg.prefix,
      keep_sets: ociCfg.keepSets,
      incomplete_max_age_hours: ociCfg.incompleteMaxAgeHours
    },
    local_backup_status: {
      valid_sets_staged: localIds.length,
      last_local_success_id: (localSt.last_success && localSt.last_success.backup_id) || null,
      last_local_success_at_utc: (localSt.last_success && localSt.last_success.finished_at_utc) || null
    },
    last_success: prev.last_success || null,
    last_run: prev.last_run || null,
    ...patch
  };
  writeFileAtomic(transferStatusPath(cfg), JSON.stringify(next, null, 2) + '\n');
  return next;
}

/**
 * Discover valid staged sets in sets/ that do not yet have a verified state/<id>.oci.json marker.
 * Oldest sets are returned first.
 */
async function discoverPendingSets(cfg) {
  const pending = [];
  const invalid = [];
  for (const id of store.listSetIds(cfg)) {
    if (await store.isVerifiedAt(cfg, id, DESTINATION)) continue;
    const dir = store.setDirOf(cfg, id);
    const res = await validateSet(dir, { deep: false, tmpBase: cfg.paths.tmp });
    if (res.valid) {
      pending.push({
        id,
        dir,
        created_at_utc: res.manifest.created_at_utc
      });
    } else {
      invalid.push({ id, error: res.errors[0] || 'validation failed' });
      log.warn(`Skipping invalid local set ${id}: ${res.errors[0]}`);
    }
  }
  return { pending, invalid };
}

/**
 * Acquire backup.lock with bounded retries on LockError (exit 75 contention with backup.js create),
 * re-validate the local set and SHA256SUMS digest, and write state/<id>.oci.json.
 */
async function markTransferredWithRetry(cfg, ociCfg, { id, checksumsSha256, remoteRef }) {
  const attempts = Number.isInteger(ociCfg.lockRetryAttempts) ? ociCfg.lockRetryAttempts : 15;
  const delayMs = Number.isInteger(ociCfg.lockRetryDelayMs) ? ociCfg.lockRetryDelayMs : 500;

  let release = null;
  for (let attempt = 0; attempt <= attempts; attempt++) {
    try {
      release = acquireLock(cfg.paths.lock);
      break;
    } catch (err) {
      if (err && err.code === 'LOCKED' && attempt < attempts) {
        log.warn(`backup.lock is held by another process; retrying mark-transferred for ${id} (${attempt + 1}/${attempts})...`);
        await sleep(delayMs);
        continue;
      }
      throw err;
    }
  }

  try {
    const dir = store.setDirOf(cfg, id);
    const r = await validateSet(dir, { deep: false, tmpBase: cfg.paths.tmp });
    if (!r.valid) {
      throw new Error(`Set ${id} is no longer valid locally; refusing to mark transferred: ${r.errors[0]}`);
    }
    const localSha = await sha256File(path.join(dir, fmt.FILES.checksums));
    if (checksumsSha256.toLowerCase() !== localSha) {
      throw new Error(
        `Remote SHA256SUMS digest for ${id} (${checksumsSha256}) does not match local set (${localSha}); refusing to mark transferred`
      );
    }
    store.writeMarker(cfg, id, DESTINATION, {
      verified_at_utc: new Date().toISOString(),
      checksums_sha256: localSha,
      remote_ref: remoteRef
    });
    return { id, checksums_sha256: localSha, remote_ref: remoteRef };
  } finally {
    if (release) release();
  }
}

/**
 * Upload a single valid local set in strict order and verify remote integrity before marking transferred.
 */
async function uploadAndVerifySet(cfg, ociCfg, client, setInfo) {
  const { id, dir } = setInfo;
  const localMeta = {};

  // Read and hash local files upfront so we know exact sizes, MD5s, and SHA-256s.
  for (const fileName of UPLOAD_ORDER) {
    const filePath = path.join(dir, fileName);
    const buf = fs.readFileSync(filePath);
    localMeta[fileName] = {
      filePath,
      buf,
      size: buf.length,
      md5: md5Base64(buf),
      sha256: sha256Hex(buf),
      objectKey: objectKeyFor(ociCfg.prefix, id, fileName)
    };
  }

  // 1. Upload in strict order: uploads.tar.gz -> portfolio.db -> manifest.json -> SHA256SUMS (LAST)
  const uploadedOrder = [];
  for (const fileName of UPLOAD_ORDER) {
    const meta = localMeta[fileName];
    const contentType = fileName.endsWith('.json')
      ? 'application/json'
      : (fileName === fmt.FILES.checksums ? 'text/plain; charset=utf-8' : 'application/octet-stream');
    await client.putObject(meta.objectKey, meta.buf, {
      contentType,
      contentMd5: meta.md5
    });
    uploadedOrder.push(fileName);
  }

  // 2. Remote verification step A: Read back <id>/SHA256SUMS and confirm byte-identical SHA-256
  const remoteChecksumsObj = await client.getObject(localMeta[fmt.FILES.checksums].objectKey);
  const remoteChecksumsSha256 = sha256Hex(remoteChecksumsObj.body);
  const expectedChecksumsSha256 = localMeta[fmt.FILES.checksums].sha256;
  if (remoteChecksumsSha256 !== expectedChecksumsSha256) {
    throw new Error(
      `Remote verification failed for ${id}: downloaded SHA256SUMS digest (${remoteChecksumsSha256}) ` +
      `does not match local SHA256SUMS (${expectedChecksumsSha256})`
    );
  }

  // Also verify the text inside remote SHA256SUMS parses cleanly and matches local manifest/file hashes
  const parsedRemoteSums = fmt.parseChecksums(remoteChecksumsObj.body.toString('utf8'));
  for (const fileName of [fmt.FILES.database, fmt.FILES.uploads, fmt.FILES.manifest]) {
    if (parsedRemoteSums.get(fileName) !== localMeta[fileName].sha256) {
      throw new Error(
        `Remote verification failed for ${id}: remote SHA256SUMS entry for ${fileName} does not match local file SHA-256`
      );
    }
  }

  // 3. Remote verification step B: headObject on portfolio.db, uploads.tar.gz, manifest.json (and SHA256SUMS)
  for (const fileName of UPLOAD_ORDER) {
    const meta = localMeta[fileName];
    const head = await client.headObject(meta.objectKey);
    if (!head.exists) {
      throw new Error(`Remote verification failed for ${id}: remote object ${meta.objectKey} is missing`);
    }
    if (head.size !== meta.size) {
      throw new Error(
        `Remote verification failed for ${id}: remote size for ${fileName} (${head.size}) does not match local size (${meta.size})`
      );
    }
    if (!head.contentMd5 || head.contentMd5 !== meta.md5) {
      throw new Error(
        `Remote verification failed for ${id}: remote Content-MD5 for ${fileName} (${head.contentMd5 || 'missing'}) ` +
        `does not match local Content-MD5 (${meta.md5})`
      );
    }
  }

  // 4. Mark transferred in state/<id>.oci.json (handling backup.lock contention with bounded retries)
  const remoteRef = `oci://${ociCfg.namespace}/${ociCfg.bucket}/${setPrefixFor(ociCfg.prefix, id)}`;
  await markTransferredWithRetry(cfg, ociCfg, {
    id,
    checksumsSha256: remoteChecksumsSha256,
    remoteRef
  });

  log.info(
    `OCI UPLOAD VERIFIED id=${id} db=${localMeta[fmt.FILES.database].size}B ` +
    `uploads=${localMeta[fmt.FILES.uploads].size}B sha256sums=${remoteChecksumsSha256.slice(0, 16)}...`
  );

  return {
    id,
    uploadedOrder,
    checksums_sha256: remoteChecksumsSha256,
    remote_ref: remoteRef
  };
}

/**
 * List and classify remote prefixes under [OCI_PREFIX/] into complete sets vs incomplete prefixes.
 * A remote prefix is complete ONLY if all 4 required files (uploads.tar.gz, portfolio.db, manifest.json, SHA256SUMS) exist.
 */
async function inspectRemoteSets(client, ociCfg, { nowMs = Date.now() } = {}) {
  const basePrefix = ociCfg.prefix ? `${ociCfg.prefix}/` : '';
  const objects = await client.listObjects({ prefix: basePrefix });
  const byId = new Map();

  for (const obj of objects) {
    if (!obj || typeof obj.name !== 'string') continue;
    if (basePrefix && !obj.name.startsWith(basePrefix)) continue;
    const rel = obj.name.slice(basePrefix.length);
    const parts = rel.split('/');
    if (parts.length !== 2) continue;
    const [setId, fileName] = parts;
    if (!fmt.ID_RE.test(setId) || !fileName) continue;

    let entry = byId.get(setId);
    if (!entry) {
      entry = { id: setId, files: new Map(), objects: [] };
      byId.set(setId, entry);
    }
    entry.files.set(fileName, obj);
    entry.objects.push(obj);
  }

  const completeIds = [];
  const incompleteSets = [];
  const sortedIds = [...byId.keys()].sort();

  for (const id of sortedIds) {
    const entry = byId.get(id);
    const hasAllFour = UPLOAD_ORDER.every((f) => entry.files.has(f));
    if (hasAllFour) {
      completeIds.push(id);
    } else {
      // Determine age of incomplete prefix from latest object timestamp, falling back to backup ID timestamp
      let newestMs = null;
      for (const o of entry.objects) {
        const ts = o.timeModified || o.timeCreated;
        if (ts) {
          const parsed = Date.parse(ts);
          if (Number.isFinite(parsed) && (newestMs === null || parsed > newestMs)) {
            newestMs = parsed;
          }
        }
      }
      if (newestMs === null) {
        newestMs = parseBackupIdTimestampMs(id) || nowMs;
      }
      const ageHours = Math.max(0, (nowMs - newestMs) / 3600000);
      const expired = ociCfg.incompleteMaxAgeHours === 0
        ? true
        : ageHours > ociCfg.incompleteMaxAgeHours;

      incompleteSets.push({
        id,
        presentFiles: [...entry.files.keys()].sort(),
        missingFiles: UPLOAD_ORDER.filter((f) => !entry.files.has(f)),
        objectNames: entry.objects.map((o) => o.name),
        ageHours: Number(ageHours.toFixed(2)),
        expired
      });
    }
  }

  return { completeIds, incompleteSets, byId };
}

/**
 * Apply cloud retention and abandoned incomplete prefix cleanup.
 */
async function applyCloudRetention(client, ociCfg, { dryRun = false, nowMs = Date.now(), skipPrune = false } = {}) {
  const { completeIds, incompleteSets, byId } = await inspectRemoteSets(client, ociCfg, { nowMs });

  const prunedCompleteIds = [];
  const keptCompleteIds = [];
  const cleanedIncompleteIds = [];
  const keptIncompleteIds = [];

  // 1. Clean up abandoned incomplete prefixes past the grace window
  for (const inc of incompleteSets) {
    if (!inc.expired) {
      keptIncompleteIds.push(inc.id);
      continue;
    }
    if (!dryRun && !skipPrune) {
      for (const objName of inc.objectNames) {
        await client.deleteObject(objName, { ignoreNotFound: true });
      }
      log.info(`Cleaned abandoned incomplete remote prefix ${inc.id} (age ${inc.ageHours}h, missing: ${inc.missingFiles.join(', ')})`);
    }
    if (!skipPrune) {
      cleanedIncompleteIds.push(inc.id);
    } else {
      keptIncompleteIds.push(inc.id);
    }
  }

  // 2. Prune older complete remote sets beyond OCI_KEEP_SETS (never prune if skipPrune is true or <= keepSets)
  if (skipPrune || completeIds.length <= ociCfg.keepSets) {
    keptCompleteIds.push(...completeIds);
  } else {
    const deleteCount = Math.max(0, completeIds.length - ociCfg.keepSets);
    const toDelete = completeIds.slice(0, deleteCount);
    const toKeep = completeIds.slice(deleteCount);
    keptCompleteIds.push(...toKeep);

    for (const id of toDelete) {
      if (!dryRun) {
        const entry = byId.get(id);
        // Delete SHA256SUMS first so the set immediately ceases to be a complete set
        for (const fileName of DELETE_ORDER) {
          const key = objectKeyFor(ociCfg.prefix, id, fileName);
          await client.deleteObject(key, { ignoreNotFound: true });
        }
        // Delete any unexpected extra objects directly under <prefix>/<id>/
        if (entry) {
          for (const obj of entry.objects) {
            const base = path.posix.basename(obj.name);
            if (!DELETE_ORDER.includes(base)) {
              await client.deleteObject(obj.name, { ignoreNotFound: true });
            }
          }
        }
        log.info(`Pruned remote OCI backup set ${id} (keeping newest ${ociCfg.keepSets} complete sets)`);
      }
      prunedCompleteIds.push(id);
    }
  }

  return {
    completeRemoteSetsBefore: completeIds,
    keptCompleteIds,
    prunedCompleteIds,
    incompleteSets,
    cleanedIncompleteIds,
    keptIncompleteIds
  };
}

/**
 * Execute a full transfer + verification + cloud retention run.
 */
async function runTransferOci({ cfg, ociCfg, client, dryRun = false, nowMs = Date.now() } = {}) {
  store.ensureLayout(cfg);
  const releaseTransferLock = acquireLock(transferLockPath(cfg));
  const startedAtUtc = new Date().toISOString();

  try {
    const ociClient = client || createOciClient(ociCfg);
    const { pending, invalid } = await discoverPendingSets(cfg);

    if (dryRun) {
      const retention = await applyCloudRetention(ociClient, ociCfg, { dryRun: true, nowMs });
      return {
        dry_run: true,
        started_at_utc: startedAtUtc,
        finished_at_utc: new Date().toISOString(),
        pending_ids: pending.map((p) => p.id),
        uploaded_ids: [],
        verified_ids: [],
        would_upload_ids: pending.map((p) => p.id),
        remote_complete_ids: retention.keptCompleteIds,
        would_prune_remote_ids: retention.prunedCompleteIds,
        would_clean_incomplete_ids: retention.cleanedIncompleteIds,
        kept_incomplete_ids: retention.keptIncompleteIds,
        invalid_local_ids: invalid.map((x) => x.id)
      };
    }

    const uploadedIds = [];
    const verifiedIds = [];
    let uploadError = null;
    let failedId = null;

    for (const setInfo of pending) {
      try {
        await uploadAndVerifySet(cfg, ociCfg, ociClient, setInfo);
        uploadedIds.push(setInfo.id);
        verifiedIds.push(setInfo.id);
      } catch (err) {
        uploadError = err;
        failedId = setInfo.id;
        log.error(`OCI transfer failed for set ${setInfo.id}: ${redactSecrets(err.message)}`);
        break;
      }
    }

    // Cloud retention ONLY runs if all uploads in this run succeeded!
    let retention;
    if (!uploadError) {
      try {
        retention = await applyCloudRetention(ociClient, ociCfg, { dryRun: false, nowMs, skipPrune: false });
      } catch (retErr) {
        uploadError = retErr;
        log.error(`OCI cloud retention failed: ${redactSecrets(retErr.message)}`);
      }
    }

    if (!retention) {
      // Even if an upload failed, we record a non-destructive status summary without pruning anything
      let remoteCompleteCount = null;
      let remoteCompleteIds = [];
      try {
        const snap = await inspectRemoteSets(ociClient, ociCfg, { nowMs });
        remoteCompleteIds = snap.completeIds;
        remoteCompleteCount = snap.completeIds.length;
      } catch (e) {
        /* ignore secondary listing error on failure path */
      }
      const remainingPending = (await discoverPendingSets(cfg)).pending.map((p) => p.id);
      const finishedAtUtc = new Date().toISOString();
      const errMsg = redactSecrets(uploadError ? uploadError.message : 'unknown transfer failure');

      writeTransferStatus(cfg, ociCfg, {
        last_run: {
          result: 'failure',
          started_at_utc: startedAtUtc,
          finished_at_utc: finishedAtUtc,
          uploaded_ids: uploadedIds,
          verified_ids: verifiedIds,
          failed_id: failedId,
          pruned_remote_ids: [],
          cleaned_incomplete_ids: [],
          pending_remaining: remainingPending.length,
          remote_complete_sets: remoteCompleteCount,
          error: errMsg
        }
      });

      throw uploadError;
    }

    const remainingPending = (await discoverPendingSets(cfg)).pending.map((p) => p.id);
    const finishedAtUtc = new Date().toISOString();
    const lastVerifiedId = verifiedIds.length
      ? verifiedIds[verifiedIds.length - 1]
      : (retention.keptCompleteIds[retention.keptCompleteIds.length - 1] || null);

    const statusDoc = writeTransferStatus(cfg, ociCfg, {
      last_success: {
        finished_at_utc: finishedAtUtc,
        last_verified_backup_id: lastVerifiedId,
        uploaded_ids: uploadedIds,
        remote_complete_sets: retention.keptCompleteIds.length
      },
      last_run: {
        result: 'success',
        started_at_utc: startedAtUtc,
        finished_at_utc: finishedAtUtc,
        uploaded_ids: uploadedIds,
        verified_ids: verifiedIds,
        failed_id: null,
        pruned_remote_ids: retention.prunedCompleteIds,
        cleaned_incomplete_ids: retention.cleanedIncompleteIds,
        pending_remaining: remainingPending.length,
        remote_complete_sets: retention.keptCompleteIds.length,
        error: null
      }
    });

    return {
      dry_run: false,
      started_at_utc: startedAtUtc,
      finished_at_utc: finishedAtUtc,
      uploaded_ids: uploadedIds,
      verified_ids: verifiedIds,
      pruned_remote_ids: retention.prunedCompleteIds,
      cleaned_incomplete_ids: retention.cleanedIncompleteIds,
      kept_remote_ids: retention.keptCompleteIds,
      kept_incomplete_ids: retention.keptIncompleteIds,
      pending_remaining: remainingPending.length,
      invalid_local_ids: invalid.map((x) => x.id),
      status: statusDoc
    };
  } finally {
    releaseTransferLock();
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
    // Keep stdout strictly valid JSON when --json is requested (log.info writes to stdout).
    log.info = () => {};
  }

  const command = positionals[0] || 'run';
  if (!['run', 'status'].includes(command) || positionals.length > 1) {
    throw new UsageError(`Unknown command or unexpected arguments: ${positionals.join(' ')}`);
  }

  const inherited = loadTransferEnvFiles(values['require-env-from'] || [], process.env, { required: true });
  loadTransferEnvFiles(values['env-from'] || [], process.env, { required: false, inherited });
  const cfg = loadConfig(process.env);

  if (command === 'status') {
    store.ensureLayout(cfg);
    const st = readTransferStatus(cfg);
    if (values.json) {
      console.log(JSON.stringify(st, null, 2));
    } else if (!st.last_run) {
      console.log('No OCI transfer runs recorded yet.');
    } else {
      console.log(`Destination          : ${st.destination || 'oci'} (${st.target ? `${st.target.bucket}/${st.target.prefix || ''}` : 'n/a'})`);
      console.log(`Last transfer result : ${st.last_run.result} (${st.last_run.finished_at_utc})`);
      console.log(`Remote complete sets : ${st.last_run.remote_complete_sets ?? 'n/a'} (keep=${st.target ? st.target.keep_sets : 'n/a'})`);
      console.log(`Pending local sets   : ${st.last_run.pending_remaining ?? 'n/a'}`);
      if (st.last_run.error) console.log(`Last error           : ${st.last_run.error}`);
    }
    return st.last_run && st.last_run.result === 'success' ? 0 : 1;
  }

  const ociCfg = loadOciConfig(process.env);
  const result = await runTransferOci({
    cfg,
    ociCfg,
    dryRun: Boolean(values['dry-run'])
  });

  if (values.json) {
    console.log(JSON.stringify(result, null, 2));
  } else if (result.dry_run) {
    log.info(
      `OCI TRANSFER DRY-RUN would_upload=${result.would_upload_ids.length} ` +
      `would_prune=${result.would_prune_remote_ids.length} ` +
      `would_clean_incomplete=${result.would_clean_incomplete_ids.length}`
    );
  } else {
    log.info(
      `OCI TRANSFER OK uploaded=${result.uploaded_ids.length} ` +
      `pruned=${result.pruned_remote_ids.length} ` +
      `cleaned_incomplete=${result.cleaned_incomplete_ids.length} ` +
      `remote_sets=${result.kept_remote_ids.length}`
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
      log.error(err && err.code === 'LOCKED' ? msg : `OCI TRANSFER FAILED: ${msg}`);
      process.exit(err && err.code === 'LOCKED' ? 75 : 1);
    }
  );
}

module.exports = {
  runTransferOci,
  discoverPendingSets,
  uploadAndVerifySet,
  markTransferredWithRetry,
  inspectRemoteSets,
  applyCloudRetention,
  readTransferStatus,
  writeTransferStatus,
  transferStatusPath,
  transferLockPath,
  objectKeyFor,
  setPrefixFor,
  UPLOAD_ORDER,
  DELETE_ORDER
};
