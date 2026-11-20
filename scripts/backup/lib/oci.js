'use strict';

/**
 * Pure Node.js OCI Object Storage client (zero external npm dependencies).
 *
 * Supports:
 *  - instance_principal authentication (OCI IMDSv2 -> X509 Federation RPST token -> ST$<token> HTTP Signature v1)
 *  - api_key authentication (<tenancy>/<user>/<fingerprint> HTTP Signature v1)
 *  - Injectable endpoint URLs (Object Storage, IMDSv2, Auth/Federation) for offline/mock testing
 *  - putObject (with Content-MD5 & x-content-sha256), getObject, headObject, listObjects (paginated), deleteObject
 *  - Transient error retries with exponential backoff
 *  - Secret redaction so private keys, security tokens, and Authorization headers are never logged
 */

const fs = require('fs');
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const { parseEnvFile } = require('./config');

const DEFAULT_IMDS_URL = 'http://169.254.169.254/opc/v2/identity';
const DEFAULT_KEEP_SETS = 5;
const DEFAULT_INCOMPLETE_MAX_AGE_HOURS = 24;
const DEFAULT_PREFIX = 'ioesspie';

// Only allow safe backup and OCI configuration keys from --env-from / --require-env-from files.
// Application secrets (SESSION_SECRET, RESEND_API_KEY, TURNSTILE_SECRET_KEY, etc.) are never read.
const TRANSFER_ENV_KEY_ALLOWED = (k) =>
  k === 'DB_PATH' || k === 'UPLOADS_DIR' || k.startsWith('BACKUP_') || k.startsWith('OCI_');

function loadTransferEnvFiles(files, env = process.env, { required = false, inherited } = {}) {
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
      if (TRANSFER_ENV_KEY_ALLOWED(k) && !keep.has(k)) env[k] = v;
    }
  }
  return keep;
}

function redactSecrets(input) {
  if (!input) return '';
  let s = String(input);
  s = s.replace(/-----BEGIN [^-]+-----[\s\S]*?-----END [^-]+-----/g, '[REDACTED_PEM]');
  s = s.replace(/ST\$[A-Za-z0-9._~+/=-]+/g, 'ST$[REDACTED_TOKEN]');
  s = s.replace(/Signature\s+version="1"[^\r\n"]*(?:"[^\r\n"]*")*/gi, 'Signature [REDACTED]');
  s = s.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]');
  return s;
}

function intOption(val, name, def, min = 0) {
  if (val === undefined || val === null || val === '') return def;
  const n = Number(val);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < min) {
    throw new Error(`${name} must be an integer >= ${min} (got "${val}")`);
  }
  return n;
}

function numOption(val, name, def, min = 0) {
  if (val === undefined || val === null || val === '') return def;
  const n = Number(val);
  if (!Number.isFinite(n) || n < min) {
    throw new Error(`${name} must be a number >= ${min} (got "${val}")`);
  }
  return n;
}

function normalizePrefix(raw) {
  if (raw === undefined || raw === null) return DEFAULT_PREFIX;
  return String(raw).trim().replace(/^\/+|\/+$/g, '');
}

/**
 * Parse and validate OCI configuration from environment variables or an explicit config object.
 */
