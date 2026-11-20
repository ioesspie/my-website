#!/usr/bin/env node
'use strict';

/**
 * Local-development launcher for the backup tool (used by `npm run backup*`).
 *
 * It does NOT contain any backup logic. It only makes sure the tool is never started on a developer machine
 * with silent defaults, then runs scripts/backup/backup.js unchanged:
 *
 *   1. <repo>/.env.backup.local must exist (backup.js itself silently ignores a missing --env-from file and
 *      would then fall back to its PRODUCTION default BACKUP_DIR=/var/backups/ioesspie).
 *   2. DB_PATH, UPLOADS_DIR and BACKUP_DIR must be set explicitly (in that file or the real environment).
 *   3. None of the three may point at the production locations (/var/lib/ioesspie, /var/backups/ioesspie, /etc/ioesspie).
 *   4. The complete configuration is validated with the same loadConfig() the tool uses (this is what refuses a
 *      BACKUP_DIR inside the application directory) and the resolved paths are printed before anything runs.
 *
 * Relative paths in .env.backup.local are resolved against the repository root, whatever the current directory is.
 * Usage: node scripts/backup/local.js <backup.js command and options>   e.g. `status`, `validate --latest --deep`
 */

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { loadConfig, loadEnvFiles, REPO_ROOT } = require('./lib/config');
const { isInside, resolveReal } = require('./lib/fsutil');

const ENV_FILE = path.join(REPO_ROOT, '.env.backup.local');
const PRODUCTION_PATHS = ['/var/lib/ioesspie', '/var/backups/ioesspie', '/etc/ioesspie'];
const SAFE_ENV_KEYS = ['PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'TZ', 'TMPDIR', 'TMP', 'TEMP'];
const EXAMPLE = [
  'DB_PATH=./data/portfolio.db',
  'UPLOADS_DIR=./uploads',
  'BACKUP_DIR=/Users/<you>/Backups/ioesspie-portfolio-local   # absolute path OUTSIDE this repository (no "~" expansion)',
  'BACKUP_REQUIRED_DESTINATIONS=none',
  'BACKUP_LOCAL_KEEP=5',
  'BACKUP_MIN_FREE_MB=500',
  'BACKUP_MAX_AGE_HOURS=30'
].join('\n    ');

function fail(msg) {
  process.stderr.write(`\n[backup:local] ${msg}\n\n`);
  process.exit(2);
}

if (!process.argv[2]) fail('No command given. Use one of: create, list, status, validate --latest|--all|<id> [--deep], prune --dry-run');

if (!fs.existsSync(ENV_FILE)) {
  fail(`Local backup settings file not found: ${ENV_FILE}\n` +
    'Refusing to run: without it the backup tool would use its production defaults (e.g. /var/backups/ioesspie).\n' +
    'Create the file (it is git-ignored) with content like:\n\n    ' + EXAMPLE + '\n\n' +
    'See docs/BACKUP_GUIDE.md, section "Local macOS development".');
}

// Same precedence as backup.js: real environment > this file > defaults.
process.chdir(REPO_ROOT);
const env = { ...process.env };
try {
  loadEnvFiles([ENV_FILE], env, { required: true });
} catch (e) {
  fail(e.message);
}

const missing = ['DB_PATH', 'UPLOADS_DIR', 'BACKUP_DIR'].filter((k) => !env[k]);
if (missing.length) {
  fail(`${missing.join(', ')} ${missing.length > 1 ? 'are' : 'is'} not set in ${ENV_FILE} (or the environment).\n` +
    'Local runs must name their data and backup locations explicitly instead of relying on defaults.');
}

const resolveFromRepo = (p) => (path.isAbsolute(p) ? path.resolve(p) : path.resolve(REPO_ROOT, p));
for (const k of ['DB_PATH', 'UPLOADS_DIR', 'BACKUP_DIR']) {
  const real = resolveReal(resolveFromRepo(env[k]));
  // compare real paths on both sides (on macOS /var is a symlink to /private/var)
  const hit = PRODUCTION_PATHS.find((p) => isInside(real, resolveReal(p)));
  if (hit) fail(`${k} (${real}) points into the production location ${hit}. The local commands must never use production paths.`);
}

let cfg;
try {
  cfg = loadConfig(env);
} catch (e) {
  fail(`Invalid local backup configuration: ${e.message}`);
}

process.stderr.write(
  `[backup:local] env file : ${ENV_FILE}\n` +
  `[backup:local] database : ${cfg.dbPath}\n` +
  `[backup:local] uploads  : ${cfg.uploadsDir}\n` +
  `[backup:local] backups  : ${cfg.backupDir}\n` +
  `[backup:local] required external destinations: ${cfg.requiredDestinations.join(',') || 'none'}\n`
);

const args = process.argv.slice(2);
const childEnv = {};
for (const k of SAFE_ENV_KEYS) {
  if (process.env[k] !== undefined) childEnv[k] = process.env[k];
}
for (const [k, v] of Object.entries(process.env)) {
  if (k === 'DB_PATH' || k === 'UPLOADS_DIR' || k.startsWith('BACKUP_')) childEnv[k] = v;
}

const child = spawn(process.execPath, [path.join(__dirname, 'backup.js'), '--require-env-from', ENV_FILE, ...args], {
  stdio: 'inherit',
  cwd: REPO_ROOT,
  env: childEnv
});

for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => {
    try { child.kill(sig); } catch (e) { /* already exited */ }
  });
}

child.on('error', (err) => fail(`Could not start backup.js: ${err.message}`));
child.on('close', (code, signal) => {
  if (signal) process.exit(128 + (signal === 'SIGTERM' ? 15 : signal === 'SIGINT' ? 2 : 1));
  process.exit(code === null ? 1 : code);
});
