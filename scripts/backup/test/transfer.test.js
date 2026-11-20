'use strict';

// Automated tests for Task 2A: Oracle VM -> OCI Object Storage upload, verification & cloud retention.
// Uses an in-process mock HTTP server simulating OCI Object Storage + OCI IMDSv2 / X509 Federation RPST.
// Runs completely offline in throw-away temporary directories.
//   Run: npm run test:backup

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const Database = require('better-sqlite3');

const { loadConfig } = require('../lib/config');
const { createBackup } = require('../lib/create');
const { acquireLock } = require('../lib/lock');
const store = require('../lib/store');
const fmt = require('../lib/format');
const { sha256File } = require('../lib/fsutil');
const log = require('../lib/log');
log.info = () => {};
log.warn = () => {};
log.error = () => {};

const {
  createOciClient,
  loadOciConfig,
  loadTransferEnvFiles,
  signHttpRequest,
  verifyHttpSignature,
  parseSignatureHeader,
  md5Base64,
  sha256Hex,
  redactSecrets
} = require('../lib/oci');

const {
  runTransferOci,
  discoverPendingSets,
  inspectRemoteSets,
  readTransferStatus,
  transferLockPath,
  objectKeyFor,
  UPLOAD_ORDER
} = require('../transfer-oci');

const REPO = path.resolve(__dirname, '..', '..', '..');
const TRANSFER_CLI = path.join(__dirname, '..', 'transfer-oci.js');
const WRAPPER_CLI = path.join(__dirname, '..', 'ioesspie-backup');

// Shared ephemeral RSA keypairs for fast test execution
const IMDS_KEYS = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
});

const API_KEYS = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
});

function derBase64ToSpkiPem(b64) {
  const clean = String(b64).replace(/\s+/g, '');
  const lines = clean.match(/.{1,64}/g) || [];
  return `-----BEGIN PUBLIC KEY-----\n${lines.join('\n')}\n-----END PUBLIC KEY-----\n`;
}

/**
 * Create a local in-process mock HTTP server simulating:
 *  - OCI IMDSv2: GET /opc/v2/identity/{cert.pem,key.pem,intermediate.pem} (requires Authorization: Bearer Oracle)
 *  - OCI Federation Auth: POST /v1/x509 (verifies HTTP Signature v1 against IMDS leaf key, mints RPST token bound to client session publicKey)
 *  - OCI Object Storage v2: PUT/GET/HEAD/DELETE /n/:ns/b/:bkt/o/:obj and GET /n/:ns/b/:bkt/o (paginated listObjects)
 *    with full RSA-SHA256 HTTP Signature v1 verification for both ST$<token> and <tenancy>/<user>/<fingerprint>.
 */