function loadOciConfig(env = process.env) {
  const authMode = (env.OCI_AUTH_MODE || 'instance_principal').trim();
  if (authMode !== 'instance_principal' && authMode !== 'api_key') {
    throw new Error(`OCI_AUTH_MODE must be "instance_principal" or "api_key" (got "${authMode}")`);
  }

  const region = (env.OCI_REGION || '').trim();
  const namespace = (env.OCI_NAMESPACE || '').trim();
  const bucket = (env.OCI_BUCKET || '').trim();
  const endpoint = (env.OCI_ENDPOINT || (region ? `https://objectstorage.${region}.oraclecloud.com` : '')).trim().replace(/\/+$/, '');
  const authUrl = (env.OCI_AUTH_URL || (region ? `https://auth.${region}.oraclecloud.com` : '')).trim().replace(/\/+$/, '');
  const imdsUrl = (env.OCI_IMDS_URL || DEFAULT_IMDS_URL).trim().replace(/\/+$/, '');

  if (!namespace) throw new Error('OCI_NAMESPACE is required');
  if (!bucket) throw new Error('OCI_BUCKET is required');
  if (!endpoint) throw new Error('OCI_REGION (or OCI_ENDPOINT) is required');
  if (authMode === 'instance_principal' && !authUrl) {
    throw new Error('OCI_REGION (or OCI_AUTH_URL) is required for instance_principal authentication');
  }

  const prefix = normalizePrefix(env.OCI_PREFIX);
  const keepSets = intOption(env.OCI_KEEP_SETS, 'OCI_KEEP_SETS', DEFAULT_KEEP_SETS, 1);
  const incompleteMaxAgeHours = numOption(
    env.OCI_INCOMPLETE_MAX_AGE_HOURS,
    'OCI_INCOMPLETE_MAX_AGE_HOURS',
    DEFAULT_INCOMPLETE_MAX_AGE_HOURS,
    0
  );
  const maxRetries = intOption(env.OCI_MAX_RETRIES, 'OCI_MAX_RETRIES', 3, 0);
  const retryBaseDelayMs = intOption(env.OCI_RETRY_BASE_DELAY_MS, 'OCI_RETRY_BASE_DELAY_MS', 250, 1);
  const requestTimeoutMs = intOption(env.OCI_REQUEST_TIMEOUT_MS, 'OCI_REQUEST_TIMEOUT_MS', 60000, 100);
  const lockRetryAttempts = intOption(env.OCI_LOCK_RETRY_ATTEMPTS, 'OCI_LOCK_RETRY_ATTEMPTS', 15, 0);
  const lockRetryDelayMs = intOption(env.OCI_LOCK_RETRY_DELAY_MS, 'OCI_LOCK_RETRY_DELAY_MS', 500, 1);

  let tenancyOcid = (env.OCI_TENANCY_OCID || env.OCI_TENANCY || '').trim();
  let userOcid = (env.OCI_USER_OCID || env.OCI_USER || '').trim();
  let fingerprint = (env.OCI_FINGERPRINT || '').trim();
  let privateKeyPath = (env.OCI_PRIVATE_KEY_PATH || env.OCI_KEY_FILE || '').trim();
  let privateKeyPem = env.OCI_PRIVATE_KEY_PEM || '';

  if (authMode === 'api_key') {
    if (!tenancyOcid) throw new Error('OCI_TENANCY_OCID is required when OCI_AUTH_MODE=api_key');
    if (!userOcid) throw new Error('OCI_USER_OCID is required when OCI_AUTH_MODE=api_key');
    if (!fingerprint) throw new Error('OCI_FINGERPRINT is required when OCI_AUTH_MODE=api_key');
    if (!privateKeyPem) {
      if (!privateKeyPath) throw new Error('OCI_PRIVATE_KEY_PATH is required when OCI_AUTH_MODE=api_key');
      try {
        privateKeyPem = fs.readFileSync(privateKeyPath, 'utf8');
      } catch (e) {
        throw new Error(`Cannot read OCI private key file ${privateKeyPath} (${e.code})`);
      }
    }
  }

  return {
    authMode,
    region: region || 'custom',
    namespace,
    bucket,
    prefix,
    keepSets,
    incompleteMaxAgeHours,
    endpoint,
    authUrl,
    imdsUrl,
    maxRetries,
    retryBaseDelayMs,
    requestTimeoutMs,
    lockRetryAttempts,
    lockRetryDelayMs,
    tenancyOcid,
    userOcid,
    fingerprint,
    privateKeyPath,
    privateKeyPem
  };
}

function md5Base64(buf) {
  return crypto.createHash('md5').update(buf).digest('base64');
}

function sha256Base64(buf) {
  return crypto.createHash('sha256').update(buf).digest('base64');
}

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function pemToBase64Der(pem) {
  return String(pem)
    .replace(/-----BEGIN [^-]+-----/g, '')
    .replace(/-----END [^-]+-----/g, '')
    .replace(/\s+/g, '');
}

