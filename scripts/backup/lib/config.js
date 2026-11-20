'use strict';

const fs = require('fs');
const path = require('path');
const log = require('./log');
const { isInside, resolveReal } = require('./fsutil');

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');

// Only these keys are ever read from an --env-from. Everything else in the production
// environment file (SESSION_SECRET, API keys, ...) is deliberately ignored and never logged.
const ENV_KEY_ALLOWED = (k) => k === 'DB_PATH' || k === 'UPLOADS_DIR' || k.startsWith('BACKUP_');

function parseEnvFile(text) {
  const out = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const m = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!m) continue;
    let value = m[2].trim();
    const quoted = value.match(/^"([^"]*)"(?:\s+#.*)?$/) || value.match(/^'([^']*)'(?:\s+#.*)?$/);
    if (quoted) {
      value = quoted[1];
    } else {
      value = value.replace(/(?:^|\s+)#.*$/, '');
    }
    out[m[1]] = value;
  }
  return out;
}

/**
 * Fill in allowed keys that were not already present in the real environment.
 * Precedence matches systemd EnvironmentFile=: real environment > later file > earlier file > default.
 */
function loadEnvFiles(files, env = process.env, { required = false, inherited } = {}) {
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
      if (ENV_KEY_ALLOWED(k) && !keep.has(k)) env[k] = v;
    }
  }
  return keep;
}

function intEnv(env, key, def, min = 0) {
  if (env[key] === undefined || env[key] === '') return def;
  const n = Number(env[key]);
  if (!Number.isFinite(n) || n < min) throw new Error(`${key} must be a number >= ${min} (got "${env[key]}")`);
  return n;
}

function loadConfig(env = process.env) {
  const resolveFromRepo = (p) => (path.isAbsolute(p) ? path.resolve(p) : path.resolve(REPO_ROOT, p));
  // Same defaults and same variable names as server/db.js and server/routes/upload.js
  const dbPath = env.DB_PATH ? resolveFromRepo(env.DB_PATH) : path.join(REPO_ROOT, 'data', 'portfolio.db');
  const uploadsDir = env.UPLOADS_DIR ? resolveFromRepo(env.UPLOADS_DIR) : path.join(REPO_ROOT, 'uploads');
  const backupDir = resolveFromRepo(env.BACKUP_DIR || '/var/backups/ioesspie');

  const required = (env.BACKUP_REQUIRED_DESTINATIONS === undefined ? 'oci' : env.BACKUP_REQUIRED_DESTINATIONS)
    .split(',').map((s) => s.trim()).filter((s) => s && s !== 'none');
  for (const d of required) {
    if (!/^[a-z0-9_-]{1,32}$/.test(d)) throw new Error(`Invalid destination name "${d}" in BACKUP_REQUIRED_DESTINATIONS`);
  }

  const cfg = {
    dbPath,
    uploadsDir,
    backupDir,
    requiredDestinations: required,
    keepNewest: intEnv(env, 'BACKUP_LOCAL_KEEP', 2, 1),
    minFreeBytes: intEnv(env, 'BACKUP_MIN_FREE_MB', 2048, 0) * 1024 * 1024,
    maxAgeHours: intEnv(env, 'BACKUP_MAX_AGE_HOURS', 30, 1),
    failedRecordsKeep: intEnv(env, 'BACKUP_FAILED_RECORDS_KEEP', 30, 1),
    pendingWarnCount: intEnv(env, 'BACKUP_PENDING_WARN', 7, 1),
    paths: {
      sets: path.join(backupDir, 'sets'),
      tmp: path.join(backupDir, 'tmp'),
      failed: path.join(backupDir, 'failed'),
      quarantine: path.join(backupDir, 'quarantine'),
      state: path.join(backupDir, 'state'),
      lock: path.join(backupDir, 'backup.lock'),
      status: path.join(backupDir, 'status.json')
    }
  };

  // --- Safety: the backup area must be private and must never overlap live data or public files ---
  const realBackup = resolveReal(backupDir);
  const realUploads = resolveReal(uploadsDir);
  const realDbDir = resolveReal(path.dirname(dbPath));
  const realPublic = resolveReal(path.join(REPO_ROOT, 'public'));
  const realRepo = resolveReal(REPO_ROOT);
  if (isInside(realBackup, realUploads)) throw new Error(`BACKUP_DIR (${backupDir}) must not be inside the uploads directory`);
  if (isInside(realUploads, realBackup)) throw new Error(`The uploads directory must not be inside BACKUP_DIR (${backupDir})`);
  if (realBackup === realDbDir) throw new Error('BACKUP_DIR must not be the same directory as the database');
  if (isInside(realBackup, realPublic)) throw new Error('BACKUP_DIR must not be inside the publicly served "public" directory');
  if (isInside(realBackup, realRepo) && env.BACKUP_ALLOW_INSIDE_APP !== '1') {
    throw new Error('BACKUP_DIR must be outside the application directory (set BACKUP_ALLOW_INSIDE_APP=1 only for local development)');
  }
  return cfg;
}

module.exports = { loadConfig, loadEnvFiles, parseEnvFile, REPO_ROOT };
