/**
 * Tests for the admin "Create Backup" endpoint (server/routes/backup.js + server/backupTrigger.js).
 * Everything runs in throw-away temp directories with fixture data: the real database, uploads and backup
 * directories are never read or written, and the real systemctl is never called.
 *
 * Run: npm run test:backup
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const express = require('express');
const session = require('express-session');
const Database = require('better-sqlite3');

const requireAdmin = require('./middleware/requireAdmin');
const createBackupRouter = require('./routes/backup');
const { createLocalRunner, createSystemdRunner, sanitizedBaseEnv, parseSystemdUtcTimestamp } = require('./backupTrigger');
const { loadConfig } = require('../scripts/backup/lib/config');
const store = require('../scripts/backup/lib/store');
const { acquireLock } = require('../scripts/backup/lib/lock');
const { validateSet } = require('../scripts/backup/lib/validate');

const REPO = path.resolve(__dirname, '..');
const BACKUP_JS = path.join(REPO, 'scripts', 'backup', 'backup.js');
const silent = { log() {}, error() {} };

/** Minimal app with the same wiring as server/index.js: session -> requireAdmin on /api/admin -> backup router. */
async function startApp(routerOptions) {
  const logs = [];
  const log = { log: (...a) => logs.push(a.join(' ')), error: (...a) => logs.push(a.join(' ')) };
  const app = express();
  app.use(express.json());
  app.use(session({ name: 'sid', secret: 'test-secret-0123456789abcdef', resave: false, saveUninitialized: false }));
  app.post('/login', (req, res) => { req.session.adminId = 1; req.session.adminUsername = 'tester'; res.json({ ok: true }); });
  app.use('/api/admin', requireAdmin);
  app.use('/api/admin/backup', createBackupRouter({ log, cooldownMs: 0, ...routerOptions }));
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const client = async () => {
    const r = await fetch(`${base}/login`, { method: 'POST' });
    const cookie = r.headers.getSetCookie()[0].split(';')[0];
    const call = async (method, url, headers = {}, body) => {
      const res = await fetch(base + url, { method, headers: { cookie, ...(body ? { 'content-type': 'application/json' } : {}), ...headers }, body: body && JSON.stringify(body) });
      const text = await res.text();
      let json; try { json = JSON.parse(text); } catch { json = null; }
      return { status: res.status, body: json, text, headers: res.headers };
    };
    const token = async () => (await call('GET', '/api/admin/backup/csrf')).body.token;
    return { call, token, cookie };
  };
  return { base, logs, client, close: () => new Promise((r) => server.close(r)) };
}

// ---------- authentication and CSRF ----------

test('unauthenticated requests are rejected and start nothing', async () => {
  let calls = 0;
  const app = await startApp({ runner: async () => { calls++; return { status: 'ok' }; } });
  try {
    const post = await fetch(`${app.base}/api/admin/backup`, { method: 'POST', headers: { 'X-CSRF-Token': 'x'.repeat(64) } });
    assert.equal(post.status, 401);
    const status = await fetch(`${app.base}/api/admin/backup/status`);
    assert.equal(status.status, 401);
    const get = await fetch(`${app.base}/api/admin/backup/csrf`);
    assert.equal(get.status, 401);
    const forged = await fetch(`${app.base}/api/admin/backup`, { method: 'POST', headers: { cookie: 'sid=s%3Aforged.sig' } });
    assert.equal(forged.status, 401);
    assert.equal(calls, 0);
  } finally { await app.close(); }
});