/**
 * Build the canonical signing string for OCI HTTP Signature v1.
 */
function buildSigningString({ method, pathAndQuery, headers, headersToSign }) {
  const lowerHeaders = {};
  for (const [k, v] of Object.entries(headers || {})) {
    if (v !== undefined && v !== null) lowerHeaders[k.toLowerCase()] = String(v);
  }
  const lines = [];
  for (const h of headersToSign) {
    const lh = h.toLowerCase();
    if (lh === '(request-target)') {
      lines.push(`(request-target): ${method.toLowerCase()} ${pathAndQuery}`);
    } else {
      if (!(lh in lowerHeaders)) {
        throw new Error(`Missing required header "${lh}" for OCI HTTP signature`);
      }
      lines.push(`${lh}: ${lowerHeaders[lh]}`);
    }
  }
  return lines.join('\n');
}

/**
 * Sign an HTTP request using OCI HTTP Signature v1 (rsa-sha256).
 * Mutates and returns a new headers object containing Date, Host, body integrity headers (for PUT/POST),
 * and the Authorization Signature header.
 */
function signHttpRequest({ method, url, headers = {}, body = null, keyId, privateKeyPem, now }) {
  if (!keyId) throw new Error('keyId is required for OCI HTTP signature');
  if (!privateKeyPem) throw new Error('privateKeyPem is required for OCI HTTP signature');

  const u = typeof url === 'string' ? new URL(url) : url;
  const upperMethod = method.toUpperCase();
  const pathAndQuery = `${u.pathname}${u.search || ''}`;
  const outHeaders = { ...headers };

  // Find case-insensitive existing header or set default
  const getHeader = (name) => {
    const target = name.toLowerCase();
    for (const [k, v] of Object.entries(outHeaders)) {
      if (k.toLowerCase() === target) return v;
    }
    return undefined;
  };
  const setHeader = (name, value) => {
    const target = name.toLowerCase();
    for (const k of Object.keys(outHeaders)) {
      if (k.toLowerCase() === target) delete outHeaders[k];
    }
    outHeaders[name] = value;
  };

  if (!getHeader('date') && !getHeader('x-date')) {
    setHeader('date', (now ? new Date(now) : new Date()).toUTCString());
  }
  const dateHeaderName = getHeader('x-date') ? 'x-date' : 'date';
  setHeader('host', u.host);

  const hasBody = upperMethod === 'PUT' || upperMethod === 'POST' || (body !== null && body !== undefined && body.length > 0);
  const headersToSign = [dateHeaderName, '(request-target)', 'host'];

  if (hasBody) {
    const buf = Buffer.isBuffer(body) ? body : Buffer.from(body || '', 'utf8');
    setHeader('content-length', String(buf.length));
    if (!getHeader('content-type')) {
      setHeader('content-type', 'application/octet-stream');
    }
    setHeader('x-content-sha256', sha256Base64(buf));
    headersToSign.push('content-length', 'content-type', 'x-content-sha256');
  }

  const signingString = buildSigningString({
    method: upperMethod,
    pathAndQuery,
    headers: outHeaders,
    headersToSign
  });

  const signature = crypto
    .sign('RSA-SHA256', Buffer.from(signingString, 'utf8'), privateKeyPem)
    .toString('base64');

  const authValue =
    `Signature version="1",keyId="${keyId}",algorithm="rsa-sha256",` +
    `headers="${headersToSign.join(' ')}",signature="${signature}"`;
  setHeader('Authorization', authValue);

  return {
    headers: outHeaders,
    signingString,
    signature,
    headersToSign,
    keyId
  };
}

/**
 * Parse an OCI `Authorization: Signature ...` header into its key/value parameters.
 */
