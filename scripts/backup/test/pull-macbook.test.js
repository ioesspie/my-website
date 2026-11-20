'use strict';

// Automated tests for Task 2B: OCI Object Storage -> MacBook pull, --deep validation,
// local retention, lock concurrency, and offline disaster recovery.
// Uses an in-process mock HTTP server simulating OCI Object Storage (api_key auth).
// IMPORTANT: Never use spawnSync against an in-process mock HTTP server; always use async spawn.
//   Run: npm run test:backup

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { spawn } = require('child_process');
const Database = require('better-sqlite3');

const { loadConfig } = require('../lib/config');
const { createBackup } = require('../lib/create');
const { acquireLock } = require('../lib/lock');
const fmt = require('../lib/format');
const log = require('../lib/log');
log.info = () => {};
log.warn = () => {};
log.error = () => {};

const {
  verifyHttpSignature,
  parseSignatureHeader,
  md5Base64,
  sha256Hex
} = require('../lib/oci');

const {
  objectKeyFor,
  UPLOAD_ORDER
} = require('../transfer-oci');

const {
  loadMacbookEnvFiles,
  loadMacbookConfig,
  loadMacbookOciConfig,
  readPullStatus,
  listLocalSetIds,
  runPullMacbook
} = require('../pull-macbook');

const REPO = path.resolve(__dirname, '..', '..', '..');
const PULL_CLI = path.join(__dirname, '..', 'pull-macbook.js');
const RESTORE_CLI = path.join(__dirname, '..', 'restore.js');

const API_KEYS = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
});

/**
 * Async child process runner (never blocks the event loop so in-process mock HTTP server stays responsive).
 */
function runCliAsync(scriptPath, args, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [scriptPath, ...args], {
      cwd: REPO,
      env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, ...env },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    const out = [];
    const err = [];
    child.stdout.on('data', (d) => out.push(d));
    child.stderr.on('data', (d) => err.push(d));
    child.on('error', reject);
    child.on('close', (code) => {
      resolve({
        code,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8')
      });
    });
  });
}

/**
 * In-process mock OCI Object Storage HTTP server (api_key HTTP Signature v1).
 * Tracks every HTTP method received so tests can assert ZERO PUT/DELETE requests.
 */