test('missing, invalid or foreign CSRF tokens are rejected; a valid token is accepted', async () => {
  let calls = 0;
  const app = await startApp({ runner: async () => { calls++; return { status: 'ok', result: {} }; } });
  try {
    const a = await app.client();
    const b = await app.client();
    assert.equal((await a.call('POST', '/api/admin/backup')).status, 403, 'no token');
    assert.equal((await a.call('POST', '/api/admin/backup', { 'X-CSRF-Token': 'wrong' })).status, 403, 'bad token');
    assert.equal((await a.call('POST', '/api/admin/backup', { 'X-CSRF-Token': '' })).status, 403, 'empty token');
    assert.equal((await a.call('POST', '/api/admin/backup', {}, { csrf: 'in-body-does-not-count' })).status, 403, 'token in body is not accepted');
    const tokenA = await a.token();
    const tokenB = await b.token();
    assert.notEqual(tokenA, tokenB);
    assert.equal((await a.call('POST', '/api/admin/backup', { 'X-CSRF-Token': tokenB })).status, 403, "another session's token");
    assert.equal(calls, 0, 'nothing started so far');
    const ok = await a.call('POST', '/api/admin/backup', { 'X-CSRF-Token': tokenA });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.ok, true);
    assert.equal(calls, 1);
    assert.equal(await a.token(), tokenA, 'token is stable within a session');
  } finally { await app.close(); }
});

test('the request cannot influence what runs: the runner gets no arguments and the body is ignored', async () => {
  let argc = -1;
  const app = await startApp({ runner: async (...args) => { argc = args.length; return { status: 'ok', result: {} }; } });
  try {
    const c = await app.client();
    const r = await c.call('POST', '/api/admin/backup', { 'X-CSRF-Token': await c.token() },
      { path: '/etc/passwd', command: 'rm -rf /', BACKUP_DIR: '/tmp/x', args: ['--dest', '/'] });
    assert.equal(r.status, 200);
    assert.equal(argc, 0);
  } finally { await app.close(); }
});

// ---------- concurrency ----------

test('a second request while one is running gets 409, then backups work again', async () => {
  let release; let calls = 0;
  const gate = new Promise((r) => { release = r; });
  const app = await startApp({ runner: async () => { calls++; await gate; return { status: 'ok', result: {} }; } });
  try {
    const c = await app.client();
    const h = { 'X-CSRF-Token': await c.token() };
    const first = c.call('POST', '/api/admin/backup', h);
    await new Promise((r) => setTimeout(r, 100));
    const second = await c.call('POST', '/api/admin/backup', h);
    assert.equal(second.status, 409);
    assert.equal(second.body.code, 'BACKUP_RUNNING');
    release();
    assert.equal((await first).status, 200);
    assert.equal(calls, 1, 'only one backup was started');
    assert.equal((await c.call('POST', '/api/admin/backup', h)).status, 200, 'a new backup may start after the first finished');
    assert.equal(calls, 2);
  } finally { release(); await app.close(); }
});

test('a run reported busy by another process (timer, manual CLI) maps to 409', async () => {
  const app = await startApp({ runner: async () => ({ status: 'busy' }) });
  try {
    const c = await app.client();
    const r = await c.call('POST', '/api/admin/backup', { 'X-CSRF-Token': await c.token() });
    assert.equal(r.status, 409);
    assert.equal(r.body.code, 'BACKUP_RUNNING');
  } finally { await app.close(); }
});

// ---------- failures are handled safely, nothing sensitive leaks ----------

test('failures map to safe status codes and never leak paths, secrets or stack traces', async () => {
  const SECRET = '/var/lib/ioesspie/portfolio.db SESSION_SECRET=s3cr3t-value';
  const cases = [
    [{ status: 'failed', detail: `Database not found: ${SECRET}` }, 500, 'BACKUP_FAILED'],
    [{ status: 'unavailable', detail: `Access denied ${SECRET}` }, 503, 'BACKUP_UNAVAILABLE'],
    [{ status: 'timeout' }, 504, 'BACKUP_TIMEOUT'],
    [() => { throw new Error(`boom ${SECRET}`); }, 500, 'BACKUP_FAILED']
  ];
  for (const [outcome, status, code] of cases) {
    const app = await startApp({ runner: async () => (typeof outcome === 'function' ? outcome() : outcome) });
    try {
      const c = await app.client();
      const r = await c.call('POST', '/api/admin/backup', { 'X-CSRF-Token': await c.token() });
      assert.equal(r.status, status);
      assert.equal(r.body.code, code);
      for (const bad of ['/var/lib', 'ioesspie', 'SESSION_SECRET', 's3cr3t', 'portfolio.db', 'Error:', ' at ', 'boom']) {
        assert.ok(!r.text.includes(bad), `response must not contain "${bad}": ${r.text}`);
      }
      assert.ok(app.logs.some((l) => l.includes('manual backup') || l.includes('unexpected')), 'details go to the server log');
      // after a failure the next request is not blocked
      assert.notEqual((await c.call('POST', '/api/admin/backup', { 'X-CSRF-Token': await c.token() })).status, 409);
    } finally { await app.close(); }
  }
});