function parseSignatureHeader(authHeader) {
  if (!authHeader || typeof authHeader !== 'string') return null;
  const trimmed = authHeader.trim();
  if (!trimmed.startsWith('Signature ')) return null;
  const rest = trimmed.slice('Signature '.length);
  const params = {};
  const re = /([a-zA-Z0-9_-]+)="([^"]*)"/g;
  let m;
  while ((m = re.exec(rest)) !== null) {
    params[m[1]] = m[2];
  }
  if (!params.version || !params.keyId || !params.algorithm || !params.headers || !params.signature) {
    return null;
  }
  return {
    version: params.version,
    keyId: params.keyId,
    algorithm: params.algorithm,
    headers: params.headers.split(/\s+/).filter(Boolean),
    signature: params.signature
  };
}

/**
 * Verify an OCI HTTP Signature v1 request against a public key or certificate PEM.
 */
function verifyHttpSignature({ method, pathAndQuery, headers, publicKeyPem, body = null }) {
  const lower = {};
  for (const [k, v] of Object.entries(headers || {})) {
    lower[k.toLowerCase()] = Array.isArray(v) ? v[0] : String(v);
  }
  const parsed = parseSignatureHeader(lower.authorization);
  if (!parsed) return { valid: false, reason: 'missing or malformed Authorization Signature header' };
  if (parsed.version !== '1') return { valid: false, reason: `unsupported version "${parsed.version}"` };
  if (parsed.algorithm.toLowerCase() !== 'rsa-sha256') {
    return { valid: false, reason: `unsupported algorithm "${parsed.algorithm}"` };
  }

  for (const reqHeader of ['(request-target)', 'host']) {
    if (!parsed.headers.includes(reqHeader)) {
      return { valid: false, reason: `missing required signed header "${reqHeader}"` };
    }
  }
  if (!parsed.headers.includes('date') && !parsed.headers.includes('x-date')) {
    return { valid: false, reason: 'missing required signed header "date" or "x-date"' };
  }

  const upperMethod = method.toUpperCase();
  if (upperMethod === 'PUT' || upperMethod === 'POST') {
    for (const h of ['content-length', 'content-type', 'x-content-sha256']) {
      if (!parsed.headers.includes(h)) {
        return { valid: false, reason: `PUT/POST request missing signed header "${h}"` };
      }
    }
    if (body !== null && body !== undefined) {
      const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
      const expectedSha = sha256Base64(buf);
      if (lower['x-content-sha256'] !== expectedSha) {
        return { valid: false, reason: 'x-content-sha256 does not match request body' };
      }
      if (lower['content-length'] !== String(buf.length)) {
        return { valid: false, reason: 'content-length does not match request body length' };
      }
    }
  }

  let signingString;
  try {
    signingString = buildSigningString({
      method: upperMethod,
      pathAndQuery,
      headers: lower,
      headersToSign: parsed.headers
    });
  } catch (e) {
    return { valid: false, reason: e.message };
  }

  try {
    const ok = crypto.verify(
      'RSA-SHA256',
      Buffer.from(signingString, 'utf8'),
      publicKeyPem,
      Buffer.from(parsed.signature, 'base64')
    );
    return ok ? { valid: true, parsed, signingString } : { valid: false, reason: 'signature cryptographic verification failed', parsed };
  } catch (e) {
    return { valid: false, reason: `crypto.verify error: ${e.message}` };
  }
}

/**
 * Low-level HTTP/HTTPS request helper returning { statusCode, headers, body (Buffer) }.
 */
function rawHttpRequest({ method, url, headers = {}, body = null, timeoutMs = 60000 }) {
  return new Promise((resolve, reject) => {
    const u = typeof url === 'string' ? new URL(url) : url;
    const mod = u.protocol === 'https:' ? https : http;
    const payload = body === null || body === undefined
      ? null
      : (Buffer.isBuffer(body) ? body : Buffer.from(body));

    const req = mod.request(
      {
        protocol: u.protocol,
        hostname: u.hostname,
        port: u.port || (u.protocol === 'https:' ? 443 : 80),
        path: `${u.pathname}${u.search || ''}`,
        method: method.toUpperCase(),
        headers,
        timeout: timeoutMs
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode || 0,
            headers: res.headers || {},
            body: Buffer.concat(chunks)
          });
        });
        res.on('error', reject);
      }
    );

    req.on('timeout', () => {
      const err = new Error(`HTTP request timed out after ${timeoutMs}ms (${method} ${u.pathname})`);
      err.code = 'ETIMEDOUT';
      req.destroy(err);
    });

    req.on('error', (err) => {
      err.message = redactSecrets(err.message);
      reject(err);
    });

    if (payload && payload.length > 0) {
      req.write(payload);
    }
    req.end();
  });
}