async function startMockOciServer(opts = {}) {
  const objects = new Map(); // key: objectName -> { buf, contentMd5, contentType, timeCreated, timeModified, etag }
  const tokens = new Map();  // key: tokenStr -> { publicKeyPem, expiresAtMs }
  const putHistory = [];     // array of objectNames in exact order received
  const deleteHistory = [];  // array of objectNames in exact order deleted
  const authRequests = [];
  const imdsRequests = [];

  const namespace = opts.namespace || 'testns';
  const bucket = opts.bucket || 'testbucket';
  const tenancyOcid = opts.tenancyOcid || 'ocid1.tenancy.oc1..mocktenancy';
  const userOcid = opts.userOcid || 'ocid1.user.oc1..mockuser';
  const apiFingerprint = opts.apiFingerprint || '11:22:33:44:55:66:77:88:99:aa:bb:cc:dd:ee:ff:00';
  const expectedApiKeyId = `${tenancyOcid}/${userOcid}/${apiFingerprint}`;

  let tokenTtlMs = opts.tokenTtlMs || 60 * 60 * 1000;
  let listPageSize = opts.listPageSize || 100;
  let tokenCounter = 0;
  let failHook = null;       // (reqInfo) => { statusCode, body } | null
  let tamperHook = null;     // (action, objectName, storedObj) => Buffer | { size, contentMd5 } | null

  // Synthetic leaf certificate PEM containing the IMDS public key DER + opc-tenant marker
  const leafCertPem =
    `# Subject: CN=instance, opc-tenant:${tenancyOcid}\n` +
    IMDS_KEYS.publicKey.replace('PUBLIC KEY', 'CERTIFICATE').replace('PUBLIC KEY', 'CERTIFICATE');

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const u = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
      const pathAndQuery = `${u.pathname}${u.search || ''}`;

      // 1. OCI IMDSv2 endpoints
      if (u.pathname.startsWith('/opc/v2/identity/')) {
        imdsRequests.push({ method: req.method, path: u.pathname, auth: req.headers.authorization });
        if (req.headers.authorization !== 'Bearer Oracle') {
          res.writeHead(401, { 'content-type': 'text/plain' });
          return res.end('Missing Authorization: Bearer Oracle');
        }
        const item = u.pathname.slice('/opc/v2/identity/'.length);
        if (item === 'cert.pem' || item === 'intermediate.pem') {
          res.writeHead(200, { 'content-type': 'text/plain' });
          return res.end(leafCertPem);
        }
        if (item === 'key.pem') {
          res.writeHead(200, { 'content-type': 'text/plain' });
          return res.end(IMDS_KEYS.privateKey);
        }
        res.writeHead(404);
        return res.end('Not found');
      }

      // 2. OCI X509 Federation Auth endpoint
      if (u.pathname === '/v1/x509' && req.method === 'POST') {
        const verify = verifyHttpSignature({
          method: req.method,
          pathAndQuery,
          headers: req.headers,
          publicKeyPem: IMDS_KEYS.publicKey,
          body
        });
        authRequests.push({ valid: verify.valid, keyId: verify.parsed && verify.parsed.keyId });
        if (!verify.valid) {
          res.writeHead(401, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ code: 'NotAuthenticated', message: verify.reason }));
        }
        const payload = JSON.parse(body.toString('utf8'));
        const sessionPubPem = derBase64ToSpkiPem(payload.publicKey);
        tokenCounter++;
        const expSec = Math.floor((Date.now() + tokenTtlMs) / 1000);
        const jwtHeader = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
        const jwtPayload = Buffer.from(JSON.stringify({ sub: 'instance', exp: expSec, jti: String(tokenCounter) })).toString('base64url');
        const token = `${jwtHeader}.${jwtPayload}.sig${tokenCounter}`;
        tokens.set(token, {
          publicKeyPem: sessionPubPem,
          expiresAtMs: Date.now() + tokenTtlMs
        });
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ token, expiresInMs: tokenTtlMs }));
      }

      // 3. Verify HTTP Signature v1 on all Object Storage requests
      const parsedSig = parseSignatureHeader(req.headers.authorization);
      if (!parsedSig) {
        res.writeHead(401, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ code: 'NotAuthenticated', message: 'Missing signature' }));
      }

      let pubKeyToVerify = null;
      if (parsedSig.keyId.startsWith('ST$')) {
        const rawTok = parsedSig.keyId.slice(3);
        const entry = tokens.get(rawTok);
        if (!entry || Date.now() >= entry.expiresAtMs) {
          res.writeHead(401, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ code: 'NotAuthenticated', message: 'RPST token expired or unknown' }));
        }
        pubKeyToVerify = entry.publicKeyPem;
      } else if (parsedSig.keyId === expectedApiKeyId) {
        pubKeyToVerify = API_KEYS.publicKey;
      } else {
        res.writeHead(401, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ code: 'NotAuthenticated', message: `Unknown keyId: ${parsedSig.keyId}` }));
      }

      const sigCheck = verifyHttpSignature({
        method: req.method,
        pathAndQuery,
        headers: req.headers,
        publicKeyPem: pubKeyToVerify,
        body: req.method === 'PUT' || req.method === 'POST' ? body : null
      });
      if (!sigCheck.valid) {
        res.writeHead(401, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ code: 'NotAuthenticated', message: sigCheck.reason }));
      }

      // Optional fault-injection hook for tests
      if (failHook) {
        const injected = failHook({ method: req.method, pathname: u.pathname, query: u.searchParams, headers: req.headers });
        if (injected) {
          res.writeHead(injected.statusCode, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ message: injected.body || 'injected error' }));
        }
      }

      const bucketPrefix = `/n/${encodeURIComponent(namespace)}/b/${encodeURIComponent(bucket)}/o`;
      if (!u.pathname.startsWith(bucketPrefix)) {
        res.writeHead(404, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ code: 'BucketNotFound' }));
      }

      // 3a. ListObjects: GET /n/:ns/b/:bkt/o
      if (u.pathname === bucketPrefix && req.method === 'GET') {
        const prefix = u.searchParams.get('prefix') || '';
        const start = u.searchParams.get('start') || '';
        const limit = Number(u.searchParams.get('limit') || listPageSize);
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

      // 3b. Object operations: /n/:ns/b/:bkt/o/:objectName
      const rawObjectPath = u.pathname.slice(bucketPrefix.length + 1);
      const objectName = rawObjectPath.split('/').map(decodeURIComponent).join('/');

      if (req.method === 'PUT') {
        const expectedMd5 = md5Base64(body);
        const clientMd5 = req.headers['content-md5'];
        if (!clientMd5 || clientMd5 !== expectedMd5) {
          res.writeHead(400, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ code: 'UnmatchedContentMD5', expectedMd5, clientMd5 }));
        }
        const nowIso = new Date().toISOString();
        const etag = `"${sha256Hex(body).slice(0, 16)}"`;
        objects.set(objectName, {
          buf: Buffer.from(body),
          contentMd5: expectedMd5,
          contentType: req.headers['content-type'] || 'application/octet-stream',
          timeCreated: nowIso,
          timeModified: nowIso,
          etag
        });
        putHistory.push(objectName);
        res.writeHead(200, {
          etag,
          'opc-content-md5': expectedMd5,
          'last-modified': new Date(nowIso).toUTCString()
        });
        return res.end();
      }

      if (req.method === 'HEAD') {
        const stored = objects.get(objectName);
        if (!stored) {
          res.writeHead(404);
          return res.end();
        }
        let size = stored.buf.length;
        let contentMd5 = stored.contentMd5;
        if (tamperHook) {
          const t = tamperHook('HEAD', objectName, stored);
          if (t && t.size !== undefined) size = t.size;
          if (t && t.contentMd5 !== undefined) contentMd5 = t.contentMd5;
        }
        res.writeHead(200, {
          'content-length': String(size),
          'content-md5': contentMd5,
          'opc-content-md5': contentMd5,
          etag: stored.etag,
          'last-modified': new Date(stored.timeModified).toUTCString()
        });
        return res.end();
      }

      if (req.method === 'GET') {
        const stored = objects.get(objectName);
        if (!stored) {
          res.writeHead(404, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ code: 'ObjectNotFound' }));
        }
        let outBuf = stored.buf;
        if (tamperHook) {
          const t = tamperHook('GET', objectName, stored);
          if (Buffer.isBuffer(t)) outBuf = t;
        }
        res.writeHead(200, {
          'content-length': String(outBuf.length),
          'content-md5': stored.contentMd5,
          'opc-content-md5': stored.contentMd5,
          'content-type': stored.contentType,
          etag: stored.etag,
          'last-modified': new Date(stored.timeModified).toUTCString()
        });
        return res.end(outBuf);
      }

      if (req.method === 'DELETE') {
        if (!objects.has(objectName)) {
          res.writeHead(404, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ code: 'ObjectNotFound' }));
        }
        objects.delete(objectName);
        deleteHistory.push(objectName);
        res.writeHead(204);
        return res.end();
      }

      res.writeHead(405);
      res.end();
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  return {
    server,
    port,
    baseUrl,
    imdsUrl: `${baseUrl}/opc/v2/identity`,
    authUrl: baseUrl,
    endpoint: baseUrl,
    namespace,
    bucket,
    tenancyOcid,
    userOcid,
    apiFingerprint,
    objects,
    tokens,
    putHistory,
    deleteHistory,
    authRequests,
    imdsRequests,
    setFailHook(fn) { failHook = fn; },
    setTamperHook(fn) { tamperHook = fn; },
    setTokenTtlMs(ms) { tokenTtlMs = ms; },
    setListPageSize(n) { listPageSize = n; },
    close() {
      return new Promise((resolve) => server.close(resolve));
    }
  };
}