test('without a configured runner the endpoint is disabled (503) and starts nothing', async () => {
  const app = await startApp({ runner: null });
  try {
    const c = await app.client();
    const r = await c.call('POST', '/api/admin/backup', { 'X-CSRF-Token': await c.token() });
    assert.equal(r.status, 503);
    assert.equal(r.body.code, 'BACKUP_DISABLED');
  } finally { await app.close(); }
});

// ---------- real backup tool against fixture data (temp dirs only) ----------

function makeFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-route-test-'));
  const dbPath = path.join(root, 'var-lib', 'portfolio.db');
  const uploadsDir = path.join(root, 'var-lib', 'uploads');
  fs.mkdirSync(path.join(uploadsDir, 'images'), { recursive: true });
  fs.mkdirSync(path.join(uploadsDir, 'audio'), { recursive: true });
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  for (const f of fs.readdirSync(path.join(REPO, 'migrations')).filter((x) => x.endsWith('.sql')).sort()) {
    db.exec(fs.readFileSync(path.join(REPO, 'migrations', f), 'utf8'));
  }
  db.exec('CREATE TABLE IF NOT EXISTS _migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, filename TEXT UNIQUE NOT NULL, applied_at TEXT)');
  db.prepare("INSERT INTO _migrations(filename) VALUES ('001_initial.sql')").run();
  db.prepare("INSERT INTO admins(username,password_hash) VALUES ('admin','hash')").run();
  db.prepare("INSERT INTO films(title,status) VALUES ('Fixture film','published')").run();
  const img = path.join(uploadsDir, 'images', 'a.jpg');
  fs.writeFileSync(img, crypto.randomBytes(2000));
  fs.utimesSync(img, new Date('2026-01-01T00:00:00Z'), new Date('2026-01-01T00:00:00Z'));
  const env = {
    PATH: process.env.PATH, DB_PATH: dbPath, UPLOADS_DIR: uploadsDir, BACKUP_DIR: path.join(root, 'backups'),
    BACKUP_MIN_FREE_MB: '1', BACKUP_REQUIRED_DESTINATIONS: 'none', BACKUP_LOCAL_KEEP: '5'
  };
  return { root, env, cfg: () => loadConfig(env), cleanup() { try { db.close(); } catch (e) { /* */ } fs.rmSync(root, { recursive: true, force: true }); } };
}

test('endpoint + real backup.js create: succeeds on fixture data, creates a valid set, reveals no paths', async () => {
  const fx = makeFixture();
  const app = await startApp({ runner: createLocalRunner({ script: BACKUP_JS, args: ['create'], env: fx.env }) });
  try {
    const c = await app.client();
    const r = await c.call('POST', '/api/admin/backup', { 'X-CSRF-Token': await c.token() });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.body.ok, true);
    assert.match(r.body.backup_id, /^\d{8}T\d{6}Z-[0-9a-f]{8}$/);
    assert.equal(r.body.upload_files, 1);
    assert.ok(!r.text.includes(fx.root) && !r.text.includes(os.tmpdir()), 'no filesystem path in the response');

    const cfg = fx.cfg();
    const ids = store.listSetIds(cfg);
    assert.deepEqual(ids, [r.body.backup_id]);
    assert.equal((await validateSet(store.setDirOf(cfg, ids[0]), { deep: true, tmpBase: cfg.paths.tmp })).valid, true, 'the set passes the same validation as a scheduled one');
  } finally { await app.close(); fx.cleanup(); }
});