function isTransientError(err, statusCode) {
  if (statusCode && [408, 429, 500, 502, 503, 504].includes(statusCode)) return true;
  if (err && err.code && ['ECONNRESET', 'ETIMEDOUT', 'ECONNREFUSED', 'EAI_AGAIN', 'EPIPE', 'EHOSTUNREACH', 'ENETUNREACH'].includes(err.code)) {
    return true;
  }
  return false;
}

function parseJwtExpMs(token) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const json = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    if (json && Number.isFinite(json.exp)) return json.exp * 1000;
  } catch (e) {
    /* non-JWT token in mock or custom format */
  }
  return null;
}

function extractTenancyFromCert(leafCertPem, fallbackTenancy) {
  try {
    const x509 = new crypto.X509Certificate(leafCertPem);
    const combined = `${x509.subject || ''}\n${x509.subjectAltName || ''}\n${x509.issuer || ''}`;
    const m = combined.match(/opc-(?:tenant|identity):(ocid1\.tenancy\.[^\s,/\n]+)/i);
    if (m) return m[1];
  } catch (e) {
    /* fallback below */
  }
  const rawMatch = String(leafCertPem || '').match(/opc-(?:tenant|identity):(ocid1\.tenancy\.[^\s,/\n]+)/i);
  if (rawMatch) return rawMatch[1];
  return fallbackTenancy || 'ocid1.tenancy.oc1..instance-principal';
}

function extractCertFingerprint256(leafCertPem) {
  try {
    const x509 = new crypto.X509Certificate(leafCertPem);
    if (x509.fingerprint256) return x509.fingerprint256.toLowerCase();
  } catch (e) {
    /* fallback: compute sha256 over DER */
  }
  const der = Buffer.from(pemToBase64Der(leafCertPem), 'base64');
  const hex = crypto.createHash('sha256').update(der).digest('hex');
  return hex.match(/.{2}/g).join(':');
}