/** Build a temporary SQLite + uploads backup fixture matching Task 1. */
function makeFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oci-transfer-test-'));
  const dbPath = path.join(root, 'var-lib', 'portfolio.db');
  const uploadsDir = path.join(root, 'var-lib', 'uploads');
  const backupDir = path.join(root, 'backups');
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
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

  const imgPath = path.join(uploadsDir, 'images', 'cover.jpg');
  fs.writeFileSync(imgPath, crypto.randomBytes(2048));
  const past = new Date('2026-01-01T00:00:00Z');
  fs.utimesSync(imgPath, past, past);

  db.prepare("INSERT INTO films(title,review,poster_path,status) VALUES ('Film 1','Review','/uploads/images/cover.jpg','published')").run();

  const env = (extra = {}) => ({
    DB_PATH: dbPath,
    UPLOADS_DIR: uploadsDir,
    BACKUP_DIR: backupDir,
    BACKUP_MIN_FREE_MB: '1',
    BACKUP_LOCAL_KEEP: '10',
    BACKUP_REQUIRED_DESTINATIONS: 'oci',
    ...extra
  });

  return {
    root,
    dbPath,
    uploadsDir,
    backupDir,
    db,
    env,
    cfg: (extra) => loadConfig(env(extra)),
    cleanup() {
      try { db.close(); } catch (e) { /* */ }
      fs.rmSync(root, { recursive: true, force: true });
    }
  };
}

