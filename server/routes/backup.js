const express = require('express');
const { getToken, requireCsrf } = require('../middleware/csrf');
const { runnerFromEnv } = require('../backupTrigger');

/**
 * Admin backup trigger. Mounted at /api/admin/backup AFTER `app.use('/api/admin', requireAdmin)`,
 * so every route here already requires an authenticated administrator.
 *
 *   GET  /csrf    -> { token }   per-session CSRF token
 *   GET  /status  -> sanitized backup state/availability/last result
 *   POST /        -> runs ONE backup; needs header X-CSRF-Token; takes no input at all (body is ignored)
 *
 * Responses contain fixed messages only: no paths, environment, command output or stack traces.
 * Details of a failure go to the server log (journal).
 */
const DEFAULT_COOLDOWN_MS = 60 * 1000;
const DEFAULT_FAIL_COOLDOWN_MS = 5 * 1000;

function createBackupRouter({
  runner = runnerFromEnv(),
  log = console,
  cooldownMs = DEFAULT_COOLDOWN_MS,
  failCooldownMs = Math.min(cooldownMs, DEFAULT_FAIL_COOLDOWN_MS),
  now = () => Date.now()
} = {}) {
  const router = express.Router();
  let running = false; // this web process: one request at a time (backup.js's lock file is the cross-process guard)
  let nextAllowedAt = 0;
  let lastRun = null;

  router.get('/csrf', (req, res) => res.json({ token: getToken(req) }));

  router.get('/status', async (req, res) => {
    if (!runner) {
      return res.json({
        enabled: false,
        mode: null,
        available: false,
        running: false,
        cooldown_remaining_seconds: 0,
        last_result: null,
        last_finished_at: null,
        last_backup_id: null
      });
    }
    let unitStatus = { available: true, running: false, last_result: null, last_finished_at: null };
    if (typeof runner.getStatus === 'function') {
      try {
        unitStatus = await runner.getStatus();
      } catch (e) {
        unitStatus = { available: false, running: false, last_result: null, last_finished_at: null };
      }
    }
    const remainingMs = nextAllowedAt - now();
    const cooldownRemaining = remainingMs > 0 ? Math.max(1, Math.ceil(remainingMs / 1000)) : 0;

    let lastResult = lastRun ? lastRun.result : null;
    let lastFinishedAt = lastRun ? lastRun.finished_at_utc : null;
    let lastBackupId = lastRun ? lastRun.backup_id : null;

    if (unitStatus.last_result) {
      const unitTime = unitStatus.last_finished_at ? Date.parse(unitStatus.last_finished_at) : NaN;
      const runTime = lastRun && lastRun.finished_at_utc ? Date.parse(lastRun.finished_at_utc) : NaN;
      if (!lastRun || (Number.isFinite(unitTime) && (!Number.isFinite(runTime) || unitTime > runTime))) {
        lastResult = unitStatus.last_result;
        lastFinishedAt = unitStatus.last_finished_at || null;
        lastBackupId = null;
      }
    }

    return res.json({
      enabled: true,
      mode: runner.mode || 'custom',
      available: Boolean(unitStatus.available),
      running: running || Boolean(unitStatus.running),
      cooldown_remaining_seconds: cooldownRemaining,
      last_result: lastResult,
      last_finished_at: lastFinishedAt,
      last_backup_id: lastBackupId
    });
  });

  router.post('/', requireCsrf, async (req, res) => {
    if (!runner) {
      return res.status(503).json({ error: 'Backups from the dashboard are not enabled on this server.', code: 'BACKUP_DISABLED' });
    }
    if (running) {
      return res.status(409).json({ error: 'A backup is already running. Please wait for it to finish.', code: 'BACKUP_RUNNING' });
    }
    const remainingMs = nextAllowedAt - now();
    if (remainingMs > 0) {
      const retryAfterSec = Math.max(1, Math.ceil(remainingMs / 1000));
      res.setHeader('Retry-After', String(retryAfterSec));
      return res.status(429).json({
        error: `A backup ran recently. Please wait ${retryAfterSec} seconds before starting another.`,
        code: 'BACKUP_COOLDOWN',
        retry_after_seconds: retryAfterSec
      });
    }
    running = true;
    try {
      const who = req.session.adminUsername || req.session.adminId;
      log.log(`[backup] manual backup requested by admin "${who}"`);
      const r = await runner();
      if (r.status === 'ok') {
        const finishedAt = now();
        if (cooldownMs > 0) nextAllowedAt = finishedAt + cooldownMs;
        lastRun = {
          result: 'ok',
          finished_at_utc: new Date(finishedAt).toISOString(),
          backup_id: (r.result && r.result.backup_id) || null
        };
        log.log('[backup] manual backup finished OK');
        return res.json({ ok: true, message: 'Backup completed and verified.', ...(r.result || {}) });
      }
      if (r.status === 'busy') {
        return res.status(409).json({ error: 'A backup is already running. Please wait for it to finish.', code: 'BACKUP_RUNNING' });
      }
      log.error(`[backup] manual backup ${r.status}${r.detail ? `: ${r.detail}` : ''}`);
      const finishedAt = now();
      lastRun = { result: r.status, finished_at_utc: new Date(finishedAt).toISOString(), backup_id: null };
      if (r.status === 'timeout') {
        return res.status(504).json({ error: 'The backup is taking longer than expected. It may still be running; check the server logs.', code: 'BACKUP_TIMEOUT' });
      }
      if (r.status === 'unavailable') {
        if (failCooldownMs > 0) nextAllowedAt = finishedAt + failCooldownMs;
        return res.status(503).json({ error: 'The backup service could not be started. Check the server configuration.', code: 'BACKUP_UNAVAILABLE' });
      }
      if (failCooldownMs > 0) nextAllowedAt = finishedAt + failCooldownMs;
      return res.status(500).json({ error: 'The backup failed. Nothing was deleted. Check the server logs for details.', code: 'BACKUP_FAILED' });
    } catch (e) {
      const finishedAt = now();
      if (failCooldownMs > 0) nextAllowedAt = finishedAt + failCooldownMs;
      lastRun = { result: 'failed', finished_at_utc: new Date(finishedAt).toISOString(), backup_id: null };
      log.error('[backup] unexpected error:', e && e.message);
      return res.status(500).json({ error: 'The backup failed. Nothing was deleted. Check the server logs for details.', code: 'BACKUP_FAILED' });
    } finally {
      running = false;
    }
  });

  return router;
}

createBackupRouter.DEFAULT_COOLDOWN_MS = DEFAULT_COOLDOWN_MS;
createBackupRouter.DEFAULT_FAIL_COOLDOWN_MS = DEFAULT_FAIL_COOLDOWN_MS;

module.exports = createBackupRouter;