test('endpoint + real backup.js: the existing lock file turns a concurrent run into 409 and changes nothing', async () => {
  const fx = makeFixture();
  const app = await startApp({ runner: createLocalRunner({ script: BACKUP_JS, args: ['create'], env: fx.env }) });
  let release;
  try {
    const cfg = fx.cfg();
    store.ensureLayout(cfg);
    release = acquireLock(cfg.paths.lock); // simulates the timer's run holding the lock
    const c = await app.client();
    const r = await c.call('POST', '/api/admin/backup', { 'X-CSRF-Token': await c.token() });
    assert.equal(r.status, 409);
    assert.equal(r.body.code, 'BACKUP_RUNNING');
    assert.deepEqual(store.listSetIds(cfg), [], 'no set was created');
    release(); release = null;
    assert.equal((await c.call('POST', '/api/admin/backup', { 'X-CSRF-Token': await c.token() })).status, 200, 'works once the lock is free');
  } finally { if (release) release(); await app.close(); fx.cleanup(); }
});

test('endpoint + real backup.js: a failing backup (database missing) returns a sanitized 500', async () => {
  const fx = makeFixture();
  const env = { ...fx.env, DB_PATH: path.join(fx.root, 'does-not-exist.db') };
  const app = await startApp({ runner: createLocalRunner({ script: BACKUP_JS, args: ['create'], env }) });
  try {
    const c = await app.client();
    const r = await c.call('POST', '/api/admin/backup', { 'X-CSRF-Token': await c.token() });
    assert.equal(r.status, 500);
    assert.equal(r.body.code, 'BACKUP_FAILED');
    assert.ok(!r.text.includes('does-not-exist') && !r.text.includes(fx.root), 'no path in the response');
    assert.ok(app.logs.some((l) => l.includes('does-not-exist')), 'the reason is in the server log');
    assert.deepEqual(store.listSetIds(fx.cfg()), []);
  } finally { await app.close(); fx.cleanup(); }
});

// ---------- systemd runner (fake systemctl; the real one is never executed) ----------