// ---------------------------------------------------------------------------
// 1. OCI HTTP Signature v1 (api_key & instance_principal) + Client Operations
// ---------------------------------------------------------------------------
test('OCI HTTP Signature v1 generation & verification works for both api_key and instance_principal modes', async () => {
  const mock = await startMockOciServer({ listPageSize: 2 });
  try {
    // 1A. Direct unit test of signHttpRequest / verifyHttpSignature
    const apiKeyId = `${mock.tenancyOcid}/${mock.userOcid}/${mock.apiFingerprint}`;
    const bodyBuf = Buffer.from('hello oci object storage', 'utf8');
    const signedPut = signHttpRequest({
      method: 'PUT',
      url: `${mock.endpoint}/n/${mock.namespace}/b/${mock.bucket}/o/test.bin`,
      headers: { 'content-type': 'application/octet-stream', 'content-md5': md5Base64(bodyBuf) },
      body: bodyBuf,
      keyId: apiKeyId,
      privateKeyPem: API_KEYS.privateKey
    });

    const verifiedPut = verifyHttpSignature({
      method: 'PUT',
      pathAndQuery: `/n/${mock.namespace}/b/${mock.bucket}/o/test.bin`,
      headers: signedPut.headers,
      publicKeyPem: API_KEYS.publicKey,
      body: bodyBuf
    });
    assert.equal(verifiedPut.valid, true);
    assert.equal(verifiedPut.parsed.keyId, apiKeyId);

    // Tampered body must fail verification
    const tamperedVerify = verifyHttpSignature({
      method: 'PUT',
      pathAndQuery: `/n/${mock.namespace}/b/${mock.bucket}/o/test.bin`,
      headers: signedPut.headers,
      publicKeyPem: API_KEYS.publicKey,
      body: Buffer.from('tampered body', 'utf8')
    });
    assert.equal(tamperedVerify.valid, false);

    // 1B. Full client test in instance_principal mode (IMDSv2 + RPST token exchange + caching + refresh)
    const ipClient = createOciClient({
      authMode: 'instance_principal',
      region: 'eu-frankfurt-1',
      namespace: mock.namespace,
      bucket: mock.bucket,
      endpoint: mock.endpoint,
      imdsUrl: mock.imdsUrl,
      authUrl: mock.authUrl,
      retryBaseDelayMs: 5
    });

    await ipClient.putObject('ioesspie/obj1.txt', Buffer.from('one'));
    await ipClient.putObject('ioesspie/obj2.txt', Buffer.from('two'));
    await ipClient.putObject('ioesspie/obj3.txt', Buffer.from('three'));

    assert.equal(mock.authRequests.length, 1, 'RPST token was cached and reused across requests');
    assert.equal(mock.imdsRequests.every((r) => r.auth === 'Bearer Oracle'), true, 'IMDSv2 requests sent Authorization: Bearer Oracle');

    // Pagination check (listPageSize = 2 for 3 objects => 2 pages)
    const listed = await ipClient.listObjects({ prefix: 'ioesspie/' });
    assert.equal(listed.length, 3);
    assert.equal(listed.pages, 2, 'listObjects followed nextStartWith pagination');

    // Test RPST token expiry and automatic refresh
    mock.setTokenTtlMs(120);
    ipClient.clearTokenCache();
    await ipClient.headObject('ioesspie/obj1.txt');
    assert.equal(mock.authRequests.length, 2);
    await new Promise((r) => setTimeout(r, 150));
    const got = await ipClient.getObject('ioesspie/obj1.txt');
    assert.equal(got.body.toString('utf8'), 'one');
    assert.equal(mock.authRequests.length, 3, 'expired RPST token was refreshed automatically');

    // 1C. Full client test in api_key mode (for MacBook Task 2B compatibility)
    const keyFile = path.join(os.tmpdir(), `oci-key-${process.pid}-${Date.now()}.pem`);
    fs.writeFileSync(keyFile, API_KEYS.privateKey, { mode: 0o600 });
    try {
      const apiCfg = loadOciConfig({
        OCI_AUTH_MODE: 'api_key',
        OCI_REGION: 'eu-frankfurt-1',
        OCI_NAMESPACE: mock.namespace,
        OCI_BUCKET: mock.bucket,
        OCI_ENDPOINT: mock.endpoint,
        OCI_TENANCY_OCID: mock.tenancyOcid,
        OCI_USER_OCID: mock.userOcid,
        OCI_FINGERPRINT: mock.apiFingerprint,
        OCI_PRIVATE_KEY_PATH: keyFile,
        OCI_RETRY_BASE_DELAY_MS: '5'
      });
      const apiClient = createOciClient(apiCfg);

      // Inject a transient 503 error on the first attempt to verify exponential backoff retry
      let transientCount = 0;
      mock.setFailHook(({ method }) => {
        if (method === 'GET' && transientCount < 2) {
          transientCount++;
          return { statusCode: 503, body: 'Service Unavailable' };
        }
        return null;
      });

      const resGet = await apiClient.getObject('ioesspie/obj2.txt');
      assert.equal(resGet.body.toString('utf8'), 'two');
      assert.equal(transientCount, 2, 'retried transient 503 errors');
      mock.setFailHook(null);

      const headBefore = await apiClient.headObject('ioesspie/obj3.txt');
      assert.equal(headBefore.exists, true);
      assert.equal(headBefore.size, 5);
      await apiClient.deleteObject('ioesspie/obj3.txt');
      const headAfter = await apiClient.headObject('ioesspie/obj3.txt');
      assert.equal(headAfter.exists, false);
    } finally {
      fs.rmSync(keyFile, { force: true });
    }

    // 1D. Redaction check
    const sampleSecret = `Auth: Signature version="1",keyId="ST$secret.jwt.token",signature="abc" ${API_KEYS.privateKey}`;
    const redacted = redactSecrets(sampleSecret);
    assert.ok(!redacted.includes('secret.jwt.token'));
    assert.ok(!redacted.includes('BEGIN PRIVATE KEY'));
  } finally {
    await mock.close();
  }
});