async function startMockOciServer(opts = {}) {
  const objects = new Map(); // key: objectName -> { buf, contentMd5, contentType, timeCreated, timeModified, etag }
  const requests = [];       // { method, pathname, objectName }

  const namespace = opts.namespace || 'testns';
  const bucket = opts.bucket || 'testbucket';
  const tenancyOcid = opts.tenancyOcid || 'ocid1.tenancy.oc1..mocktenancy';
  const userOcid = opts.userOcid || 'ocid1.user.oc1..mockreadonlyuser';
  const apiFingerprint = opts.apiFingerprint || 'aa:bb:cc:dd:ee:ff:00:11:22:33:44:55:66:77:88:99';
  const expectedApiKeyId = `${tenancyOcid}/${userOcid}/${apiFingerprint}`;

  let failHook = null;       // (reqInfo) => { statusCode, body } | 'drop' | null
  let tamperHook = null;     // (objectName, storedObj) => { body, contentMd5, contentLength } | null

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const u = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
      const pathAndQuery = `${u.pathname}${u.search || ''}`;

      const bucketPrefix = `/n/${encodeURIComponent(namespace)}/b/${encodeURIComponent(bucket)}/o`;
      const rawObjectPath = u.pathname.startsWith(`${bucketPrefix}/`)
        ? u.pathname.slice(bucketPrefix.length + 1)
        : '';
      const objectName = rawObjectPath ? rawObjectPath.split('/').map(decodeURIComponent).join('/') : null;

      requests.push({ method: req.method, pathname: u.pathname, objectName });

      // Verify OCI HTTP Signature v1 (api_key only)
      const parsedSig = parseSignatureHeader(req.headers.authorization);
      if (!parsedSig || parsedSig.keyId !== expectedApiKeyId) {
        res.writeHead(401, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ code: 'NotAuthenticated', message: 'Invalid or missing api_key signature' }));
      }
      const sigCheck = verifyHttpSignature({
        method: req.method,
        pathAndQuery,
        headers: req.headers,
        publicKeyPem: API_KEYS.publicKey,
        body: req.method === 'PUT' || req.method === 'POST' ? body : null
      });
      if (!sigCheck.valid) {
        res.writeHead(401, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ code: 'NotAuthenticated', message: sigCheck.reason }));
      }

      // Strictly forbid write/delete on this read-only mock (and record in requests[])
      if (req.method === 'PUT' || req.method === 'DELETE' || req.method === 'POST') {
        res.writeHead(403, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ code: 'NotAuthorized', message: 'Read-only IAM user cannot mutate bucket' }));
      }

      if (failHook) {
        const injected = failHook({ method: req.method, pathname: u.pathname, objectName });
        if (injected === 'drop') {
          req.socket.destroy();
          return;
        }
        if (injected) {
          res.writeHead(injected.statusCode, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ message: injected.body || 'injected error' }));
        }
      }

      if (!u.pathname.startsWith(bucketPrefix)) {
        res.writeHead(404, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ code: 'BucketNotFound' }));
      }

      // ListObjects: GET /n/:ns/b/:bkt/o
      if (u.pathname === bucketPrefix && req.method === 'GET') {
        const prefix = u.searchParams.get('prefix') || '';
        const start = u.searchParams.get('start') || '';
        const limit = Number(u.searchParams.get('limit') || 100);
        const sortedNames = [...objects.keys()]
          .filter((name) => name.startsWith(prefix) && (!start || name >= start))
          .sort();
        const pageNames = sortedNames.slice(0, limit);
        const nextStartWith = sortedNames.length > limit ? sortedNames[limit] : undefined;
        const list = pageNames.map((name) => {
          const o = objects.get(name);
          return {
            name,
            size: o.buf.length,
            md5: o.contentMd5,
            timeCreated: o.timeCreated,
            timeModified: o.timeModified
          };
        });
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify(nextStartWith ? { objects: list, nextStartWith } : { objects: list }));
      }

      // GET / HEAD object
      const stored = objects.get(objectName);
      if (!stored) {
        res.writeHead(404, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ code: 'ObjectNotFound', objectName }));
      }

      if (req.method === 'HEAD') {
        res.writeHead(200, {
          'content-length': String(stored.buf.length),
          'content-md5': stored.contentMd5,
          'opc-content-md5': stored.contentMd5,
          etag: stored.etag,
          'last-modified': new Date(stored.timeModified).toUTCString()
        });
        return res.end();
      }

      if (req.method === 'GET') {
        let outBuf = stored.buf;
        let outMd5 = stored.contentMd5;
        let outLen = stored.buf.length;
        if (tamperHook) {
          const tampered = tamperHook(objectName, stored);
          if (tampered) {
            if (tampered.body !== undefined) outBuf = tampered.body;
            if (tampered.contentMd5 !== undefined) outMd5 = tampered.contentMd5;
            if (tampered.contentLength !== undefined) outLen = tampered.contentLength;
          }
        }
        res.writeHead(200, {
          'content-type': stored.contentType,
          'content-length': String(outLen),
          'content-md5': outMd5,
          'opc-content-md5': outMd5,
          etag: stored.etag,
          'last-modified': new Date(stored.timeModified).toUTCString()
        });
        return res.end(outBuf);
      }

      res.writeHead(405);
      res.end();
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  return {
    baseUrl,
    namespace,
    bucket,
    tenancyOcid,
    userOcid,
    apiFingerprint,
    objects,
    requests,
    seedObject(objectName, buf, optsSeed = {}) {
      const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
      const nowIso = optsSeed.timeModified || new Date().toISOString();
      objects.set(objectName, {
        buf: b,
        contentMd5: md5Base64(b),
        contentType: optsSeed.contentType || 'application/octet-stream',
        timeCreated: optsSeed.timeCreated || nowIso,
        timeModified: nowIso,
        etag: `"${sha256Hex(b).slice(0, 16)}"`
      });
    },
    seedBackupSet(prefix, setDir, setId, { omitFiles = [] } = {}) {
      for (const fileName of UPLOAD_ORDER) {
        if (omitFiles.includes(fileName)) continue;
        const buf = fs.readFileSync(path.join(setDir, fileName));
        this.seedObject(objectKeyFor(prefix, setId, fileName), buf);
      }
    },
    setFailHook(fn) { failHook = fn; },
    setTamperHook(fn) { tamperHook = fn; },
    async close() {
      await new Promise((resolve) => server.close(resolve));
    }
  };
}