function encodeObjectPath(objectName) {
  return String(objectName)
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Create an OCI Object Storage client supporting instance_principal and api_key modes.
 */
function createOciClient(rawConfig) {
  const cfg = rawConfig && rawConfig.namespace && rawConfig.bucket && rawConfig.endpoint
    ? {
        authMode: 'instance_principal',
        keepSets: DEFAULT_KEEP_SETS,
        incompleteMaxAgeHours: DEFAULT_INCOMPLETE_MAX_AGE_HOURS,
        prefix: DEFAULT_PREFIX,
        imdsUrl: DEFAULT_IMDS_URL,
        maxRetries: 3,
        retryBaseDelayMs: 250,
        requestTimeoutMs: 60000,
        ...rawConfig,
        endpoint: String(rawConfig.endpoint).replace(/\/+$/, ''),
        authUrl: rawConfig.authUrl ? String(rawConfig.authUrl).replace(/\/+$/, '') : '',
        imdsUrl: String(rawConfig.imdsUrl || DEFAULT_IMDS_URL).replace(/\/+$/, '')
      }
    : loadOciConfig(rawConfig);

  let cachedToken = null; // { token, privateKeyPem, publicKeyPem, expiresAtMs, refreshAtMs }
  const refreshBufferMs = Number.isFinite(cfg.tokenRefreshBufferMs) ? cfg.tokenRefreshBufferMs : 5 * 60 * 1000;

  async function imdsGet(relPath) {
    const url = `${cfg.imdsUrl}/${relPath.replace(/^\/+/, '')}`;
    const res = await rawHttpRequest({
      method: 'GET',
      url,
      headers: { Authorization: 'Bearer Oracle', Accept: 'text/plain, application/json' },
      timeoutMs: cfg.requestTimeoutMs
    });
    if (res.statusCode < 200 || res.statusCode >= 300) {
      const err = new Error(`OCI IMDSv2 request failed (${res.statusCode}) for ${relPath}`);
      err.statusCode = res.statusCode;
      throw err;
    }
    return res.body.toString('utf8').trim();
  }

  async function fetchInstancePrincipalToken() {
    const [leafCertPem, leafKeyPem, intermediateCertPem] = await Promise.all([
      imdsGet('cert.pem'),
      imdsGet('key.pem'),
      imdsGet('intermediate.pem').catch(() => '')
    ]);

    const tenancyOcid = extractTenancyFromCert(leafCertPem, cfg.tenancyOcid);
    const certFp = extractCertFingerprint256(leafCertPem);
    const fedKeyId = `${tenancyOcid}/fed-x509-sha256/${certFp}`;

    const sessionKeys = cfg.sessionKeyPair || crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
    });

    const bodyObj = {
      certificate: pemToBase64Der(leafCertPem),
      publicKey: pemToBase64Der(sessionKeys.publicKey),
      intermediateCertificates: intermediateCertPem ? [pemToBase64Der(intermediateCertPem)] : [],
      purpose: 'DEFAULT',
      fingerprintAlgorithm: 'SHA256'
    };
    const bodyBuf = Buffer.from(JSON.stringify(bodyObj), 'utf8');
    const fedUrl = `${cfg.authUrl}/v1/x509`;

    const signed = signHttpRequest({
      method: 'POST',
      url: fedUrl,
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: bodyBuf,
      keyId: fedKeyId,
      privateKeyPem: leafKeyPem
    });

    const res = await rawHttpRequest({
      method: 'POST',
      url: fedUrl,
      headers: signed.headers,
      body: bodyBuf,
      timeoutMs: cfg.requestTimeoutMs
    });

    if (res.statusCode < 200 || res.statusCode >= 300) {
      const err = new Error(`OCI X509 Federation auth failed with HTTP ${res.statusCode}`);
      err.statusCode = res.statusCode;
      throw err;
    }

    let parsed;
    try {
      parsed = JSON.parse(res.body.toString('utf8'));
    } catch (e) {
      throw new Error('OCI X509 Federation response was not valid JSON');
    }
    if (!parsed || typeof parsed.token !== 'string' || !parsed.token.trim()) {
      throw new Error('OCI X509 Federation response missing security token');
    }

    const now = Date.now();
    let expiresAtMs = parseJwtExpMs(parsed.token);
    if (!expiresAtMs && Number.isFinite(parsed.expiresAt)) expiresAtMs = Number(parsed.expiresAt);
    if (!expiresAtMs && Number.isFinite(parsed.expiresInMs)) expiresAtMs = now + Number(parsed.expiresInMs);
    if (!expiresAtMs && Number.isFinite(parsed.expiresIn)) expiresAtMs = now + Number(parsed.expiresIn) * 1000;
    if (!expiresAtMs) expiresAtMs = now + 30 * 60 * 1000;

    const lifetimeMs = Math.max(0, expiresAtMs - now);
    const effectiveBuffer = Math.min(refreshBufferMs, Math.floor(lifetimeMs * 0.25));
    const refreshAtMs = expiresAtMs - effectiveBuffer;

    cachedToken = {
      token: parsed.token.trim(),
      privateKeyPem: sessionKeys.privateKey,
      publicKeyPem: sessionKeys.publicKey,
      expiresAtMs,
      refreshAtMs
    };
    return cachedToken;
  }

  async function getSigningCredentials({ forceRefresh = false } = {}) {
    if (cfg.authMode === 'api_key') {
      return {
        keyId: `${cfg.tenancyOcid}/${cfg.userOcid}/${cfg.fingerprint}`,
        privateKeyPem: cfg.privateKeyPem
      };
    }
    const now = Date.now();
    if (!forceRefresh && cachedToken && now < cachedToken.refreshAtMs) {
      return {
        keyId: `ST$${cachedToken.token}`,
        privateKeyPem: cachedToken.privateKeyPem
      };
    }
    const fresh = await fetchInstancePrincipalToken();
    return {
      keyId: `ST$${fresh.token}`,
      privateKeyPem: fresh.privateKeyPem
    };
  }

  function bucketBasePath() {
    return `/n/${encodeURIComponent(cfg.namespace)}/b/${encodeURIComponent(cfg.bucket)}`;
  }

  async function signedRequest({ method, pathAndQuery, headers = {}, body = null, allow404 = false }) {
    const url = `${cfg.endpoint}${pathAndQuery}`;
    let lastErr = null;
    let refreshedOn401 = false;

    for (let attempt = 0; attempt <= cfg.maxRetries; attempt++) {
      try {
        const creds = await getSigningCredentials({ forceRefresh: false });
        const signed = signHttpRequest({
          method,
          url,
          headers,
          body,
          keyId: creds.keyId,
          privateKeyPem: creds.privateKeyPem
        });

        const res = await rawHttpRequest({
          method,
          url,
          headers: signed.headers,
          body,
          timeoutMs: cfg.requestTimeoutMs
        });

        if (res.statusCode === 401 && cfg.authMode === 'instance_principal' && !refreshedOn401) {
          refreshedOn401 = true;
          cachedToken = null;
          await getSigningCredentials({ forceRefresh: true });
          continue;
        }

        if (allow404 && res.statusCode === 404) {
          return res;
        }

        if (res.statusCode >= 200 && res.statusCode < 300) {
          return res;
        }

        const msgSnippet = redactSecrets(res.body.toString('utf8').slice(0, 300));
        const err = new Error(`OCI ${method} ${pathAndQuery} failed with HTTP ${res.statusCode}${msgSnippet ? `: ${msgSnippet}` : ''}`);
        err.statusCode = res.statusCode;

        if (isTransientError(err, res.statusCode) && attempt < cfg.maxRetries) {
          lastErr = err;
          await sleep(cfg.retryBaseDelayMs * (2 ** attempt));
          continue;
        }
        throw err;
      } catch (err) {
        err.message = redactSecrets(err.message);
        if (isTransientError(err, err.statusCode) && attempt < cfg.maxRetries) {
          lastErr = err;
          await sleep(cfg.retryBaseDelayMs * (2 ** attempt));
          continue;
        }
        throw err;
      }
    }
    throw lastErr || new Error(`OCI ${method} ${pathAndQuery} failed after retries`);
  }

  /**
   * Upload an object with Content-MD5 integrity verification.
   */
  async function putObject(objectName, data, opts = {}) {
    if (!objectName) throw new Error('objectName is required for putObject');
    const buf = Buffer.isBuffer(data)
      ? data
      : (typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.from(data));
    const contentMd5 = opts.contentMd5 || md5Base64(buf);
    const contentType = opts.contentType || 'application/octet-stream';
    const pathAndQuery = `${bucketBasePath()}/o/${encodeObjectPath(objectName)}`;

    const res = await signedRequest({
      method: 'PUT',
      pathAndQuery,
      headers: {
        'content-type': contentType,
        'content-md5': contentMd5
      },
      body: buf
    });

    return {
      objectName,
      size: buf.length,
      contentMd5,
      opcContentMd5: res.headers['opc-content-md5'] || res.headers['content-md5'] || contentMd5,
      etag: res.headers.etag || null
    };
  }

  /**
   * Download an object and return its Buffer and metadata.
   */
  async function getObject(objectName) {
    if (!objectName) throw new Error('objectName is required for getObject');
    const pathAndQuery = `${bucketBasePath()}/o/${encodeObjectPath(objectName)}`;
    const res = await signedRequest({
      method: 'GET',
      pathAndQuery
    });
    return {
      objectName,
      body: res.body,
      size: res.body.length,
      contentLength: res.headers['content-length'] !== undefined ? Number(res.headers['content-length']) : res.body.length,
      contentMd5: res.headers['content-md5'] || res.headers['opc-content-md5'] || null,
      etag: res.headers.etag || null,
      lastModified: res.headers['last-modified'] || null,
      headers: res.headers
    };
  }

  /**
   * Inspect object metadata via HEAD. Returns { exists: false } on 404.
   */
  async function headObject(objectName) {
    if (!objectName) throw new Error('objectName is required for headObject');
    const pathAndQuery = `${bucketBasePath()}/o/${encodeObjectPath(objectName)}`;
    const res = await signedRequest({
      method: 'HEAD',
      pathAndQuery,
      allow404: true
    });
    if (res.statusCode === 404) {
      return { exists: false, objectName };
    }
    return {
      exists: true,
      objectName,
      size: res.headers['content-length'] !== undefined ? Number(res.headers['content-length']) : null,
      contentMd5: res.headers['content-md5'] || res.headers['opc-content-md5'] || null,
      etag: res.headers.etag || null,
      lastModified: res.headers['last-modified'] || null,
      headers: res.headers
    };
  }

  /**
   * List objects under an optional prefix, automatically following nextStartWith pagination.
   * Returns an Array of object summaries that also exposes `.objects` and `.pages` properties.
   */
  async function listObjects({ prefix = '', fields = 'name,size,md5,timeCreated,timeModified', limit } = {}) {
    const allObjects = [];
    let start = undefined;
    let pages = 0;

    while (true) {
      const params = new URLSearchParams();
      if (prefix) params.set('prefix', prefix);
      if (fields) params.set('fields', fields);
      if (limit !== undefined && limit !== null) params.set('limit', String(limit));
      if (start) params.set('start', start);

      const qs = params.toString();
      const pathAndQuery = `${bucketBasePath()}/o${qs ? `?${qs}` : ''}`;
      const res = await signedRequest({
        method: 'GET',
        pathAndQuery,
        headers: { accept: 'application/json' }
      });

      let parsed;
      try {
        parsed = JSON.parse(res.body.toString('utf8'));
      } catch (e) {
        throw new Error('OCI listObjects response was not valid JSON');
      }

      const items = Array.isArray(parsed && parsed.objects) ? parsed.objects : [];
      allObjects.push(...items);
      pages++;

      if (parsed && typeof parsed.nextStartWith === 'string' && parsed.nextStartWith.length > 0) {
        if (parsed.nextStartWith === start) break; // guard against broken server returning identical token
        start = parsed.nextStartWith;
      } else {
        break;
      }
    }

    Object.defineProperty(allObjects, 'objects', { value: allObjects, enumerable: false });
    Object.defineProperty(allObjects, 'pages', { value: pages, enumerable: false });
    return allObjects;
  }

  /**
   * Delete an object by name.
   */
  async function deleteObject(objectName, { ignoreNotFound = false } = {}) {
    if (!objectName) throw new Error('objectName is required for deleteObject');
    const pathAndQuery = `${bucketBasePath()}/o/${encodeObjectPath(objectName)}`;
    const res = await signedRequest({
      method: 'DELETE',
      pathAndQuery,
      allow404: Boolean(ignoreNotFound)
    });
    if (res.statusCode === 404) {
      return { deleted: false, objectName };
    }
    return { deleted: true, objectName };
  }

  return {
    config: cfg,
    putObject,
    getObject,
    headObject,
    listObjects,
    deleteObject,
    getSigningCredentials,
    clearTokenCache: () => { cachedToken = null; }
  };
}

module.exports = {
  createOciClient,
  loadOciConfig,
  loadTransferEnvFiles,
  TRANSFER_ENV_KEY_ALLOWED,
  signHttpRequest,
  verifyHttpSignature,
  parseSignatureHeader,
  buildSigningString,
  md5Base64,
  sha256Base64,
  sha256Hex,
  pemToBase64Der,
  redactSecrets,
  normalizePrefix
};