// ---------------------------------------------------------------------------
// 2. Ordered Upload (SHA256SUMS last), Read-Back Verification & Marker Creation
// ---------------------------------------------------------------------------
test('uploads pending set in strict order (SHA256SUMS last), verifies remote read-back & HEAD MD5, and creates state/<id>.oci.json', async () => {
  const fx = makeFixture();
  const mock = await startMockOciServer();
  try {
    const cfg = fx.cfg();
    const set = await createBackup(cfg);

    const ociCfg = loadOciConfig({
      OCI_AUTH_MODE: 'instance_principal',
      OCI_REGION: 'eu-frankfurt-1',
      OCI_NAMESPACE: mock.namespace,
      OCI_BUCKET: mock.bucket,
      OCI_PREFIX: 'ioesspie',
      OCI_ENDPOINT: mock.endpoint,
      OCI_IMDS_URL: mock.imdsUrl,
      OCI_AUTH_URL: mock.authUrl,
      OCI_RETRY_BASE_DELAY_MS: '5'
    });

    const result = await runTransferOci({ cfg, ociCfg });
    assert.deepEqual(result.uploaded_ids, [set.id]);
    assert.deepEqual(result.verified_ids, [set.id]);
    assert.equal(result.pending_remaining, 0);

    // Verify exact upload order: uploads.tar.gz, portfolio.db, manifest.json, and SHA256SUMS LAST
    const expectedKeys = UPLOAD_ORDER.map((f) => objectKeyFor('ioesspie', set.id, f));
    assert.deepEqual(mock.putHistory, expectedKeys, 'files were uploaded in strict order with SHA256SUMS last');
    assert.equal(mock.putHistory[mock.putHistory.length - 1], `ioesspie/${set.id}/SHA256SUMS`);

    // Verify Task 1 state/<id>.oci.json marker was created and matches local SHA256SUMS
    assert.equal(await store.isVerifiedAt(cfg, set.id, 'oci'), true);
    const marker = store.readMarker(cfg, set.id, 'oci');
    assert.equal(marker.backup_id, set.id);
    assert.equal(marker.destination, 'oci');
    assert.equal(marker.checksums_sha256, await sha256File(path.join(set.dir, 'SHA256SUMS')));
    assert.equal(marker.remote_ref, `oci://${mock.namespace}/${mock.bucket}/ioesspie/${set.id}`);

    // Verify sanitized transfer-status.json
    const st = readTransferStatus(cfg);
    assert.equal(st.destination, 'oci');
    assert.equal(st.scope, 'offsite_transfer');
    assert.equal(st.last_run.result, 'success');
    assert.deepEqual(st.last_run.uploaded_ids, [set.id]);
    assert.equal(st.local_backup_status.valid_sets_staged, 1);
    assert.equal(st.local_backup_status.last_local_success_id, set.id);
  } finally {
    await mock.close();
    fx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 3. Interrupted Upload Mid-Transfer -> No Marker -> Next Run Retries & Succeeds
// ---------------------------------------------------------------------------
test('interrupted upload mid-transfer writes no oci marker, leaves set pending, and succeeds on next retry run', async () => {
  const fx = makeFixture();
  const mock = await startMockOciServer();
  try {
    const cfg = fx.cfg();
    const set = await createBackup(cfg);

    const ociCfg = loadOciConfig({
      OCI_AUTH_MODE: 'instance_principal',
      OCI_REGION: 'eu-frankfurt-1',
      OCI_NAMESPACE: mock.namespace,
      OCI_BUCKET: mock.bucket,
      OCI_PREFIX: 'ioesspie',
      OCI_ENDPOINT: mock.endpoint,
      OCI_IMDS_URL: mock.imdsUrl,
      OCI_AUTH_URL: mock.authUrl,
      OCI_MAX_RETRIES: '0',
      OCI_RETRY_BASE_DELAY_MS: '5'
    });

    // Fail when uploading manifest.json (after uploads.tar.gz and portfolio.db succeeded, before SHA256SUMS)
    mock.setFailHook(({ method, pathname }) => {
      if (method === 'PUT' && pathname.endsWith('/manifest.json')) {
        return { statusCode: 500, body: 'Simulated network drop mid-transfer' };
      }
      return null;
    });

    await assert.rejects(
      () => runTransferOci({ cfg, ociCfg }),
      /failed with HTTP 500/
    );

    // No state/<id>.oci.json marker may exist
    assert.equal(await store.isVerifiedAt(cfg, set.id, 'oci'), false);
    assert.equal(store.readMarker(cfg, set.id, 'oci'), null);

    // Remote prefix exists partially (missing manifest.json and SHA256SUMS) and is classified as incomplete
    const client = createOciClient(ociCfg);
    const snap = await inspectRemoteSets(client, ociCfg);
    assert.deepEqual(snap.completeIds, [], 'partial upload is NOT counted as a complete remote set');
    assert.equal(snap.incompleteSets.length, 1);
    assert.equal(snap.incompleteSets[0].id, set.id);

    // Status records failure without corrupting local status.json
    const st = readTransferStatus(cfg);
    assert.equal(st.last_run.result, 'failure');
    assert.equal(st.last_run.failed_id, set.id);

    // Clear fault hook and run again -> retries pending set cleanly and succeeds
    mock.setFailHook(null);
    const retryRes = await runTransferOci({ cfg, ociCfg });
    assert.deepEqual(retryRes.uploaded_ids, [set.id]);
    assert.equal(await store.isVerifiedAt(cfg, set.id, 'oci'), true);
    const snapAfter = await inspectRemoteSets(client, ociCfg);
    assert.deepEqual(snapAfter.completeIds, [set.id]);
    assert.equal(snapAfter.incompleteSets.length, 0);
  } finally {
    await mock.close();
    fx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 4. Tampered Remote SHA256SUMS or Size/Content-MD5 Mismatch -> Rejected
// ---------------------------------------------------------------------------
test('tampered remote SHA256SUMS or remote object size/Content-MD5 mismatch is rejected with no marker written', async () => {
  const fx = makeFixture();
  const mock = await startMockOciServer();
  try {
    const cfg = fx.cfg();
    const set = await createBackup(cfg);
    const ociCfg = loadOciConfig({
      OCI_AUTH_MODE: 'instance_principal',
      OCI_REGION: 'eu-frankfurt-1',
      OCI_NAMESPACE: mock.namespace,
      OCI_BUCKET: mock.bucket,
      OCI_PREFIX: 'ioesspie',
      OCI_ENDPOINT: mock.endpoint,
      OCI_IMDS_URL: mock.imdsUrl,
      OCI_AUTH_URL: mock.authUrl,
      OCI_RETRY_BASE_DELAY_MS: '5'
    });

    // Case A: Remote SHA256SUMS bytes corrupted on GET read-back
    mock.setTamperHook((action, objectName) => {
      if (action === 'GET' && objectName.endsWith('/SHA256SUMS')) {
        return Buffer.from('0'.repeat(64) + '  portfolio.db\n', 'utf8');
      }
      return null;
    });

    await assert.rejects(
      () => runTransferOci({ cfg, ociCfg }),
      /downloaded SHA256SUMS digest .* does not match local SHA256SUMS/
    );
    assert.equal(await store.isVerifiedAt(cfg, set.id, 'oci'), false, 'no marker written on SHA256SUMS tamper');

    // Case B: Remote portfolio.db reports wrong size in HEAD metadata
    mock.setTamperHook((action, objectName, stored) => {
      if (action === 'HEAD' && objectName.endsWith('/portfolio.db')) {
        return { size: stored.buf.length + 99, contentMd5: stored.contentMd5 };
      }
      return null;
    });

    await assert.rejects(
      () => runTransferOci({ cfg, ociCfg }),
      /remote size for portfolio\.db .* does not match local size/
    );
    assert.equal(await store.isVerifiedAt(cfg, set.id, 'oci'), false, 'no marker written on HEAD size mismatch');

    // Case C: Remote uploads.tar.gz reports wrong Content-MD5 in HEAD metadata
    mock.setTamperHook((action, objectName, stored) => {
      if (action === 'HEAD' && objectName.endsWith('/uploads.tar.gz')) {
        return { size: stored.buf.length, contentMd5: md5Base64(Buffer.from('wrong')) };
      }
      return null;
    });

    await assert.rejects(
      () => runTransferOci({ cfg, ociCfg }),
      /remote Content-MD5 for uploads\.tar\.gz .* does not match local Content-MD5/
    );
    assert.equal(await store.isVerifiedAt(cfg, set.id, 'oci'), false, 'no marker written on HEAD Content-MD5 mismatch');
  } finally {
    await mock.close();
    fx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 5. Incomplete Remote Set Detection & Grace Window Cleanup
// ---------------------------------------------------------------------------
test('incomplete remote sets are never counted as valid sets and are cleaned up only when past grace age', async () => {
  const fx = makeFixture();
  const mock = await startMockOciServer();
  try {
    const cfg = fx.cfg();
    const ociCfg = loadOciConfig({
      OCI_AUTH_MODE: 'instance_principal',
      OCI_REGION: 'eu-frankfurt-1',
      OCI_NAMESPACE: mock.namespace,
      OCI_BUCKET: mock.bucket,
      OCI_PREFIX: 'ioesspie',
      OCI_KEEP_SETS: '5',
      OCI_INCOMPLETE_MAX_AGE_HOURS: '24',
      OCI_ENDPOINT: mock.endpoint,
      OCI_IMDS_URL: mock.imdsUrl,
      OCI_AUTH_URL: mock.authUrl,
      OCI_RETRY_BASE_DELAY_MS: '5'
    });
    const client = createOciClient(ociCfg);

    // 1) Old abandoned incomplete prefix (48 hours old, missing SHA256SUMS) -> MUST be cleaned up
    const oldIncompleteId = '20260101T000000Z-dead0001';
    await client.putObject(`ioesspie/${oldIncompleteId}/uploads.tar.gz`, Buffer.from('partial-up'));
    await client.putObject(`ioesspie/${oldIncompleteId}/portfolio.db`, Buffer.from('partial-db'));
    const twoDaysAgoIso = new Date(Date.now() - 48 * 3600 * 1000).toISOString();
    mock.objects.get(`ioesspie/${oldIncompleteId}/uploads.tar.gz`).timeModified = twoDaysAgoIso;
    mock.objects.get(`ioesspie/${oldIncompleteId}/portfolio.db`).timeModified = twoDaysAgoIso;

    // 2) Recent incomplete prefix (1 hour old, missing SHA256SUMS) -> MUST NOT be counted as valid AND MUST NOT be deleted yet
    const freshIncompleteId = '20261120T000000Z-dead0002';
    await client.putObject(`ioesspie/${freshIncompleteId}/uploads.tar.gz`, Buffer.from('recent-partial'));
    await client.putObject(`ioesspie/${freshIncompleteId}/manifest.json`, Buffer.from('{}'));
    const oneHourAgoIso = new Date(Date.now() - 1 * 3600 * 1000).toISOString();
    mock.objects.get(`ioesspie/${freshIncompleteId}/uploads.tar.gz`).timeModified = oneHourAgoIso;
    mock.objects.get(`ioesspie/${freshIncompleteId}/manifest.json`).timeModified = oneHourAgoIso;

    const snapBefore = await inspectRemoteSets(client, ociCfg);
    assert.deepEqual(snapBefore.completeIds, [], 'incomplete prefixes are never counted as valid complete sets');
    assert.equal(snapBefore.incompleteSets.length, 2);

    const set = await createBackup(cfg);
    const res = await runTransferOci({ cfg, ociCfg, client });
    assert.deepEqual(res.uploaded_ids, [set.id]);
    assert.deepEqual(res.kept_remote_ids, [set.id], 'never prunes when fewer than OCI_KEEP_SETS valid sets exist');
    assert.deepEqual(res.pruned_remote_ids, []);
    assert.deepEqual(res.cleaned_incomplete_ids, [oldIncompleteId], 'expired incomplete prefix was cleaned');
    assert.deepEqual(res.kept_incomplete_ids, [freshIncompleteId], 'fresh incomplete prefix within grace window was kept');
  } finally {
    await mock.close();
    fx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 6. Cloud Retention (7 sets -> keep newest 5, delete oldest 2; never prune on failed upload)
// ---------------------------------------------------------------------------
test('cloud retention keeps newest 5 valid remote sets, prunes oldest 2, never prunes on failed upload, and never deletes local sets/', async () => {
  const fx = makeFixture();
  const mock = await startMockOciServer();
  try {
    const cfg = fx.cfg({ BACKUP_LOCAL_KEEP: '10' });
    const ociCfg = loadOciConfig({
      OCI_AUTH_MODE: 'instance_principal',
      OCI_REGION: 'eu-frankfurt-1',
      OCI_NAMESPACE: mock.namespace,
      OCI_BUCKET: mock.bucket,
      OCI_PREFIX: 'ioesspie',
      OCI_KEEP_SETS: '5',
      OCI_INCOMPLETE_MAX_AGE_HOURS: '24',
      OCI_ENDPOINT: mock.endpoint,
      OCI_IMDS_URL: mock.imdsUrl,
      OCI_AUTH_URL: mock.authUrl,
      OCI_RETRY_BASE_DELAY_MS: '5'
    });
    const client = createOciClient(ociCfg);

    // Create 7 valid local backup sets with distinct chronological IDs
    const createdSets = [];
    for (let i = 0; i < 7; i++) {
      fx.db.prepare('INSERT INTO films(title,status) VALUES (?,?)').run(`Film ${i + 2}`, 'published');
      const s = await createBackup(cfg);
      createdSets.push(s);
    }
    const allIds = createdSets.map((s) => s.id).sort();
    assert.equal(allIds.length, 7);

    // Run transfer-oci: uploads all 7 sets, then prunes oldest 2 complete remote sets and keeps newest 5
    const res = await runTransferOci({ cfg, ociCfg, client });
    assert.deepEqual(res.uploaded_ids, allIds);
    assert.deepEqual(res.pruned_remote_ids, allIds.slice(0, 2), 'oldest 2 complete remote sets were pruned');
    assert.deepEqual(res.kept_remote_ids, allIds.slice(2), 'newest 5 complete remote sets were kept');

    // Confirm SHA256SUMS was deleted FIRST when pruning each old complete set
    const firstPrunedDeletes = mock.deleteHistory.filter((k) => k.startsWith(`ioesspie/${allIds[0]}/`));
    assert.equal(firstPrunedDeletes[0], `ioesspie/${allIds[0]}/SHA256SUMS`, 'SHA256SUMS deleted first during prune');

    // Confirm local staged sets in sets/ were NEVER deleted directly by transfer-oci.js!
    assert.deepEqual(store.listSetIds(cfg), allIds, 'local sets/ untouched by transfer-oci.js');

    // Confirm that if an upload fails on the 8th set, retention does NOT prune any existing remote set
    fx.db.prepare("INSERT INTO films(title,status) VALUES ('Film 9','published')").run();
    const eighthSet = await createBackup(cfg);
    mock.setFailHook(({ method, pathname }) => {
      if (method === 'PUT' && pathname.includes(eighthSet.id) && pathname.endsWith('/SHA256SUMS')) {
        return { statusCode: 500, body: 'Fail on 8th set SHA256SUMS' };
      }
      return null;
    });

    const deleteCountBefore = mock.deleteHistory.length;
    await assert.rejects(() => runTransferOci({ cfg, ociCfg, client }));
    assert.equal(mock.deleteHistory.length, deleteCountBefore, 'no remote sets pruned when an upload fails');
    const snap = await inspectRemoteSets(client, ociCfg);
    assert.deepEqual(snap.completeIds, allIds.slice(2), 'all 5 previously valid remote sets remain intact');
  } finally {
    await mock.close();
    fx.cleanup();
  }
});

function spawnAsync(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], ...opts });
    const out = [];
    const err = [];
    child.stdout.on('data', (d) => out.push(d));
    child.stderr.on('data', (d) => err.push(d));
    child.on('error', reject);
    child.on('close', (status) => {
      resolve({
        status,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8')
      });
    });
  });
}

// ---------------------------------------------------------------------------
// 7. Concurrent Execution Prevention (transfer-oci.lock -> 75; backup.lock retry)
// ---------------------------------------------------------------------------
test('concurrency: transfer-oci.lock returns exit 75 immediately; backup.lock contention retries and recovers cleanly', async () => {
  const fx = makeFixture();
  const mock = await startMockOciServer();
  try {
    const cfg = fx.cfg();
    const set = await createBackup(cfg);
    store.ensureLayout(cfg);

    const ociEnv = {
      ...fx.env(),
      OCI_AUTH_MODE: 'instance_principal',
      OCI_REGION: 'eu-frankfurt-1',
      OCI_NAMESPACE: mock.namespace,
      OCI_BUCKET: mock.bucket,
      OCI_PREFIX: 'ioesspie',
      OCI_ENDPOINT: mock.endpoint,
      OCI_IMDS_URL: mock.imdsUrl,
      OCI_AUTH_URL: mock.authUrl,
      OCI_LOCK_RETRY_ATTEMPTS: '10',
      OCI_LOCK_RETRY_DELAY_MS: '40'
    };

    // 7A. Hold transfer-oci.lock in a child process -> CLI run of transfer-oci.js must exit 75
    const lockModule = JSON.stringify(require.resolve('../lib/lock'));
    const tLockPath = transferLockPath(cfg);
    const holder = spawn(
      process.execPath,
      [
        '-e',
        `const { acquireLock } = require(${lockModule});
         const rel = acquireLock(${JSON.stringify(tLockPath)});
         process.stdout.write('HELD\\n');
         process.stdin.resume();
         process.stdin.on('end', () => { rel(); process.exit(0); });`
      ],
      { stdio: ['pipe', 'pipe', 'pipe'] }
    );
    const holderClose = new Promise((resolve) => holder.once('close', resolve));

    await new Promise((resolve) => {
      holder.stdout.on('data', (d) => {
        if (String(d).includes('HELD')) resolve();
      });
    });

    const lockedRun = await spawnAsync(process.execPath, [TRANSFER_CLI], {
      env: { ...process.env, ...ociEnv }
    });
    assert.equal(lockedRun.status, 75, `expected exit code 75 when transfer-oci.lock is held, got ${lockedRun.status}`);

    holder.stdin.end();
    await holderClose;

    // 7B. Hold backup.lock briefly in a child process while transfer-oci runs -> mark-transferred retries and succeeds
    const bLockPath = cfg.paths.lock;
    const bHolder = spawn(
      process.execPath,
      [
        '-e',
        `const { acquireLock } = require(${lockModule});
         const rel = acquireLock(${JSON.stringify(bLockPath)});
         process.stdout.write('BHELD\\n');
         setTimeout(() => { rel(); process.exit(0); }, 150);`
      ],
      { stdio: ['pipe', 'pipe', 'pipe'] }
    );
    const bHolderClose = new Promise((resolve) => bHolder.once('close', resolve));

    await new Promise((resolve) => {
      bHolder.stdout.on('data', (d) => {
        if (String(d).includes('BHELD')) resolve();
      });
    });

    const ociCfg = loadOciConfig(ociEnv);
    const res = await runTransferOci({ cfg, ociCfg });
    await bHolderClose;

    assert.deepEqual(res.verified_ids, [set.id], 'recovered after backup.lock was released');
    assert.equal(await store.isVerifiedAt(cfg, set.id, 'oci'), true);
  } finally {
    await mock.close();
    fx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 8. Env Isolation (App Secrets Ignored), --dry-run, and ioesspie-backup Wrapper
// ---------------------------------------------------------------------------
test('env file loading ignores app secrets, supports --dry-run/--json, and works via ioesspie-backup transfer-oci wrapper', async () => {
  const fx = makeFixture();
  const mock = await startMockOciServer();
  try {
    const cfg = fx.cfg();
    const set = await createBackup(cfg);

    const envDir = path.join(fx.root, 'etc-ioesspie');
    fs.mkdirSync(envDir, { recursive: true });
    const portfolioEnv = path.join(envDir, 'portfolio.env');
    const backupEnv = path.join(envDir, 'backup.env');
    const ociTransferEnv = path.join(envDir, 'oci-transfer.env');

    fs.writeFileSync(
      portfolioEnv,
      [
        `DB_PATH=${fx.dbPath}`,
        `UPLOADS_DIR=${fx.uploadsDir}`,
        'SESSION_SECRET=super-secret-do-not-load-123456',
        'RESEND_API_KEY=re_secret_api_key',
        'TURNSTILE_SECRET_KEY=cf_secret_key'
      ].join('\n') + '\n'
    );
    fs.writeFileSync(
      backupEnv,
      [
        `BACKUP_DIR=${fx.backupDir}`,
        'BACKUP_MIN_FREE_MB=1',
        'BACKUP_REQUIRED_DESTINATIONS=oci',
        'BACKUP_LOCAL_KEEP=2'
      ].join('\n') + '\n'
    );
    fs.writeFileSync(
      ociTransferEnv,
      [
        'OCI_AUTH_MODE=instance_principal',
        'OCI_REGION=eu-frankfurt-1',
        `OCI_NAMESPACE=${mock.namespace}`,
        `OCI_BUCKET=${mock.bucket}`,
        'OCI_PREFIX=ioesspie',
        'OCI_KEEP_SETS=5',
        `OCI_ENDPOINT=${mock.endpoint}`,
        `OCI_IMDS_URL=${mock.imdsUrl}`,
        `OCI_AUTH_URL=${mock.authUrl}`
      ].join('\n') + '\n'
    );

    // 8A. Verify loadTransferEnvFiles strips app secrets
    const targetEnv = {};
    const inherited = loadTransferEnvFiles([portfolioEnv], targetEnv, { required: true });
    loadTransferEnvFiles([backupEnv], targetEnv, { required: false, inherited });
    loadTransferEnvFiles([ociTransferEnv], targetEnv, { required: true, inherited });
    assert.equal(targetEnv.DB_PATH, fx.dbPath);
    assert.equal(targetEnv.BACKUP_DIR, fx.backupDir);
    assert.equal(targetEnv.OCI_BUCKET, mock.bucket);
    assert.equal(targetEnv.SESSION_SECRET, undefined, 'SESSION_SECRET never loaded');
    assert.equal(targetEnv.RESEND_API_KEY, undefined, 'RESEND_API_KEY never loaded');
    assert.equal(targetEnv.TURNSTILE_SECRET_KEY, undefined, 'TURNSTILE_SECRET_KEY never loaded');

    // 8B. Test ioesspie-backup transfer-oci --dry-run --json
    const dryRun = await spawnAsync(WRAPPER_CLI, ['transfer-oci', '--dry-run', '--json'], {
      env: { ...process.env, IOESSPIE_ENV_DIR: envDir }
    });
    assert.equal(dryRun.status, 0, dryRun.stderr);
    const dryJson = JSON.parse(dryRun.stdout);
    assert.equal(dryJson.dry_run, true);
    assert.deepEqual(dryJson.would_upload_ids, [set.id]);
    assert.equal(mock.putHistory.length, 0, 'dry-run uploaded nothing');
    assert.equal(await store.isVerifiedAt(cfg, set.id, 'oci'), false);

    // 8C. Test ioesspie-backup transfer-oci --json (actual upload via wrapper)
    const liveRun = await spawnAsync(WRAPPER_CLI, ['transfer-oci', '--json'], {
      env: { ...process.env, IOESSPIE_ENV_DIR: envDir }
    });
    assert.equal(liveRun.status, 0, liveRun.stderr);
    const liveJson = JSON.parse(liveRun.stdout);
    assert.deepEqual(liveJson.uploaded_ids, [set.id]);
    assert.equal(await store.isVerifiedAt(cfg, set.id, 'oci'), true);

    // 8D. Test ioesspie-backup transfer-oci status --json
    const statusRun = await spawnAsync(WRAPPER_CLI, ['transfer-oci', 'status', '--json'], {
      env: { ...process.env, IOESSPIE_ENV_DIR: envDir }
    });
    assert.equal(statusRun.status, 0, statusRun.stderr);
    const statusJson = JSON.parse(statusRun.stdout);
    assert.equal(statusJson.last_run.result, 'success');
    assert.equal(statusJson.last_success.last_verified_backup_id, set.id);
  } finally {
    await mock.close();
    fx.cleanup();
  }
});
