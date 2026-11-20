/**
 * Starts ONE backup run for the admin dashboard. It never implements backup logic itself: both runners end in
 * the existing `scripts/backup/backup.js create` (same creation, validation, locking and retention as the timer).
 *
 * A runner takes no arguments (nothing from an HTTP request ever reaches a command line) and resolves to
 *   { status: 'ok' | 'busy' | 'failed' | 'unavailable' | 'timeout', result?, detail? }
 * `detail` is for the server log only and must never be sent to a client.
 *
 *  - systemd (production): `systemctl start ioesspie-backup.service`, i.e. exactly the unit the timer runs, with its own
 *    user, sandbox and resource limits. The web process needs no write access to the backup directory; it only needs
 *    permission to start that one unit (deploy/polkit/50-ioesspie-backup.rules). No sudo, no shell.
 *  - local (development): runs scripts/backup/local.js create, the same guarded launcher as `npm run backup`.
 */
const { execFile, spawn } = require('node:child_process');
const path = require('node:path');

const UNIT = 'ioesspie-backup.service';
const SYSTEMCTL = '/usr/bin/systemctl';
const DEFAULT_TIMEOUT_MS = 15 * 60 * 1000;
const EXIT_LOCKED = 75; // backup.js: another run is active, nothing was changed
const EXIT_USAGE = 2;   // backup.js / local.js: not configured
const SAFE_ENV_KEYS = ['PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'TZ', 'TMPDIR', 'TMP', 'TEMP'];

/**
 * Strip application secrets and `.env` path overrides (DB_PATH, UPLOADS_DIR, BACKUP_*) so
 * local mode always uses `.env.backup.local` and never exposes secrets to child processes.
 */
function sanitizedBaseEnv(sourceEnv = process.env) {
  const clean = {};
  for (const k of SAFE_ENV_KEYS) {
    if (sourceEnv[k] !== undefined) clean[k] = sourceEnv[k];
  }
  return clean;
}

function exec(file, args, timeout) {
  return new Promise((resolve) => {
    execFile(file, args, { timeout, maxBuffer: 1024 * 1024, windowsHide: true, env: sanitizedBaseEnv(process.env) }, (err, stdout, stderr) => {
      if (!err) return resolve({ code: 0, stdout, stderr });
      resolve({ code: typeof err.code === 'number' ? err.code : -1, stdout, stderr: stderr || err.message, timedOut: Boolean(err.killed && err.signal) });
    });
  });
}

function parseSystemdUtcTimestamp(raw) {
  if (!raw || raw === 'n/a') return null;
  const m = String(raw).trim().match(/(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2}:\d{2})(?:\.\d+)?\s+UTC$/);
  if (!m) return null;
  const d = new Date(`${m[1]}T${m[2]}Z`);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function createSystemdRunner({ systemctl = SYSTEMCTL, unit = UNIT, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  async function show(props, extraArgs = []) {
    const r = await exec(systemctl, ['show', ...extraArgs, unit, ...props.map((p) => `--property=${p}`)], 10000);
    if (r.code !== 0) return null;
    const out = {};
    for (const line of r.stdout.split('\n')) {
      const i = line.indexOf('=');
      if (i > 0) out[line.slice(0, i)] = line.slice(i + 1).trim();
    }
    return out;
  }

  async function runSystemdBackup() {
    const before = await show(['ActiveState', 'ExecMainStartTimestampMonotonic']);
    if (!before) return { status: 'unavailable', detail: 'systemctl show failed' };
    if (['activating', 'active', 'reloading', 'deactivating'].includes(before.ActiveState)) return { status: 'busy' };

    // Blocks until the oneshot unit has finished; non-zero exit if it failed or could not be started.
    const started = await exec(systemctl, ['start', '--no-ask-password', unit], timeoutMs);
    if (started.timedOut) return { status: 'timeout' };

    const after = await show(['ExecMainStatus', 'ExecMainStartTimestampMonotonic']);
    if (started.code === 0) {
      // Defensive guard: if SuccessExitStatus=75 is ever configured, exit 75 still means locked/busy.
      if (after && after.ExecMainStatus === String(EXIT_LOCKED)) return { status: 'busy' };
      return { status: 'ok', result: {} };
    }

    // Did the unit actually run (a new main process started)? If not, we were not allowed to / could not start it.
    if (after && after.ExecMainStartTimestampMonotonic !== before.ExecMainStartTimestampMonotonic) {
      return { status: after.ExecMainStatus === String(EXIT_LOCKED) ? 'busy' : 'failed', detail: `unit exited with status ${after.ExecMainStatus}` };
    }
    return { status: 'unavailable', detail: started.stderr.trim().slice(0, 500) };
  }

  runSystemdBackup.mode = 'systemd';
  runSystemdBackup.getStatus = async () => {
    const props = await show(
      ['LoadState', 'ActiveState', 'Result', 'ExecMainStatus', 'ExecMainStartTimestampMonotonic', 'ExecMainExitTimestamp'],
      ['--timestamp=utc']
    );
    if (!props || (props.LoadState && props.LoadState !== 'loaded')) {
      return { available: false, running: false, last_result: null, last_finished_at: null };
    }
    const isRunning = ['activating', 'active', 'reloading', 'deactivating'].includes(props.ActiveState);
    const hasRun = Boolean(props.ExecMainStartTimestampMonotonic && props.ExecMainStartTimestampMonotonic !== '0');
    let lastResult = null;
    if (!isRunning && hasRun) {
      if (props.ActiveState === 'failed' || (props.Result && props.Result !== 'success')) {
        lastResult = props.ExecMainStatus === String(EXIT_LOCKED) ? 'busy' : 'failed';
      } else if (props.ExecMainStatus === '0') {
        lastResult = 'ok';
      }
    }
    const lastFinishedAt = hasRun ? parseSystemdUtcTimestamp(props.ExecMainExitTimestamp) : null;
    return { available: true, running: isRunning, last_result: lastResult, last_finished_at: lastFinishedAt };
  };

  return runSystemdBackup;
}

function createLocalRunner({
  script = path.join(__dirname, '..', 'scripts', 'backup', 'local.js'),
  args = ['create'],
  env,
  cwd = path.join(__dirname, '..'),
  timeoutMs = DEFAULT_TIMEOUT_MS,
  killGraceMs = 3000
} = {}) {
  const childEnv = env || sanitizedBaseEnv(process.env);
  function runLocalBackup() {
    return new Promise((resolve) => {
      const useGroup = process.platform !== 'win32';
      let child;
      try {
        child = spawn(process.execPath, [script, ...args], {
          cwd,
          env: childEnv,
          detached: useGroup,
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true
        });
      } catch (e) {
        return resolve({ status: 'unavailable', detail: e.message });
      }
      let out = '';
      let err = '';
      let timedOut = false;
      let settled = false;
      let timer = null;
      let graceTimer = null;

      const finish = (res) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (graceTimer) clearTimeout(graceTimer);
        resolve(res);
      };

      const killTree = (sig) => {
        if (!child || !child.pid) return;
        if (useGroup) {
          try { process.kill(-child.pid, sig); return; } catch (e) { if (e.code === 'ESRCH') return; }
        }
        try { child.kill(sig); } catch (e) { /* already exited */ }
      };

      const cap = (s, d) => (s + d).slice(-64 * 1024);
      child.stdout.on('data', (d) => { out = cap(out, d); });
      child.stderr.on('data', (d) => { err = cap(err, d); });
      timer = setTimeout(() => {
        timedOut = true;
        killTree('SIGTERM');
        graceTimer = setTimeout(() => {
          killTree('SIGKILL');
          try { if (child.stdout) child.stdout.destroy(); } catch (e) { /* */ }
          try { if (child.stderr) child.stderr.destroy(); } catch (e) { /* */ }
          finish({ status: 'timeout' });
        }, killGraceMs);
        if (graceTimer.unref) graceTimer.unref();
      }, timeoutMs);
      if (timer.unref) timer.unref();

      child.on('error', (e) => finish({ status: 'unavailable', detail: e.message }));
      child.on('close', (code) => {
        if (timedOut) return finish({ status: 'timeout' });
        if (code === 0) {
          const m = out.match(/BACKUP OK id=(\S+) db=(\d+)B uploads=(\d+)B files=(\d+) duration=(\d+)ms/);
          const result = m ? { backup_id: m[1], database_bytes: +m[2], uploads_bytes: +m[3], upload_files: +m[4], duration_ms: +m[5] } : {};
          return finish({ status: 'ok', result });
        }
        if (code === EXIT_LOCKED) return finish({ status: 'busy' });
        const detail = err.trim().split('\n').slice(-5).join(' | ').slice(0, 500);
        finish({ status: code === EXIT_USAGE ? 'unavailable' : 'failed', detail });
      });
    });
  }
  runLocalBackup.mode = 'local';
  runLocalBackup.getStatus = async () => ({ available: true, running: false, last_result: null, last_finished_at: null });
  return runLocalBackup;
}

/** ADMIN_BACKUP_MODE: "systemd" (production), "local" (development) or unset/other = disabled. */
function runnerFromEnv(env = process.env) {
  if (env.ADMIN_BACKUP_MODE === 'systemd') return createSystemdRunner();
  if (env.ADMIN_BACKUP_MODE === 'local') return createLocalRunner({ env: sanitizedBaseEnv(env) });
  return null;
}

module.exports = { createSystemdRunner, createLocalRunner, runnerFromEnv, sanitizedBaseEnv, parseSystemdUtcTimestamp, UNIT };