function makeFakeSystemctl() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-systemctl-'));
  const bin = path.join(dir, 'systemctl');
  fs.writeFileSync(bin, `#!/bin/sh
D="${dir}"
echo "$@" >> "$D/calls"
case "$1" in
  show)
    echo "ActiveState=$(cat "$D/active" 2>/dev/null || echo inactive)"
    echo "ExecMainStartTimestampMonotonic=$(cat "$D/ts" 2>/dev/null || echo 0)"
    echo "ExecMainStatus=$(cat "$D/status" 2>/dev/null || echo 0)" ;;
  start)
    case "$(cat "$D/mode")" in
      ok)        echo 111 > "$D/ts"; echo 0 > "$D/status"; exit 0 ;;
      ok-locked) echo 444 > "$D/ts"; echo 75 > "$D/status"; exit 0 ;;
      fail)      echo 222 > "$D/ts"; echo 1 > "$D/status"; exit 1 ;;
      locked)    echo 333 > "$D/ts"; echo 75 > "$D/status"; exit 1 ;;
      denied)    echo "Failed to start: Access denied" >&2; exit 1 ;;
    esac ;;
esac
`, { mode: 0o755 });
  return { dir, bin, set: (k, v) => fs.writeFileSync(path.join(dir, k), String(v)), calls: () => (fs.existsSync(path.join(dir, 'calls')) ? fs.readFileSync(path.join(dir, 'calls'), 'utf8').trim().split('\n') : []), cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test('systemd runner: starts exactly the fixed unit and maps outcomes', async () => {
  const f = makeFakeSystemctl();
  try {
    const run = createSystemdRunner({ systemctl: f.bin });
    f.set('mode', 'ok');
    assert.equal((await run()).status, 'ok');
    assert.ok(f.calls().includes('start --no-ask-password ioesspie-backup.service'), 'fixed argv');
    assert.equal(f.calls().filter((l) => l.startsWith('start')).length, 1);

    f.set('mode', 'ok-locked');
    assert.equal((await run()).status, 'busy', 'exit 75 reported as busy even if systemctl start exited 0');

    f.set('mode', 'fail');
    assert.equal((await run()).status, 'failed');
    f.set('mode', 'locked');
    assert.equal((await run()).status, 'busy', 'backup.js exit 75 (lock held) = busy');
    f.set('mode', 'denied');
    assert.equal((await run()).status, 'unavailable', 'polkit denied / cannot start: not reported as success or as a stale result');

    f.set('active', 'activating');
    const before = f.calls().filter((l) => l.startsWith('start')).length;
    assert.equal((await run()).status, 'busy', 'unit already running (e.g. the timer)');
    assert.equal(f.calls().filter((l) => l.startsWith('start')).length, before, 'no start was attempted');

    const missing = createSystemdRunner({ systemctl: path.join(f.dir, 'no-such-binary') });
    assert.equal((await missing()).status, 'unavailable');
  } finally { f.cleanup(); }
});

test('systemd runner: client timeout is reported without claiming success', async () => {
  const f = makeFakeSystemctl();
  try {
    fs.writeFileSync(f.bin, `#!/bin/sh\ncase "$1" in show) echo ActiveState=inactive; echo ExecMainStartTimestampMonotonic=0;; start) sleep 5;; esac\n`, { mode: 0o755 });
    const r = await createSystemdRunner({ systemctl: f.bin, timeoutMs: 300 })();
    assert.equal(r.status, 'timeout');
  } finally { f.cleanup(); }
});

test('multi-byte UTF-8 X-CSRF-Token header is rejected with 403 (not 500)', async () => {
  let calls = 0;
  const app = await startApp({ runner: async () => { calls++; return { status: 'ok', result: {} }; } });
  try {
    const c = await app.client();
    await c.token(); // establish a 64-char expected token in session
    const r = await c.call('POST', '/api/admin/backup', { 'X-CSRF-Token': '\u00e9'.repeat(64) });
    assert.equal(r.status, 403);
    assert.equal(calls, 0);
  } finally { await app.close(); }
});

test('post-backup cooldown enforces 429 with Retry-After and resets after cooldown', async () => {
  let calls = 0;
  let clock = 1_000_000;
  let nextOutcome = { status: 'ok', result: {} };
  const app = await startApp({
    runner: async () => { calls++; return nextOutcome; },
    cooldownMs: undefined,
    failCooldownMs: undefined,
    now: () => clock
  });
  try {
    const c = await app.client();
    const h = { 'X-CSRF-Token': await c.token() };

    assert.equal((await c.call('POST', '/api/admin/backup', h)).status, 200);
    assert.equal(calls, 1);

    clock += 10_000;
    const blocked = await c.call('POST', '/api/admin/backup', h);
    assert.equal(blocked.status, 429);
    assert.equal(blocked.headers.get('retry-after'), '50');
    assert.equal(blocked.body.code, 'BACKUP_COOLDOWN');
    assert.equal(blocked.body.retry_after_seconds, 50);
    assert.equal(calls, 1);

    clock += 50_000;
    nextOutcome = { status: 'failed', detail: 'simulated failure' };
    assert.equal((await c.call('POST', '/api/admin/backup', h)).status, 500);
    assert.equal(calls, 2);

    clock += 1_000;
    const failBlocked = await c.call('POST', '/api/admin/backup', h);
    assert.equal(failBlocked.status, 429);
    assert.equal(failBlocked.headers.get('retry-after'), '4');
    assert.equal(failBlocked.body.retry_after_seconds, 4);
    assert.equal(calls, 2);

    clock += 4_000;
    nextOutcome = { status: 'unavailable', detail: 'polkit denied' };
    assert.equal((await c.call('POST', '/api/admin/backup', h)).status, 503);
    assert.equal(calls, 3);
    const unavailBlocked = await c.call('POST', '/api/admin/backup', h);
    assert.equal(unavailBlocked.status, 429);
    assert.equal(unavailBlocked.headers.get('retry-after'), '5');
    assert.equal(calls, 3);

    clock += 5_000;
    nextOutcome = { status: 'ok', result: {} };
    assert.equal((await c.call('POST', '/api/admin/backup', h)).status, 200);
    assert.equal(calls, 4);
  } finally { await app.close(); }
});

test('local runner timeout kills both parent and grandchild processes without hanging', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-timeout-test-'));
  const pidsFile = path.join(dir, 'pids.json');
  const parentScript = path.join(dir, 'parent.js');
  const grandchildScript = path.join(dir, 'grandchild.js');
  try {
    fs.writeFileSync(grandchildScript, `
      // Ignore SIGTERM to force the graceTimer SIGKILL + stdio stream-destroy path.
      process.on('SIGTERM', () => {});
      setInterval(() => {}, 1000);
    `);
    fs.writeFileSync(parentScript, `
      const fs = require('fs');
      const { spawn } = require('child_process');
      const child = spawn(process.execPath, [${JSON.stringify(grandchildScript)}], { stdio: 'inherit' });
      fs.writeFileSync(${JSON.stringify(pidsFile)}, JSON.stringify({ parent: process.pid, child: child.pid }));
      setInterval(() => {}, 1000);
    `);

    const started = Date.now();
    const res = await createLocalRunner({ script: parentScript, args: [], timeoutMs: 250, killGraceMs: 250 })();
    const elapsed = Date.now() - started;
    assert.equal(res.status, 'timeout');
    assert.ok(elapsed >= 450 && elapsed < 2500, `expected grace SIGKILL timeout between 450ms and 2500ms, took ${elapsed}ms`);

    const pids = JSON.parse(fs.readFileSync(pidsFile, 'utf8'));
    const waitDead = async (pid) => {
      for (let i = 0; i < 20; i++) {
        try { process.kill(pid, 0); } catch (e) { if (e.code === 'ESRCH') return true; }
        await new Promise((r) => setTimeout(r, 50));
      }
      return false;
    };
    assert.equal(await waitDead(pids.parent), true, 'parent process terminated');
    assert.equal(await waitDead(pids.child), true, 'grandchild process terminated');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('local runner strips .env path variables and application secrets from child environment', async () => {
  const cleaned = sanitizedBaseEnv({
    PATH: '/usr/bin',
    HOME: '/Users/dev',
    DB_PATH: '/bad/from-dotenv.db',
    UPLOADS_DIR: '/bad/uploads',
    BACKUP_DIR: '/bad/backups',
    BACKUP_REQUIRED_DESTINATIONS: 'none',
    SESSION_SECRET: 'super-secret-value',
    RESEND_API_KEY: 're_secret',
    ADMIN_BACKUP_MODE: 'local'
  });
  assert.deepEqual(cleaned, { PATH: '/usr/bin', HOME: '/Users/dev' });

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-env-iso-'));
  const probeScript = path.join(dir, 'probe.js');
  const outFile = path.join(dir, 'seen-env.json');
  const prevDb = process.env.DB_PATH;
  const prevSecret = process.env.SESSION_SECRET;
  try {
    fs.writeFileSync(probeScript, `require('fs').writeFileSync(${JSON.stringify(outFile)}, JSON.stringify(process.env));`);
    process.env.DB_PATH = '/from/dotenv/portfolio.db';
    process.env.SESSION_SECRET = 'secret-value-not-for-backup';
    const res = await createLocalRunner({ script: probeScript, args: [] })();
    assert.equal(res.status, 'ok');
    const seen = JSON.parse(fs.readFileSync(outFile, 'utf8'));
    assert.equal(seen.DB_PATH, undefined);
    assert.equal(seen.SESSION_SECRET, undefined);
    assert.ok(seen.PATH);
  } finally {
    if (prevDb === undefined) delete process.env.DB_PATH; else process.env.DB_PATH = prevDb;
    if (prevSecret === undefined) delete process.env.SESSION_SECRET; else process.env.SESSION_SECRET = prevSecret;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('GET /api/admin/backup/status reflects disabled, running, ok/cooldown, failed, and sanitized state', async () => {
  const disabledApp = await startApp({ runner: null });
  try {
    const c = await disabledApp.client();
    const st = await c.call('GET', '/api/admin/backup/status');
    assert.equal(st.status, 200);
    assert.deepEqual(st.body, {
      enabled: false,
      mode: null,
      available: false,
      running: false,
      cooldown_remaining_seconds: 0,
      last_result: null,
      last_finished_at: null,
      last_backup_id: null
    });
  } finally { await disabledApp.close(); }

  let release;
  let gate = new Promise((r) => { release = r; });
  let clock = 1_700_000_000_000;
  let outcome = { status: 'ok', result: { backup_id: '20261120T200000Z-a1b2c3d4' } };
  let unitStatus = { available: true, running: false, last_result: null, last_finished_at: null };
  const runner = async () => { await gate; return outcome; };
  runner.mode = 'systemd';
  runner.getStatus = async () => unitStatus;

  const app = await startApp({
    runner,
    cooldownMs: 60_000,
    failCooldownMs: 5_000,
    now: () => clock
  });
  try {
    const c = await app.client();
    const h = { 'X-CSRF-Token': await c.token() };

    const initial = await c.call('GET', '/api/admin/backup/status');
    assert.equal(initial.status, 200);
    assert.deepEqual(initial.body, {
      enabled: true,
      mode: 'systemd',
      available: true,
      running: false,
      cooldown_remaining_seconds: 0,
      last_result: null,
      last_finished_at: null,
      last_backup_id: null
    });

    const first = c.call('POST', '/api/admin/backup', h);
    await new Promise((r) => setTimeout(r, 50));
    const during = await c.call('GET', '/api/admin/backup/status');
    assert.equal(during.status, 200);
    assert.equal(during.body.running, true);

    release();
    assert.equal((await first).status, 200);
    clock += 10_000;
    const afterOk = await c.call('GET', '/api/admin/backup/status');
    assert.equal(afterOk.status, 200);
    assert.equal(afterOk.body.running, false);
    assert.equal(afterOk.body.last_result, 'ok');
    assert.equal(afterOk.body.last_backup_id, '20261120T200000Z-a1b2c3d4');
    assert.equal(afterOk.body.cooldown_remaining_seconds, 50);
    assert.ok(afterOk.body.last_finished_at);

    // A newer scheduled systemd run supersedes the in-memory run and clears last_backup_id
    unitStatus = {
      available: true,
      running: false,
      last_result: 'failed',
      last_finished_at: new Date(clock + 5_000).toISOString()
    };
    const afterTimer = await c.call('GET', '/api/admin/backup/status');
    assert.equal(afterTimer.body.last_result, 'failed');
    assert.equal(afterTimer.body.last_backup_id, null);
    assert.equal(afterTimer.body.last_finished_at, new Date(clock + 5_000).toISOString());

    // Simulate failed POST after cooldown expires
    clock += 60_000;
    unitStatus = { available: true, running: false, last_result: null, last_finished_at: null };
    gate = Promise.resolve();
    outcome = { status: 'failed', detail: '/var/lib/ioesspie/portfolio.db missing SESSION_SECRET=abc' };
    assert.equal((await c.call('POST', '/api/admin/backup', h)).status, 500);
    const afterFail = await c.call('GET', '/api/admin/backup/status');
    assert.equal(afterFail.body.last_result, 'failed');
    assert.equal(afterFail.body.cooldown_remaining_seconds, 5);
    for (const forbidden of ['/var/lib', 'portfolio.db', 'SESSION_SECRET', 'ioesspie-backup.service']) {
      assert.ok(!afterFail.text.includes(forbidden), `status must not leak ${forbidden}`);
    }
  } finally { release(); await app.close(); }
});

test('systemd runner getStatus inspects LoadState, ActiveState, Result, and UTC timestamps', async () => {
  assert.equal(parseSystemdUtcTimestamp('Fri 2026-11-20 20:10:00 UTC'), '2026-11-20T20:10:00.000Z');
  assert.equal(parseSystemdUtcTimestamp(''), null);
  assert.equal(parseSystemdUtcTimestamp('n/a'), null);
  assert.equal(parseSystemdUtcTimestamp('not a date'), null);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-systemctl-status-'));
  const bin = path.join(dir, 'systemctl');
  const stateFile = path.join(dir, 'props');
  fs.writeFileSync(bin, `#!/bin/sh
if [ "$1" = "show" ]; then
  cat "${stateFile}"
  exit 0
fi
exit 1
`, { mode: 0o755 });
  try {
    const runner = createSystemdRunner({ systemctl: bin });
    assert.equal(runner.mode, 'systemd');

    fs.writeFileSync(stateFile, [
      'LoadState=loaded',
      'ActiveState=inactive',
      'Result=success',
      'ExecMainStatus=0',
      'ExecMainStartTimestampMonotonic=0',
      'ExecMainExitTimestamp='
    ].join('\n'));
    assert.deepEqual(await runner.getStatus(), {
      available: true, running: false, last_result: null, last_finished_at: null
    });

    fs.writeFileSync(stateFile, [
      'LoadState=loaded',
      'ActiveState=activating',
      'Result=success',
      'ExecMainStatus=0',
      'ExecMainStartTimestampMonotonic=12345',
      'ExecMainExitTimestamp='
    ].join('\n'));
    assert.deepEqual(await runner.getStatus(), {
      available: true, running: true, last_result: null, last_finished_at: null
    });

    fs.writeFileSync(stateFile, [
      'LoadState=loaded',
      'ActiveState=inactive',
      'Result=success',
      'ExecMainStatus=0',
      'ExecMainStartTimestampMonotonic=12345',
      'ExecMainExitTimestamp=Fri 2026-11-20 20:10:00 UTC'
    ].join('\n'));
    assert.deepEqual(await runner.getStatus(), {
      available: true, running: false, last_result: 'ok', last_finished_at: '2026-11-20T20:10:00.000Z'
    });

    fs.writeFileSync(stateFile, [
      'LoadState=loaded',
      'ActiveState=failed',
      'Result=exit-code',
      'ExecMainStatus=1',
      'ExecMainStartTimestampMonotonic=99999',
      'ExecMainExitTimestamp=Fri 2026-11-20 20:12:00 UTC'
    ].join('\n'));
    assert.deepEqual(await runner.getStatus(), {
      available: true, running: false, last_result: 'failed', last_finished_at: '2026-11-20T20:12:00.000Z'
    });

    fs.writeFileSync(stateFile, [
      'LoadState=loaded',
      'ActiveState=failed',
      'Result=exit-code',
      'ExecMainStatus=75',
      'ExecMainStartTimestampMonotonic=99999',
      'ExecMainExitTimestamp=Fri 2026-11-20 20:13:00 UTC'
    ].join('\n'));
    assert.deepEqual(await runner.getStatus(), {
      available: true, running: false, last_result: 'busy', last_finished_at: '2026-11-20T20:13:00.000Z'
    });

    fs.writeFileSync(stateFile, 'LoadState=not-found\nActiveState=inactive\n');
    assert.deepEqual(await runner.getStatus(), {
      available: false, running: false, last_result: null, last_finished_at: null
    });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