/**
 * Create a realistic temp app DB + uploads and generate valid Task 1 backup sets.
 */
function makeSourceFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ioesspie-pull-src-'));
  const dbPath = path.join(root, 'live', 'portfolio.db');
  const uploadsDir = path.join(root, 'live', 'uploads');
  const stagingDir = path.join(root, 'staging');
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  fs.mkdirSync(path.join(uploadsDir, 'images'), { recursive: true });
  fs.mkdirSync(path.join(uploadsDir, 'audio'), { recursive: true });

  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  const migDir = path.join(REPO, 'migrations');
  db.exec('CREATE TABLE IF NOT EXISTS _migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, filename TEXT UNIQUE NOT NULL, applied_at TEXT NOT NULL)');
  for (const f of fs.readdirSync(migDir).filter((x) => x.endsWith('.sql')).sort()) {
    db.exec(fs.readFileSync(path.join(migDir, f), 'utf8'));
    db.prepare('INSERT INTO _migrations (filename, applied_at) VALUES (?, ?)').run(f, new Date().toISOString());
  }

  const posterBytes = Buffer.from('FAKE_PNG_POSTER_DATA_1234567890');
  const audioBytes = Buffer.from('FAKE_MP3_AUDIO_DATA_0987654321');
  fs.writeFileSync(path.join(uploadsDir, 'images', 'poster1.png'), posterBytes);
  fs.writeFileSync(path.join(uploadsDir, 'audio', 'track1.mp3'), audioBytes);
  // Set mtime slightly in the past so backup mtime cutoff always includes them
  const past = new Date(Date.now() - 10000);
  fs.utimesSync(path.join(uploadsDir, 'images', 'poster1.png'), past, past);
  fs.utimesSync(path.join(uploadsDir, 'audio', 'track1.mp3'), past, past);

  db.prepare(`INSERT INTO films (title, year, director, status, poster_path, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run('Stalker', 1979, 'Andrei Tarkovsky', 'published', '/uploads/images/poster1.png', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
  db.prepare(`INSERT INTO tracks (title, artist, audio_path, audio_format, is_current, created_at) VALUES (?, ?, ?, ?, 1, ?)`)
    .run('Analog Drift', 'Ioesspie', '/uploads/audio/track1.mp3', 'mp3', '2026-01-01T00:00:00Z');
  db.close();

  const srcCfg = loadConfig({
    DB_PATH: dbPath,
    UPLOADS_DIR: uploadsDir,
    BACKUP_DIR: stagingDir,
    BACKUP_REQUIRED_DESTINATIONS: 'none',
    BACKUP_LOCAL_KEEP: '20',
    BACKUP_MIN_FREE_MB: '0'
  });

  return {
    root,
    srcCfg,
    posterBytes,
    audioBytes,
    async makeSet(customId) {
      const res = await createBackup(srcCfg, { now: new Date() });
      const origDir = path.join(srcCfg.paths.sets, res.id);
      if (!customId || customId === res.id) {
        return { id: res.id, dir: origDir };
      }
      // Clone with a deterministic backup_id so tests can order multiple sets cleanly without sleeping
      const newDir = path.join(srcCfg.paths.sets, customId);
      fs.mkdirSync(newDir, { recursive: true });
      fs.copyFileSync(path.join(origDir, fmt.FILES.database), path.join(newDir, fmt.FILES.database));
      fs.copyFileSync(path.join(origDir, fmt.FILES.uploads), path.join(newDir, fmt.FILES.uploads));
      const manifest = fmt.readManifest(origDir);
      manifest.backup_id = customId;
      const manifestText = JSON.stringify(manifest, null, 2) + '\n';
      fs.writeFileSync(path.join(newDir, fmt.FILES.manifest), manifestText);
      const sums = fmt.formatChecksums([
        [fmt.FILES.manifest, sha256Hex(Buffer.from(manifestText, 'utf8'))],
        [fmt.FILES.database, manifest.database.sha256],
        [fmt.FILES.uploads, manifest.uploads.sha256]
      ]);
      fs.writeFileSync(path.join(newDir, fmt.FILES.checksums), sums);
      return { id: customId, dir: newDir };
    },
    cleanup() {
      fs.rmSync(root, { recursive: true, force: true });
    }
  };
}

function makePullEnv(mock, macDir, extra = {}) {
  const keyFile = path.join(path.dirname(macDir), 'readonly.pem');
  fs.writeFileSync(keyFile, API_KEYS.privateKey, { mode: 0o600 });
  return {
    OCI_AUTH_MODE: 'api_key',
    OCI_REGION: 'eu-frankfurt-1',
    OCI_NAMESPACE: mock.namespace,
    OCI_BUCKET: mock.bucket,
    OCI_PREFIX: 'ioesspie',
    OCI_ENDPOINT: mock.baseUrl,
    OCI_TENANCY_OCID: mock.tenancyOcid,
    OCI_USER_OCID: mock.userOcid,
    OCI_FINGERPRINT: mock.apiFingerprint,
    OCI_PRIVATE_KEY_PATH: keyFile,
    OCI_MAX_RETRIES: '1',
    OCI_RETRY_BASE_DELAY_MS: '10',
    MACBOOK_BACKUP_DIR: macDir,
    MACBOOK_KEEP_SETS: '5',
    MACBOOK_BACKUP_MIN_FREE_MB: '0',
    ...extra
  };
}

test('pull-macbook config safety: enforces MACBOOK_BACKUP_DIR guards, api_key mode, and ignores app secrets', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ioesspie-pull-cfg-'));
  try {
    assert.throws(() => loadMacbookConfig({}), /MACBOOK_BACKUP_DIR is required/);
    assert.throws(() => loadMacbookConfig({ MACBOOK_BACKUP_DIR: './relative/path' }), /must be an absolute path/);
    assert.throws(() => loadMacbookConfig({ MACBOOK_BACKUP_DIR: path.join(REPO, 'backups') }), /must be outside this repository/);
    assert.throws(() => loadMacbookConfig({ MACBOOK_BACKUP_DIR: '/var/lib/ioesspie/sub' }), /must not point into production path/);
    assert.throws(() => loadMacbookConfig({ MACBOOK_BACKUP_DIR: '/var/backups/ioesspie' }), /must not point into production path/);
    assert.throws(() => loadMacbookConfig({ MACBOOK_BACKUP_DIR: '/etc/ioesspie/x' }), /must not point into production path/);

    assert.throws(() => loadMacbookOciConfig({ OCI_AUTH_MODE: 'instance_principal' }), /requires OCI_AUTH_MODE=api_key/);

    const envFile = path.join(tmp, 'pull.env');
    fs.writeFileSync(envFile, [
      'SESSION_SECRET=super-secret-do-not-load',
      'RESEND_API_KEY=re_secret',
      'OCI_BUCKET=my-bucket',
      `MACBOOK_BACKUP_DIR=${path.join(tmp, 'mac-backups')}`,
      'MACBOOK_KEEP_SETS=4'
    ].join('\n'));
    const loadedEnv = {};
    loadMacbookEnvFiles([envFile], loadedEnv, { required: true });
    assert.equal(loadedEnv.SESSION_SECRET, undefined);
    assert.equal(loadedEnv.RESEND_API_KEY, undefined);
    assert.equal(loadedEnv.OCI_BUCKET, 'my-bucket');
    assert.equal(loadedEnv.MACBOOK_KEEP_SETS, '4');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('1. Successful download of complete sets, --deep validation, atomic publish, pull-status.json, and ZERO PUT/DELETE', async () => {
  const src = makeSourceFixture();
  const mock = await startMockOciServer();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ioesspie-pull-t1-'));
  const macDir = path.join(tmp, 'mac-backups');

  try {
    const s1 = await src.makeSet('20261110T030000Z-aaaa0001');
    const s2 = await src.makeSet('20261111T030000Z-aaaa0002');
    mock.seedBackupSet('ioesspie', s1.dir, s1.id);
    mock.seedBackupSet('ioesspie', s2.dir, s2.id);

    // Seed a stale .partial dir in tmp/ to verify it gets cleaned at start of run
    fs.mkdirSync(path.join(macDir, 'tmp', '20261109T030000Z-deadbeef.partial'), { recursive: true });

    const envObj = makePullEnv(mock, macDir);
    const envFile = path.join(tmp, 'macbook-pull.env');
    fs.writeFileSync(envFile, Object.entries(envObj).map(([k, v]) => `${k}=${v}`).join('\n') + '\n', { mode: 0o600 });

    // Test --dry-run via CLI first
    const dryRes = await runCliAsync(PULL_CLI, ['--require-env-from', envFile, '--dry-run', '--json']);
    assert.equal(dryRes.code, 0, dryRes.stderr);
    const dryJson = JSON.parse(dryRes.stdout);
    assert.deepEqual(dryJson.would_download_ids, [s1.id, s2.id]);
    assert.deepEqual(listLocalSetIds(loadMacbookConfig(envObj)), []);

    // Run actual sync via CLI
    const syncRes = await runCliAsync(PULL_CLI, ['--require-env-from', envFile, '--json']);
    assert.equal(syncRes.code, 0, syncRes.stderr);
    const syncJson = JSON.parse(syncRes.stdout);
    assert.deepEqual(syncJson.downloaded_ids, [s1.id, s2.id]);
    assert.deepEqual(syncJson.kept_local_ids, [s1.id, s2.id]);
    assert.deepEqual(syncJson.cleaned_stale_tmp, ['20261109T030000Z-deadbeef.partial']);

    // Assert ZERO PUT or DELETE requests were ever sent to OCI
    const mutations = mock.requests.filter((r) => ['PUT', 'DELETE', 'POST'].includes(r.method));
    assert.equal(mutations.length, 0, `Expected 0 mutating OCI requests, saw: ${JSON.stringify(mutations)}`);

    // Verify pull-status.json and restrictive permissions
    const status = readPullStatus(loadMacbookConfig(envObj));
    assert.equal(status.last_run.result, 'success');
    assert.deepEqual(status.local_set_ids, [s1.id, s2.id]);
    assert.equal(fs.statSync(path.join(macDir, 'sets')).mode & 0o777, 0o700);
    assert.equal(fs.statSync(path.join(macDir, 'pull-status.json')).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.join(macDir, 'sets', s1.id, 'SHA256SUMS')).mode & 0o777, 0o600);

    // Verify list and status subcommands
    const listRes = await runCliAsync(PULL_CLI, ['list', '--require-env-from', envFile, '--json']);
    assert.equal(listRes.code, 0, listRes.stderr);
    assert.equal(JSON.parse(listRes.stdout).sets.length, 2);

    const statusRes = await runCliAsync(PULL_CLI, ['status', '--require-env-from', envFile, '--json']);
    assert.equal(statusRes.code, 0, statusRes.stderr);
    assert.equal(JSON.parse(statusRes.stdout).last_run.result, 'success');
  } finally {
    await mock.close();
    src.cleanup();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('2. Incomplete remote sets (missing SHA256SUMS or manifest.json) are ignored', async () => {
  const src = makeSourceFixture();
  const mock = await startMockOciServer();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ioesspie-pull-t2-'));
  const macDir = path.join(tmp, 'mac-backups');

  try {
    const complete = await src.makeSet('20261110T030000Z-bbbb0001');
    const noSums = await src.makeSet('20261111T030000Z-bbbb0002');
    const noManifest = await src.makeSet('20261112T030000Z-bbbb0003');

    mock.seedBackupSet('ioesspie', complete.dir, complete.id);
    mock.seedBackupSet('ioesspie', noSums.dir, noSums.id, { omitFiles: ['SHA256SUMS'] });
    mock.seedBackupSet('ioesspie', noManifest.dir, noManifest.id, { omitFiles: ['manifest.json'] });

    const envObj = makePullEnv(mock, macDir);
    const macCfg = loadMacbookConfig(envObj);
    const ociCfg = loadMacbookOciConfig(envObj);
    const res = await runPullMacbook({ macCfg, ociCfg });

    assert.deepEqual(res.downloaded_ids, [complete.id]);
    assert.deepEqual(res.ignored_incomplete_ids.sort(), [noSums.id, noManifest.id].sort());
    assert.deepEqual(listLocalSetIds(macCfg), [complete.id]);
  } finally {
    await mock.close();
    src.cleanup();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('3. Repeated sync is idempotent (skips already-downloaded sets)', async () => {
  const src = makeSourceFixture();
  const mock = await startMockOciServer();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ioesspie-pull-t3-'));
  const macDir = path.join(tmp, 'mac-backups');

  try {
    const s1 = await src.makeSet('20261110T030000Z-cccc0001');
    mock.seedBackupSet('ioesspie', s1.dir, s1.id);

    const envObj = makePullEnv(mock, macDir);
    const macCfg = loadMacbookConfig(envObj);
    const ociCfg = loadMacbookOciConfig(envObj);

    const r1 = await runPullMacbook({ macCfg, ociCfg });
    assert.deepEqual(r1.downloaded_ids, [s1.id]);

    const reqCountBefore = mock.requests.length;
    const r2 = await runPullMacbook({ macCfg, ociCfg });
    assert.deepEqual(r2.downloaded_ids, []);
    assert.deepEqual(r2.skipped_existing_ids, [s1.id]);

    // Second run should only call listObjects (no per-object GETs)
    const secondRunReqs = mock.requests.slice(reqCountBefore);
    const objectGets = secondRunReqs.filter((r) => r.objectName !== null);
    assert.equal(objectGets.length, 0, `Expected 0 object GETs on idempotent sync, got ${objectGets.length}`);
  } finally {
    await mock.close();
    src.cleanup();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('4. Interrupted download / corrupt uploads.tar.gz / tampered SHA256SUMS rejected without touching existing valid sets', async () => {
  const src = makeSourceFixture();
  const mock = await startMockOciServer();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ioesspie-pull-t4-'));
  const macDir = path.join(tmp, 'mac-backups');

  try {
    const good = await src.makeSet('20261110T030000Z-dddd0001');
    const corruptUploads = await src.makeSet('20261111T030000Z-dddd0002');
    const tamperedSums = await src.makeSet('20261112T030000Z-dddd0003');
    const interrupted = await src.makeSet('20261113T030000Z-dddd0004');

    const envObj = makePullEnv(mock, macDir);
    const macCfg = loadMacbookConfig(envObj);
    const ociCfg = loadMacbookOciConfig(envObj);

    // Pull one good set first
    mock.seedBackupSet('ioesspie', good.dir, good.id);
    await runPullMacbook({ macCfg, ociCfg });
    assert.deepEqual(listLocalSetIds(macCfg), [good.id]);

    // 4a. Corrupt uploads.tar.gz (bytes modified in OCI with matching MD5 so it reaches validateSet)
    mock.seedBackupSet('ioesspie', corruptUploads.dir, corruptUploads.id);
    mock.seedObject(objectKeyFor('ioesspie', corruptUploads.id, 'uploads.tar.gz'), Buffer.from('CORRUPT_GZIP_DATA'));
    await assert.rejects(() => runPullMacbook({ macCfg, ociCfg }), /Validation failed|checksum mismatch/);
    assert.deepEqual(listLocalSetIds(macCfg), [good.id]);
    assert.deepEqual(fs.readdirSync(macCfg.paths.tmp), []);
    assert.equal(readPullStatus(macCfg).last_run.result, 'failure');

    // Remove bad set from mock, test 4b: tampered SHA256SUMS
    for (const f of UPLOAD_ORDER) mock.objects.delete(objectKeyFor('ioesspie', corruptUploads.id, f));
    mock.seedBackupSet('ioesspie', tamperedSums.dir, tamperedSums.id);
    mock.seedObject(
      objectKeyFor('ioesspie', tamperedSums.id, 'SHA256SUMS'),
      Buffer.from('0'.repeat(64) + '  manifest.json\n' + '0'.repeat(64) + '  portfolio.db\n' + '0'.repeat(64) + '  uploads.tar.gz\n')
    );
    await assert.rejects(() => runPullMacbook({ macCfg, ociCfg }), /Validation failed|checksum mismatch/);
    assert.deepEqual(listLocalSetIds(macCfg), [good.id]);
    assert.deepEqual(fs.readdirSync(macCfg.paths.tmp), []);

    // Remove tampered set from mock, test 4c: interrupted download (HTTP 500 on portfolio.db)
    for (const f of UPLOAD_ORDER) mock.objects.delete(objectKeyFor('ioesspie', tamperedSums.id, f));
    mock.seedBackupSet('ioesspie', interrupted.dir, interrupted.id);
    mock.setFailHook(({ objectName }) => (objectName && objectName.endsWith('portfolio.db') ? { statusCode: 500, body: 'network blip' } : null));
    await assert.rejects(() => runPullMacbook({ macCfg, ociCfg }), /HTTP 500/);
    assert.deepEqual(listLocalSetIds(macCfg), [good.id]);
    assert.deepEqual(fs.readdirSync(macCfg.paths.tmp), []);
    assert.ok(fs.readdirSync(macCfg.paths.failed).length >= 3);
  } finally {
    await mock.close();
    src.cleanup();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('5. MacBook retention: 7 remote sets keeps newest 5 valid local sets and prunes oldest 2; never prunes on download failure', async () => {
  const src = makeSourceFixture();
  const mock = await startMockOciServer();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ioesspie-pull-t5-'));
  const macDir = path.join(tmp, 'mac-backups');

  try {
    const ids = [
      '20261101T030000Z-eeee0001',
      '20261102T030000Z-eeee0002',
      '20261103T030000Z-eeee0003',
      '20261104T030000Z-eeee0004',
      '20261105T030000Z-eeee0005',
      '20261106T030000Z-eeee0006',
      '20261107T030000Z-eeee0007'
    ];
    const envObj = makePullEnv(mock, macDir, { MACBOOK_KEEP_SETS: '5' });
    const macCfg = loadMacbookConfig(envObj);
    const ociCfg = loadMacbookOciConfig(envObj);

    // First sync with 5 remote sets -> pulls all 5
    for (const id of ids.slice(0, 5)) {
      const s = await src.makeSet(id);
      mock.seedBackupSet('ioesspie', s.dir, s.id);
    }
    const r1 = await runPullMacbook({ macCfg, ociCfg });
    assert.deepEqual(r1.downloaded_ids, ids.slice(0, 5));
    assert.deepEqual(r1.pruned_local_ids, []);
    assert.deepEqual(listLocalSetIds(macCfg), ids.slice(0, 5));

    // Add 2 newer remote sets (7 total in OCI) -> pulls newest 2, prunes oldest 2 locally, keeps newest 5
    for (const id of ids.slice(5)) {
      const s = await src.makeSet(id);
      mock.seedBackupSet('ioesspie', s.dir, s.id);
    }
    const res = await runPullMacbook({ macCfg, ociCfg });
    assert.deepEqual(res.downloaded_ids, ids.slice(5));
    assert.deepEqual(res.pruned_local_ids, ids.slice(0, 2));
    assert.deepEqual(res.kept_local_ids, ids.slice(2));
    assert.deepEqual(listLocalSetIds(macCfg), ids.slice(2));

    // Now add an 8th remote set that is corrupt -> download fails -> existing 5 sets MUST NOT be pruned
    const s8 = await src.makeSet('20261108T030000Z-eeee0008');
    mock.seedBackupSet('ioesspie', s8.dir, s8.id);
    mock.seedObject(objectKeyFor('ioesspie', s8.id, 'portfolio.db'), Buffer.from('NOT_A_SQLITE_DB'));

    await assert.rejects(() => runPullMacbook({ macCfg, ociCfg }), /Validation failed|checksum mismatch/);
    assert.deepEqual(listLocalSetIds(macCfg), ids.slice(2));
  } finally {
    await mock.close();
    src.cleanup();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('6. Concurrent execution prevention (pull-macbook.lock -> exit 75)', async () => {
  const mock = await startMockOciServer();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ioesspie-pull-t6-'));
  const macDir = path.join(tmp, 'mac-backups');

  try {
    fs.mkdirSync(macDir, { recursive: true, mode: 0o700 });
    const envObj = makePullEnv(mock, macDir);
    const envFile = path.join(tmp, 'macbook-pull.env');
    fs.writeFileSync(envFile, Object.entries(envObj).map(([k, v]) => `${k}=${v}`).join('\n') + '\n', { mode: 0o600 });

    const release = acquireLock(path.join(macDir, 'pull-macbook.lock'));
    try {
      const cliRes = await runCliAsync(PULL_CLI, ['--require-env-from', envFile]);
      assert.equal(cliRes.code, 75, `Expected exit 75, got ${cliRes.code}: ${cliRes.stderr}`);
    } finally {
      release();
    }
  } finally {
    await mock.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('7. Offline Disaster Recovery: shut down mock OCI completely, then restore.js extract succeeds from MacBook set', async () => {
  const src = makeSourceFixture();
  const mock = await startMockOciServer();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ioesspie-pull-t7-'));
  const macDir = path.join(tmp, 'mac-backups');
  const restoreDest = path.join(tmp, 'restored');

  try {
    const s1 = await src.makeSet('20261115T030000Z-ffff0001');
    mock.seedBackupSet('ioesspie', s1.dir, s1.id);

    const envObj = makePullEnv(mock, macDir);
    const macCfg = loadMacbookConfig(envObj);
    const ociCfg = loadMacbookOciConfig(envObj);
    await runPullMacbook({ macCfg, ociCfg });

    // Shut down mock OCI server AND remove original Oracle source fixture completely!
    await mock.close();
    src.cleanup();

    const macSetDir = path.join(macCfg.paths.sets, s1.id);
    assert.ok(fs.existsSync(macSetDir));

    // Run restore.js extract completely offline into a fresh temp directory
    const restoreRes = await runCliAsync(RESTORE_CLI, ['extract', macSetDir, '--dest', restoreDest], {
      BACKUP_DIR: path.join(tmp, 'dummy-backup-dir'),
      DB_PATH: path.join(tmp, 'dummy-live', 'portfolio.db'),
      UPLOADS_DIR: path.join(tmp, 'dummy-live', 'uploads')
    });
    assert.equal(restoreRes.code, 0, `restore.js failed:\n${restoreRes.stdout}\n${restoreRes.stderr}`);

    // Verify restored SQLite DB and uploads bytes
    const restoredDbPath = path.join(restoreDest, 'portfolio.db');
    const restoredPoster = path.join(restoreDest, 'uploads', 'images', 'poster1.png');
    const restoredAudio = path.join(restoreDest, 'uploads', 'audio', 'track1.mp3');

    assert.ok(fs.existsSync(restoredDbPath));
    assert.deepEqual(fs.readFileSync(restoredPoster), src.posterBytes);
    assert.deepEqual(fs.readFileSync(restoredAudio), src.audioBytes);

    const db = new Database(restoredDbPath, { readonly: true });
    try {
      assert.equal(db.pragma('integrity_check', { simple: true }), 'ok');
      const films = db.prepare('SELECT title, director, poster_path FROM films').all();
      assert.equal(films.length, 1);
      assert.equal(films[0].title, 'Stalker');
      assert.equal(films[0].poster_path, '/uploads/images/poster1.png');
      const tracks = db.prepare('SELECT title, audio_path FROM tracks').all();
      assert.equal(tracks.length, 1);
      assert.equal(tracks[0].title, 'Analog Drift');
    } finally {
      db.close();
    }
  } finally {
    await mock.close().catch(() => {});
    src.cleanup();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
