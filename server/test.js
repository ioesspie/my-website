/**
 * Integration tests: spawns the real server against a throwaway database and
 * uploads directory, then exercises auth, authorization, CRUD, uploads,
 * static-file exposure, and persistence across a server restart.
 *
 * Run: npm test   (never touches data/portfolio.db or uploads/)
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'hifi-test-'));
const PORT = 3900 + Math.floor(Math.random() * 90);
const MOCK_EMAIL_PORT = PORT + 100;
const BASE = `http://127.0.0.1:${PORT}`;
const ADMIN = { username: 'testadmin', password: 'correct-horse-battery' };
const TEST_RESEND_KEY = 're_test_secret_key_99999';
const TEST_TMDB_KEY = 'tmdb_test_secret_key_abcdef0123456789';
const TEST_TURNSTILE_SITE_KEY = 'test_turnstile_site_key_111';
const TEST_TURNSTILE_SECRET_KEY = 'test_turnstile_secret_key_222';
const ENV = {
  ...process.env,
  NODE_ENV: 'test',
  PORT: String(PORT),
  DB_PATH: path.join(TMP, 'test.db'),
  UPLOADS_DIR: path.join(TMP, 'uploads'),
  SESSION_SECRET: 'test-secret-0123456789abcdef',
  ADMIN_USERNAME: ADMIN.username,
  ADMIN_PASSWORD: ADMIN.password,
  RESEND_API_KEY: TEST_RESEND_KEY,
  CONTACT_FROM_EMAIL: 'Portfolio Contact <onboarding@resend.dev>',
  CONTACT_TO_EMAIL: 'ianculjelea@gmail.com',
  RESEND_API_URL: `http://127.0.0.1:${MOCK_EMAIL_PORT}/emails`,
  TURNSTILE_SITE_KEY: TEST_TURNSTILE_SITE_KEY,
  TURNSTILE_SECRET_KEY: TEST_TURNSTILE_SECRET_KEY,
  TURNSTILE_VERIFY_URL: `http://127.0.0.1:${MOCK_EMAIL_PORT}/siteverify`,
  TMDB_API_KEY: TEST_TMDB_KEY,
  TMDB_API_URL: `http://127.0.0.1:${MOCK_EMAIL_PORT}/tmdb`
};

const tmdbRequests = [];
const TMDB_SEARCH = [
  { id: 603, title: 'The Matrix', original_title: 'The Matrix', release_date: '1999-03-30', poster_path: '/matrix.jpg' },
  { id: 604, title: 'The Matrix Reloaded', original_title: 'The Matrix Reloaded', release_date: '2003-05-15', poster_path: null },
  { id: 605, title: 'Matrix', original_title: 'Matrix', release_date: '', poster_path: '/m.png' }
];
const TMDB_MOVIE = {
  id: 603, title: 'The Matrix', original_title: 'The Matrix', release_date: '1999-03-30', runtime: 136,
  overview: 'A hacker learns the truth about reality.', tagline: 'Welcome to the Real World.', status: 'Released',
  original_language: 'en', imdb_id: 'tt0133093', homepage: 'https://www.warnerbros.com/movies/matrix',
  budget: 63000000, revenue: 463517383, poster_path: '/matrix.jpg', backdrop_path: '/back.jpg',
  genres: [{ id: 28, name: 'Action' }, { id: 878, name: 'Science Fiction' }],
  production_companies: [{ name: 'Warner Bros. Pictures' }, { name: 'Village Roadshow Pictures' }],
  production_countries: [{ iso_3166_1: 'US', name: 'United States of America' }],
  spoken_languages: [{ iso_639_1: 'en', english_name: 'English' }],
  belongs_to_collection: { id: 2344, name: 'The Matrix Collection' },
  keywords: { keywords: [{ name: 'simulation' }, { name: 'dystopia' }] },
  release_dates: { results: [{ iso_3166_1: 'US', release_dates: [{ certification: '' }, { certification: 'R' }] }] },
  credits: {
    // deliberately out of order: billing order must be honoured and capped at 10
    cast: Array.from({ length: 15 }, (_, i) => ({ name: `Actor ${i + 1}`, order: 14 - i })),
    crew: [
      { name: 'Lana Wachowski', job: 'Director' }, { name: 'Lilly Wachowski', job: 'Director' },
      { name: 'Lana Wachowski', job: 'Screenplay' }, { name: 'Joel Silver', job: 'Producer' },
      { name: 'Don Davis', job: 'Original Music Composer' }, { name: 'Bill Pope', job: 'Director of Photography' },
      { name: 'Zach Staenberg', job: 'Editor' }
    ]
  }
};
// A movie where TMDB knows almost nothing: no empty metadata entries may be produced
const TMDB_SPARSE = {
  id: 777, title: 'Obscure Short', original_title: 'Obscure Short', release_date: '', runtime: 0, overview: '', tagline: '',
  status: '', budget: 0, revenue: 0, poster_path: null, backdrop_path: null, genres: [], production_companies: [],
  production_countries: [], spoken_languages: [], belongs_to_collection: null, homepage: '',
  keywords: { keywords: [] }, credits: { cast: [], crew: [] }
};

let server;
let mockEmailServer;
const sentEmails = [];
const verifiedTurnstileTokens = [];
let mockEmailFailNext = false;
let mockTurnstileFailNext = false;
let mockTurnstileOutageNext = false;
let cookie = '';
const state = {};

async function startServer() {
  server = spawn(process.execPath, [path.join(__dirname, 'index.js')], { env: ENV, stdio: 'pipe' });
  let log = '';
  server.stdout.on('data', d => { log += d; });
  server.stderr.on('data', d => { log += d; });
  for (let i = 0; i < 100; i++) {
    try { await fetch(`${BASE}/api/settings`); return; } catch { await new Promise(r => setTimeout(r, 100)); }
  }
  throw new Error('Server did not start:\n' + log);
}
function stopServer() {
  return new Promise(resolve => { server.once('exit', resolve); server.kill('SIGTERM'); });
}

async function api(method, url, { body, auth = true, form, headers: customHeaders } = {}) {
  const headers = { ...customHeaders };
  if (auth && cookie) headers.Cookie = cookie;
  let payload;
  if (form) payload = form;
  else if (body !== undefined) { headers['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
  const res = await fetch(BASE + url, { method, headers, body: payload });
  const text = await res.text();
  let json; try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, body: json, headers: res.headers };
}

function fileForm(name, type, bytes) {
  const fd = new FormData();
  fd.append('file', new Blob([bytes], { type }), name);
  return fd;
}

before(async () => {
  mockEmailServer = http.createServer((req, res) => {
    let raw = '';
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      let parsed = null;
      try { parsed = JSON.parse(raw); } catch (_) {}

      if (req.url.startsWith('/tmdb/')) {
        const u = new URL(req.url, 'http://mock');
        tmdbRequests.push({ path: u.pathname, params: Object.fromEntries(u.searchParams), auth: req.headers.authorization });
        const send = (status, body, headers = {}) => {
          res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
          res.end(JSON.stringify(body));
        };
        if (u.searchParams.get('api_key') !== TEST_TMDB_KEY) return send(401, { status_message: 'Invalid API key' });
        if (u.pathname === '/tmdb/search/movie') {
          if (u.searchParams.get('query') === 'ratelimit') return send(429, {}, { 'Retry-After': '7' });
          return send(200, { results: u.searchParams.get('query') === 'nothingmatches' ? [] : TMDB_SEARCH });
        }
        const id = u.pathname.split('/').pop();
        if (id === '603') return send(200, TMDB_MOVIE);
        if (id === '429') return send(429, {}, { 'Retry-After': '12' });
        if (id === '500') return send(500, { status_message: `boom ${TEST_TMDB_KEY}` });
        if (id === '777') return send(200, TMDB_SPARSE);
        return send(404, { status_message: 'The resource you requested could not be found.' });
      }

      if (req.url === '/siteverify') {
        if (mockTurnstileOutageNext) {
          mockTurnstileOutageNext = false;
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Turnstile internal failure' }));
          return;
        }
        if (mockTurnstileFailNext || (parsed && parsed.response === 'bad_token')) {
          mockTurnstileFailNext = false;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            success: false,
            'error-codes': ['invalid-input-response']
          }));
          return;
        }
        verifiedTurnstileTokens.push({
          headers: req.headers,
          body: parsed
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          success: true,
          challenge_ts: new Date().toISOString(),
          hostname: '127.0.0.1'
        }));
        return;
      }

      if (mockEmailFailNext) {
        mockEmailFailNext = false;
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          statusCode: 403,
          name: 'validation_error',
          message: `Internal provider error with secret ${TEST_RESEND_KEY}`
        }));
        return;
      }
      sentEmails.push({
        method: req.method,
        url: req.url,
        headers: req.headers,
        body: parsed
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: `email_${sentEmails.length}` }));
    });
  });
  await new Promise(resolve => mockEmailServer.listen(MOCK_EMAIL_PORT, '127.0.0.1', resolve));

  const seed = spawnSync(process.execPath, [path.join(__dirname, 'seed.js')], { env: ENV, encoding: 'utf8' });
  assert.equal(seed.status, 0, seed.stderr || seed.stdout);
  await startServer();
});

after(async () => {
  if (server && server.exitCode === null) await stopServer();
  if (mockEmailServer) await new Promise(resolve => mockEmailServer.close(resolve));
  fs.rmSync(TMP, { recursive: true, force: true });
});

// ---------- Seeding ----------
test('seed is idempotent (second run does not duplicate or overwrite)', () => {
  const again = spawnSync(process.execPath, [path.join(__dirname, 'seed.js')], { env: ENV, encoding: 'utf8' });
  assert.equal(again.status, 0);
  assert.match(again.stdout, /already exists/);
  assert.match(again.stdout, /skipping seed/);
});

test('public can list the 4 seeded published reviews', async () => {
  const r = await api('GET', '/api/films', { auth: false });
  assert.equal(r.status, 200);
  assert.equal(r.body.length, 4);
  assert.ok(r.body.every(f => f.status === 'published'));
});

// ---------- Sensitive files are not exposed ----------
test('project secrets and source are NOT served over HTTP', async () => {
  for (const p of ['/.env', '/passwords.txt', '/data/portfolio.db', '/server/index.js', '/package.json', '/migrations/001_initial.sql', '/.git/config']) {
    const r = await api('GET', p, { auth: false });
    assert.equal(r.status, 404, `${p} should be 404, got ${r.status}`);
  }
  const home = await api('GET', '/', { auth: false });
  assert.equal(home.status, 200);
  assert.match(home.body, /HI-FI PORTFOLIO/);
});

// ---------- Authorization: anonymous visitors cannot write ----------
test('anonymous visitors get 401 on every admin endpoint', async () => {
  const calls = [
    ['GET', '/api/admin/films'],
    ['POST', '/api/admin/films', { title: 'Hack' }],
    ['PUT', '/api/admin/films/1', { title: 'Hack' }],
    ['POST', '/api/admin/films/1/unpublish'],
    ['DELETE', '/api/admin/films/1'],
    ['GET', '/api/admin/projects'],
    ['POST', '/api/admin/projects', { title: 'Hack' }],
    ['PUT', '/api/admin/projects/1', { title: 'Hack' }],
    ['POST', '/api/admin/projects/1/unpublish'],
    ['DELETE', '/api/admin/projects/1'],
    ['GET', '/api/admin/about'],
    ['PUT', '/api/admin/about', { name: 'Hack', bio: 'Hack' }],
    ['POST', '/api/admin/tracks', { title: 'x', audio_path: 'https://e.com/a.mp3' }],
    ['PUT', '/api/admin/tracks/1/set-current'],
    ['PUT', '/api/admin/settings', { crackle_enabled: true }],
    ['GET', '/api/auth/check'],
    ['GET', '/api/admin/backup/status'],
    ['GET', '/api/admin/backup/csrf'],
    ['POST', '/api/admin/backup']
  ];
  for (const [m, u, b] of calls) {
    const r = await api(m, u, { body: b, auth: false });
    assert.equal(r.status, 401, `${m} ${u} should be 401`);
  }
  const up = await api('POST', '/api/admin/upload/image', { auth: false, form: fileForm('a.png', 'image/png', Buffer.from('x')) });
  assert.equal(up.status, 401);
  // Nothing changed
  const films = await api('GET', '/api/films', { auth: false });
  assert.equal(films.body.length, 4);
});

test('a forged/unknown session cookie is rejected', async () => {
  const r = await fetch(`${BASE}/api/admin/films`, { headers: { Cookie: 'hifi.sid=s%3Afake.signature' } });
  assert.equal(r.status, 401);
});

// ---------- Authentication ----------
test('login rejects wrong password and unknown user', async () => {
  assert.equal((await api('POST', '/api/auth/login', { auth: false, body: { username: ADMIN.username, password: 'wrong-password' } })).status, 401);
  assert.equal((await api('POST', '/api/auth/login', { auth: false, body: { username: 'nobody', password: 'whatever123' } })).status, 401);
  assert.equal((await api('POST', '/api/auth/login', { auth: false, body: {} })).status, 400);
});

test('login succeeds with correct credentials and sets an HttpOnly session cookie', async () => {
  const r = await api('POST', '/api/auth/login', { auth: false, body: ADMIN });
  assert.equal(r.status, 200);
  const set = r.headers.getSetCookie().find(c => c.startsWith('hifi.sid='));
  assert.ok(set, 'session cookie set');
  assert.match(set, /HttpOnly/i);
  assert.match(set, /SameSite=Lax/i);
  cookie = set.split(';')[0];
  const check = await api('GET', '/api/auth/check');
  assert.equal(check.status, 200);
  assert.equal(check.body.username, ADMIN.username);
});

// ---------- Admin backup button (wiring only; behaviour is covered in server/backup-route.test.js) ----------
test('admin backup endpoint: CSRF token required, and disabled unless ADMIN_BACKUP_MODE is set (nothing is run)', async () => {
  const st = await api('GET', '/api/admin/backup/status');
  assert.equal(st.status, 200);
  assert.equal(st.body.enabled, false);
  const noToken = await api('POST', '/api/admin/backup');
  assert.equal(noToken.status, 403);
  const bad = await api('POST', '/api/admin/backup', { headers: { 'X-CSRF-Token': 'nope' } });
  assert.equal(bad.status, 403);
  const t = await api('GET', '/api/admin/backup/csrf');
  assert.equal(t.status, 200);
  assert.match(t.body.token, /^[0-9a-f]{64}$/);
  const r = await api('POST', '/api/admin/backup', { headers: { 'X-CSRF-Token': t.body.token } });
  assert.equal(r.status, 503, 'the test server has no ADMIN_BACKUP_MODE, so no backup may start');
  assert.equal(r.body.code, 'BACKUP_DISABLED');
});

// ---------- Film reviews CRUD ----------
test('admin creates a DRAFT review with half-star rating; public cannot see it', async () => {
  const r = await api('POST', '/api/admin/films', {
    body: {
      title: 'Paris, Texas', year: '1984', director: 'Wim Wenders',
      genre: ['Drama', 'Road'], cast_members: 'Harry Dean Stanton, Nastassja Kinski',
      rating: 9, teaser: 'Desert melancholy.', review: 'Full review text.',
      letterboxd_url: 'https://letterboxd.com/film/paris-texas/',
      metadata: { runtime: '145 min' }
    }
  });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.status, 'draft');
  assert.equal(r.body.stars, 4.5);
  assert.deepEqual(r.body.genres, ['Drama', 'Road']);
  assert.deepEqual(r.body.cast, ['Harry Dean Stanton', 'Nastassja Kinski']);
  assert.deepEqual(r.body.metadata, { runtime: '145 min' });
  assert.ok(r.body.created_at && r.body.updated_at);
  state.filmId = r.body.id;

  const pub = await api('GET', `/api/films/${state.filmId}`, { auth: false });
  assert.equal(pub.status, 404);
  const list = await api('GET', '/api/films', { auth: false });
  assert.ok(!list.body.some(f => f.id === state.filmId));
});

test('film input validation rejects bad data', async () => {
  const bad = [
    { title: '' },
    { title: 'X', rating: 11 },
    { title: 'X', rating: 3.5 },
    { title: 'X', year: '19' },
    { title: 'X', status: 'live' },
    { title: 'X', letterboxd_url: 'https://evil.com/film' },
    { title: 'X', poster_path: 'javascript:alert(1)' },
    { title: 'X', poster_path: '/etc/passwd' },
    { title: 'X', metadata: '[1,2]' }
  ];
  for (const body of bad) {
    const r = await api('POST', '/api/admin/films', { body });
    assert.equal(r.status, 400, `should reject ${JSON.stringify(body)}`);
  }
  assert.equal((await api('PUT', '/api/admin/films/abc', { body: { title: 'x' } })).status, 400);
  assert.equal((await api('PUT', '/api/admin/films/99999', { body: { title: 'x' } })).status, 404);
});

test('admin edits, publishes, filters by genre, unpublishes', async () => {
  const before = (await api('GET', `/api/admin/films/${state.filmId}`)).body;
  await new Promise(r => setTimeout(r, 1100)); // updated_at has 1s resolution
  const upd = await api('PUT', `/api/admin/films/${state.filmId}`, { body: { teaser: 'Edited teaser' } });
  assert.equal(upd.status, 200);
  assert.equal(upd.body.teaser, 'Edited teaser');
  assert.equal(upd.body.title, 'Paris, Texas'); // untouched fields preserved
  assert.notEqual(upd.body.updated_at, before.updated_at);

  assert.equal((await api('POST', `/api/admin/films/${state.filmId}/publish`)).body.status, 'published');
  const pub = await api('GET', `/api/films/${state.filmId}`, { auth: false });
  assert.equal(pub.status, 200);
  const road = await api('GET', '/api/films?genre=Road', { auth: false });
  assert.deepEqual(road.body.map(f => f.id), [state.filmId]);
  const genres = await api('GET', '/api/films/genres', { auth: false });
  assert.ok(genres.body.includes('Road') && genres.body.includes('Sci-Fi'));

  assert.equal((await api('POST', `/api/admin/films/${state.filmId}/unpublish`)).body.status, 'draft');
  assert.equal((await api('GET', `/api/films/${state.filmId}`, { auth: false })).status, 404);
  // Re-publish for the persistence test
  await api('POST', `/api/admin/films/${state.filmId}/publish`);
});

// ---------- Uploads ----------
const PNG = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex');

test('image upload: valid PNG accepted and served; bad type rejected; oversize rejected', async () => {
  const ok = await api('POST', '/api/admin/upload/image', { form: fileForm('poster.png', 'image/png', PNG) });
  assert.equal(ok.status, 201, JSON.stringify(ok.body));
  assert.match(ok.body.path, /^\/uploads\/images\/[a-f0-9]{16}\.png$/);
  state.posterPath = ok.body.path;
  const served = await fetch(BASE + ok.body.path);
  assert.equal(served.status, 200);
  assert.equal(served.headers.get('x-content-type-options'), 'nosniff');

  const html = await api('POST', '/api/admin/upload/image', { form: fileForm('x.html', 'text/html', Buffer.from('<script>')) });
  assert.equal(html.status, 400);
  const spoof = await api('POST', '/api/admin/upload/image', { form: fileForm('x.png', 'text/html', Buffer.from('<script>')) });
  assert.equal(spoof.status, 400);
  const big = await api('POST', '/api/admin/upload/image', { form: fileForm('big.png', 'image/png', Buffer.alloc(5 * 1024 * 1024 + 10)) });
  assert.equal(big.status, 413);
});

test('poster and still images attach to a review', async () => {
  const r = await api('PUT', `/api/admin/films/${state.filmId}`, { body: { poster_path: state.posterPath } });
  assert.equal(r.body.poster_path, state.posterPath);
  const still = await api('POST', `/api/admin/films/${state.filmId}/images`, { body: { image_path: state.posterPath, caption: 'Opening shot' } });
  assert.equal(still.status, 201);
  state.stillId = still.body.id;
  const pub = await api('GET', `/api/films/${state.filmId}`, { auth: false });
  assert.equal(pub.body.images.length, 1);
  assert.equal(pub.body.images[0].caption, 'Opening shot');
});

// ---------- Music ----------
test('audio upload + track creation + persistently selected current track', async () => {
  const up = await api('POST', '/api/admin/upload/audio', { form: fileForm('song.mp3', 'audio/mpeg', Buffer.from('ID3fakeaudio')) });
  assert.equal(up.status, 201, JSON.stringify(up.body));
  assert.equal(up.body.format, 'mp3');

  const t = await api('POST', '/api/admin/tracks', {
    body: { title: 'So What', artist: 'Miles Davis', album: 'Kind of Blue', audio_path: up.body.path, album_art_path: state.posterPath }
  });
  assert.equal(t.status, 201, JSON.stringify(t.body));
  assert.equal(t.body.audio_format, 'mp3');
  state.trackId = t.body.id;

  const t2 = await api('POST', '/api/admin/tracks', { body: { title: 'Remote', audio_path: 'https://cdn.example.com/music/track.ogg' } });
  assert.equal(t2.status, 201);
  state.track2 = t2.body.id;

  assert.equal((await api('GET', '/api/tracks/current', { auth: false })).status, 404);
  await api('PUT', `/api/admin/tracks/${state.track2}/set-current`);
  await api('PUT', `/api/admin/tracks/${state.trackId}/set-current`);
  const cur = await api('GET', '/api/tracks/current', { auth: false });
  assert.equal(cur.body.id, state.trackId);
  const all = await api('GET', '/api/tracks', { auth: false });
  assert.equal(all.body.filter(x => x.is_current).length, 1, 'exactly one current track');
});

test('streaming page URLs and non-audio files are rejected as audio sources', async () => {
  for (const url of [
    'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    'https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC',
    'https://soundcloud.com/artist/track',
    'https://example.com/page.html'
  ]) {
    const r = await api('POST', '/api/admin/tracks', { body: { title: 'x', audio_path: url } });
    assert.equal(r.status, 400, `should reject ${url}`);
  }
  const exe = await api('POST', '/api/admin/upload/audio', { form: fileForm('x.exe', 'application/octet-stream', Buffer.from('MZ')) });
  assert.equal(exe.status, 400);
});

test('vinyl crackle settings are stored separately and validated', async () => {
  const d = await api('GET', '/api/settings', { auth: false });
  assert.deepEqual(d.body, { crackle_enabled: false, crackle_volume: 0.5 });
  const u = await api('PUT', '/api/admin/settings', { body: { crackle_enabled: true, crackle_volume: 0.3 } });
  assert.equal(u.status, 200);
  assert.deepEqual(u.body, { crackle_enabled: true, crackle_volume: 0.3 });
  assert.equal((await api('PUT', '/api/admin/settings', { body: { crackle_volume: 5 } })).status, 400);
  assert.equal((await api('PUT', '/api/admin/settings', { body: { is_admin: true } })).status, 400);
});

// ---------- Projects CRUD & Validation ----------
test('public can list the 3 seeded projects; admin can create, edit, unpublish/publish, and validate projects', async () => {
  const initial = await api('GET', '/api/projects', { auth: false });
  assert.equal(initial.status, 200);
  assert.equal(initial.body.length, 3);
  assert.equal(initial.body[0].title, 'ToneSynth Web Audio Engine');

  // Create a new project
  const created = await api('POST', '/api/admin/projects', {
    body: {
      title: 'Analog Groove Visualizer',
      description: 'Real-time WebGL oscilloscope for vinyl playback.',
      tech_stack: 'WebGL / Web Audio',
      source_url: 'https://github.com/ioesspie/groove-viz',
      live_url: 'https://example.com/groove-viz',
      image_path: state.posterPath,
      sort_order: 0
    }
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.equal(created.body.status, 'published');
  state.projectId = created.body.id;

  // Visible publicly
  const pubList = await api('GET', '/api/projects', { auth: false });
  assert.equal(pubList.body.length, 4);
  assert.ok(pubList.body.some(p => p.id === state.projectId));

  // Edit project
  const edited = await api('PUT', `/api/admin/projects/${state.projectId}`, {
    body: { description: 'Updated oscilloscope description.' }
  });
  assert.equal(edited.status, 200);
  assert.equal(edited.body.description, 'Updated oscilloscope description.');
  assert.equal(edited.body.title, 'Analog Groove Visualizer');

  // Unpublish hides from public
  const unpub = await api('POST', `/api/admin/projects/${state.projectId}/unpublish`);
  assert.equal(unpub.status, 200);
  assert.equal(unpub.body.status, 'draft');
  assert.equal((await api('GET', `/api/projects/${state.projectId}`, { auth: false })).status, 404);

  // Re-publish for persistence test
  assert.equal((await api('POST', `/api/admin/projects/${state.projectId}/publish`)).body.status, 'published');

  // Validation rejects invalid inputs
  for (const bad of [
    { title: '' },
    { title: 'X', status: 'archived' },
    { title: 'X', source_url: 'javascript:alert(1)' },
    { title: 'X', live_url: 'not-a-url' },
    { title: 'X', image_path: '/etc/passwd' }
  ]) {
    const r = await api('POST', '/api/admin/projects', { body: bad });
    assert.equal(r.status, 400, `should reject ${JSON.stringify(bad)}`);
  }
});

// ---------- Multiple Project Links & Backwards Compatibility ----------
test('multiple project links: creation with >2 links, edit/reorder/remove, backwards compatibility, url validation, and public display', async () => {
  // 1. Create project with 4 links (> 2 links)
  const initialLinks = [
    { title: 'Documentation', url: 'https://docs.example.com/guide', sort_order: 0 },
    { title: 'YouTube Demo', url: 'https://youtube.com/watch?v=12345', sort_order: 1 },
    { title: 'itch.io Page', url: 'https://ioesspie.itch.io/game', sort_order: 2 },
    { title: 'GitHub Repository', url: 'https://github.com/ioesspie/repo', sort_order: 3 }
  ];

  const created = await api('POST', '/api/admin/projects', {
    body: {
      title: 'Multi-Link Showcase',
      description: 'Showcasing multiple labeled external links.',
      tech_stack: 'Node / SQLite',
      links: initialLinks,
      sort_order: 10
    }
  });

  assert.equal(created.status, 201);
  assert.ok(created.body.id);
  const multiId = created.body.id;
  assert.equal(created.body.links.length, 4);
  assert.equal(created.body.links[0].title, 'Documentation');
  assert.equal(created.body.links[1].title, 'YouTube Demo');
  assert.equal(created.body.links[2].title, 'itch.io Page');
  assert.equal(created.body.links[3].title, 'GitHub Repository');

  // Verify public GET /api/projects/:id returns all links
  const pubItem = await api('GET', `/api/projects/${multiId}`, { auth: false });
  assert.equal(pubItem.status, 200);
  assert.equal(pubItem.body.links.length, 4);
  assert.equal(pubItem.body.links[0].url, 'https://docs.example.com/guide');

  // Verify public GET /api/projects list contains project with links
  const pubAll = await api('GET', '/api/projects', { auth: false });
  const foundInList = pubAll.body.find(p => p.id === multiId);
  assert.ok(foundInList);
  assert.equal(foundInList.links.length, 4);

  // 2. Edit, reorder, remove, and add links via PUT
  const updatedLinks = [
    { title: 'itch.io Page', url: 'https://ioesspie.itch.io/game', sort_order: 0 }, // moved up
    { title: 'Documentation', url: 'https://docs.example.com/guide-v2', sort_order: 1 },
    { title: 'Presentation Slides', url: 'https://slides.example.com/pitch', sort_order: 2 } // new link, YouTube & GitHub removed
  ];

  const edited = await api('PUT', `/api/admin/projects/${multiId}`, {
    body: {
      links: updatedLinks
    }
  });

  assert.equal(edited.status, 200);
  assert.equal(edited.body.links.length, 3);
  assert.equal(edited.body.links[0].title, 'itch.io Page');
  assert.equal(edited.body.links[1].title, 'Documentation');
  assert.equal(edited.body.links[1].url, 'https://docs.example.com/guide-v2');
  assert.equal(edited.body.links[2].title, 'Presentation Slides');

  // Verify persistence after re-fetching from admin endpoint
  const refetched = await api('GET', `/api/admin/projects/${multiId}`);
  assert.equal(refetched.status, 200);
  assert.equal(refetched.body.links.length, 3);
  assert.equal(refetched.body.links[0].title, 'itch.io Page');

  // 3. Backwards compatibility: project created without links array, using legacy source_url / live_url
  const legacyProj = await api('POST', '/api/admin/projects', {
    body: {
      title: 'Legacy Two-Link Project',
      source_url: 'https://github.com/ioesspie/legacy',
      live_url: 'https://example.com/legacy-demo'
    }
  });
  assert.equal(legacyProj.status, 201);
  assert.equal(legacyProj.body.links.length, 2);
  assert.equal(legacyProj.body.links[0].title, 'Source Code');
  assert.equal(legacyProj.body.links[0].url, 'https://github.com/ioesspie/legacy');
  assert.equal(legacyProj.body.links[1].title, 'Live Demo');
  assert.equal(legacyProj.body.links[1].url, 'https://example.com/legacy-demo');

  // 4. Project with 0 links displays correctly with empty links array
  const emptyLinkProj = await api('POST', '/api/admin/projects', {
    body: {
      title: 'Zero-Link Project',
      links: []
    }
  });
  assert.equal(emptyLinkProj.status, 201);
  assert.deepEqual(emptyLinkProj.body.links, []);

  // 5. Validation: rejects invalid URL, missing title, unsafe javascript: URL
  for (const badLinks of [
    [{ title: '', url: 'https://valid.com' }], // missing title
    [{ title: 'Valid Label', url: '' }], // missing URL
    [{ title: 'Valid Label', url: 'javascript:alert(1)' }], // unsafe protocol
    [{ title: 'Valid Label', url: 'not-a-valid-url' }], // invalid URL format
    [{ title: 'A'.repeat(201), url: 'https://valid.com' }] // label too long
  ]) {
    const badRes = await api('POST', '/api/admin/projects', {
      body: {
        title: 'Bad Link Project',
        links: badLinks
      }
    });
    assert.equal(badRes.status, 400, `should reject bad links: ${JSON.stringify(badLinks)}`);
  }

  // Cleanup created projects
  await api('DELETE', `/api/admin/projects/${multiId}`);
  await api('DELETE', `/api/admin/projects/${legacyProj.body.id}`);
  await api('DELETE', `/api/admin/projects/${emptyLinkProj.body.id}`);
});

test('importDefaults runs idempotently and populates project links without duplicating', async () => {
  const origDbPath = process.env.DB_PATH;
  try {
    process.env.DB_PATH = ENV.DB_PATH;
    const importDefaults = require('./importDefaults');
    // First run
    assert.doesNotThrow(() => importDefaults());
    // Second run to verify idempotency
    assert.doesNotThrow(() => importDefaults());

    // Verify that all default projects in database have their links intact
    const pubProjects = (await api('GET', '/api/projects', { auth: false })).body;
    const streetChess = pubProjects.find(p => p.title.toLowerCase().includes('street chess'));
    assert.ok(streetChess, 'Street Chess was imported');
    assert.ok(streetChess.links && streetChess.links.length >= 2, 'Street Chess has at least 2 links');
    const docLink = streetChess.links.find(l => l.title === 'Project Documentation' || l.title === 'Documentation');
    assert.ok(docLink, 'Street Chess has Documentation link');
    assert.ok(docLink.url.includes('docs.google.com'), 'Documentation URL is intact');
  } finally {
    if (origDbPath !== undefined) {
      process.env.DB_PATH = origDbPath;
    } else {
      delete process.env.DB_PATH;
    }
  }
});

test('frontend project modal renders all project links with custom labels, icons, and safe attributes', () => {
  const vm = require('node:vm');
  const jsCode = fs.readFileSync(path.join(__dirname, '..', 'iancu.js'), 'utf8');

  function makeClassList(initial = []) {
    const set = new Set(initial);
    return {
      add: (...cls) => cls.forEach(c => set.add(c)),
      remove: (...cls) => cls.forEach(c => set.delete(c)),
      contains: c => set.has(c),
      toggle: (c, force) => (force === undefined ? (set.has(c) ? set.delete(c) : set.add(c)) : (force ? set.add(c) : set.delete(c)))
    };
  }

  class MockElement {
    constructor(tag = 'div', id = '') {
      this.tagName = tag.toUpperCase();
      this.id = id;
      this.className = '';
      this.classList = makeClassList();
      this.children = [];
      this.attributes = {};
      this.style = {};
      this.innerText = '';
      this.innerHTML = '';
      this.src = '';
      this.alt = '';
      this.href = '';
      this.target = '';
      this.rel = '';
      this.scrollTop = 0;
    }
    setAttribute(name, val) { this.attributes[name] = String(val); }
    getAttribute(name) { return this.attributes[name] || null; }
    appendChild(child) {
      this.children.push(child);
      return child;
    }
    querySelector(sel) {
      if (sel === 'img') return this.children.find(c => c.tagName === 'IMG') || null;
      return null;
    }
    querySelectorAll() { return []; }
  }

  const elements = {
    'project-modal': new MockElement('div', 'project-modal'),
    'project-modal-card': new MockElement('div', 'project-modal-card'),
    'project-modal-image': new MockElement('img', 'project-modal-image'),
    'project-modal-image-placeholder': new MockElement('div', 'project-modal-image-placeholder'),
    'project-modal-title': new MockElement('h3', 'project-modal-title'),
    'project-modal-tech-section': new MockElement('div', 'project-modal-tech-section'),
    'project-modal-tech-tags': new MockElement('div', 'project-modal-tech-tags'),
    'project-modal-links-section': new MockElement('div', 'project-modal-links-section'),
    'project-modal-links-container': new MockElement('div', 'project-modal-links-container'),
    'project-modal-desc': new MockElement('p', 'project-modal-desc')
  };
  elements['project-modal'].classList.add('hidden');
  elements['project-modal-links-section'].classList.add('hidden');

  const sandbox = {
    document: {
      getElementById: id => elements[id] || null,
      querySelector: () => null,
      querySelectorAll: () => [],
      createElement: tag => new MockElement(tag)
    },
    window: {
      innerWidth: 1200,
      innerHeight: 800,
      addEventListener: () => {},
      matchMedia: () => ({ matches: false, addEventListener: () => {} })
    },
    fetch: () => Promise.resolve({ ok: true, json: async () => [] }),
    console
  };
  sandbox.window.document = sandbox.document;
  vm.createContext(sandbox);
  vm.runInContext(jsCode, sandbox);

  // Verify icon helper
  assert.equal(sandbox.getProjectLinkIcon('GitHub Repo', 'https://github.com/abc'), 'fa-brands fa-github');
  assert.equal(sandbox.getProjectLinkIcon('itch.io Page', 'https://abc.itch.io'), 'fa-brands fa-itch-io');
  assert.equal(sandbox.getProjectLinkIcon('YouTube Demo', 'https://youtu.be/123'), 'fa-brands fa-youtube');
  assert.equal(sandbox.getProjectLinkIcon('Instagram Page', 'https://instagram.com/abc'), 'fa-brands fa-instagram');
  assert.equal(sandbox.getProjectLinkIcon('Documentation', 'https://docs.google.com/abc'), 'fa-solid fa-file-lines');
  assert.equal(sandbox.getProjectLinkIcon('Live Demo', 'https://example.com/demo'), 'fa-solid fa-play');

  // Verify openProjectModal with 3 links
  const testProject = {
    id: 99,
    title: 'Multi-Link DOM Test',
    description: 'Testing modal rendering with links.',
    links: [
      { title: 'itch.io Page', url: 'https://ioesspie.itch.io/test' },
      { title: 'Documentation', url: 'https://docs.google.com/test' },
      { title: 'YouTube Demo', url: 'https://youtube.com/watch?v=test' }
    ]
  };

  sandbox.openProjectModal(testProject);

  assert.equal(elements['project-modal-links-section'].classList.contains('hidden'), false, 'links section should be visible');
  const renderedLinks = elements['project-modal-links-container'].children;
  assert.equal(renderedLinks.length, 3, 'should render 3 link anchors');

  // Verify link attributes
  assert.equal(renderedLinks[0].href, 'https://ioesspie.itch.io/test');
  assert.equal(renderedLinks[0].target, '_blank');
  assert.equal(renderedLinks[0].rel, 'noopener noreferrer');
  assert.equal(renderedLinks[0].getAttribute('role'), 'link');
  assert.equal(renderedLinks[0].getAttribute('aria-label'), 'itch.io Page (opens in a new tab)');

  // Verify modal without links hides links section
  sandbox.openProjectModal({ id: 100, title: 'No Links Project', links: [] });
  assert.equal(elements['project-modal-links-section'].classList.contains('hidden'), true, 'links section hidden when no links');
});

// ---------- About Me Read, Update & Validation ----------
test('public can read seeded About Me; admin can update and validate About Me', async () => {
  const initial = await api('GET', '/api/about', { auth: false });
  assert.equal(initial.status, 200);
  assert.equal(initial.body.name, 'Iancu-Victor Jelea');
  assert.ok(Array.isArray(initial.body.skills) && initial.body.skills.includes('C++'));

  const updated = await api('PUT', '/api/admin/about', {
    body: {
      name: 'Iancu-Victor Jelea',
      headline: 'Systems & Backend Developer',
      location: 'Bucharest, Romania',
      bio: 'Updated bio text for persistence verification.',
      skills: ['C++', 'Node.js', 'SQLite', 'Film Criticism'],
      avatar_path: '/images/iancu.jpeg'
    }
  });
  assert.equal(updated.status, 200, JSON.stringify(updated.body));
  assert.equal(updated.body.headline, 'Systems & Backend Developer');
  assert.equal(updated.body.bio, 'Updated bio text for persistence verification.');
  assert.deepEqual(updated.body.skills, ['C++', 'Node.js', 'SQLite', 'Film Criticism']);

  // Validation rejects invalid updates
  assert.equal((await api('PUT', '/api/admin/about', { body: {} })).status, 400);
  assert.equal((await api('PUT', '/api/admin/about', { body: { name: '' } })).status, 400);
  assert.equal((await api('PUT', '/api/admin/about', { body: { bio: '' } })).status, 400);
  assert.equal((await api('PUT', '/api/admin/about', { body: { avatar_path: 'javascript:alert(1)' } })).status, 400);
});

// ---------- Image Positioning Across All 5 Locations ----------
test('image positioning saves across all 5 upload locations, supports multi-context, preserves on partial edits, validates input, and leaves uploaded files unchanged', async () => {
  // 1. Seeded records without positioning data have null position and remain intact
  const seededFilms = (await api('GET', '/api/films', { auth: false })).body;
  const bladeRunner = seededFilms.find(f => f.title === 'Blade Runner 2049');
  assert.ok(bladeRunner, 'seeded film exists');
  assert.equal(bladeRunner.poster_position, null, 'existing film without positioning has null poster_position');

  const seededProjects = (await api('GET', '/api/projects', { auth: false })).body;
  const toneSynth = seededProjects.find(p => p.title === 'ToneSynth Web Audio Engine');
  assert.ok(toneSynth, 'seeded project exists');
  assert.equal(toneSynth.image_position, null, 'existing project without positioning has null image_position');

  // 2. Film poster positioning with independent display contexts (card 3:4 vs modal 2:3)
  const posterPos = {
    card: { x: 22.5, y: 78.4, zoom: 1.65 },
    modal: { x: 64.2, y: 31.8, zoom: 1.25 }
  };
  const updFilm = await api('PUT', `/api/admin/films/${state.filmId}`, {
    body: { poster_position: posterPos }
  });
  assert.equal(updFilm.status, 200);
  assert.deepEqual(updFilm.body.poster_position, posterPos);

  // Editing another field on the film does NOT reset poster_position
  const editFilmTitle = await api('PUT', `/api/admin/films/${state.filmId}`, {
    body: { teaser: 'Edited teaser' }
  });
  assert.equal(editFilmTitle.status, 200);
  assert.deepEqual(editFilmTitle.body.poster_position, posterPos, 'editing film does not reset poster_position');

  // 3. Film review still positioning (updating existing still & adding new positioned still)
  const stillPos = { still: { x: 15.5, y: 82.3, zoom: 2.1 } };
  const updStill = await api('PUT', `/api/admin/films/images/${state.stillId}`, {
    body: { image_position: stillPos }
  });
  assert.equal(updStill.status, 200);
  assert.deepEqual(updStill.body.image_position, stillPos);
  assert.equal(updStill.body.caption, 'Opening shot', 'updating still position preserves caption');

  // 4. Project image positioning
  const projPos = { card: { x: 40.2, y: 60.8, zoom: 1.45 } };
  const updProj = await api('PUT', `/api/admin/projects/${state.projectId}`, {
    body: { image_position: projPos }
  });
  assert.equal(updProj.status, 200);
  assert.deepEqual(updProj.body.image_position, projPos);

  // Editing another field on the project does NOT reset image_position
  const editProj = await api('PUT', `/api/admin/projects/${state.projectId}`, {
    body: { description: 'Updated oscilloscope description.' }
  });
  assert.equal(editProj.status, 200);
  assert.deepEqual(editProj.body.image_position, projPos, 'editing project does not reset image_position');

  // 5. About Me avatar positioning
  const avatarPos = { avatar: { x: 55.4, y: 24.6, zoom: 1.8 } };
  const updAbout = await api('PUT', '/api/admin/about', {
    body: { avatar_position: avatarPos }
  });
  assert.equal(updAbout.status, 200);
  assert.deepEqual(updAbout.body.avatar_position, avatarPos);
  assert.equal(updAbout.body.headline, 'Systems & Backend Developer', 'updating avatar_position preserves bio & headline');

  // 6. Music track album artwork positioning with independent contexts (player 1:1 square vs disc 1:1 circle)
  const trackPos = {
    player: { x: 30.1, y: 69.9, zoom: 1.5 },
    disc: { x: 50, y: 50, zoom: 1.95 }
  };
  const updTrack = await api('PUT', `/api/admin/tracks/${state.trackId}`, {
    body: { album_art_position: trackPos }
  });
  assert.equal(updTrack.status, 200);
  assert.deepEqual(updTrack.body.album_art_position, trackPos);

  // Editing another field on the track does NOT reset album_art_position
  const editTrack = await api('PUT', `/api/admin/tracks/${state.trackId}`, {
    body: { album: 'Kind of Blue (Remastered)' }
  });
  assert.equal(editTrack.status, 200);
  assert.deepEqual(editTrack.body.album_art_position, trackPos, 'editing track does not reset album_art_position');

  // 7. Uploading a replacement image AND updating crop/positioning persists both new path and new position
  const replacementUpload = await api('POST', '/api/admin/upload/image', { form: fileForm('replacement.png', 'image/png', PNG) });
  assert.equal(replacementUpload.status, 201);
  const newImgPath = replacementUpload.body.path;
  assert.notEqual(newImgPath, state.posterPath, 'replacement upload produces a distinct stored file path');

  const replacedFilm = await api('PUT', `/api/admin/films/${state.filmId}`, {
    body: { poster_path: newImgPath, poster_position: posterPos }
  });
  assert.equal(replacedFilm.status, 200);
  assert.equal(replacedFilm.body.poster_path, newImgPath);
  assert.deepEqual(replacedFilm.body.poster_position, posterPos);

  const replacedProj = await api('PUT', `/api/admin/projects/${state.projectId}`, {
    body: { image_path: newImgPath, image_position: projPos }
  });
  assert.equal(replacedProj.status, 200);
  assert.equal(replacedProj.body.image_path, newImgPath);
  assert.deepEqual(replacedProj.body.image_position, projPos);

  const replacedAbout = await api('PUT', '/api/admin/about', {
    body: { avatar_path: newImgPath, avatar_position: avatarPos }
  });
  assert.equal(replacedAbout.status, 200);
  assert.equal(replacedAbout.body.avatar_path, newImgPath);
  assert.deepEqual(replacedAbout.body.avatar_position, avatarPos);

  const replacedTrack = await api('PUT', `/api/admin/tracks/${state.trackId}`, {
    body: { album_art_path: newImgPath, album_art_position: trackPos }
  });
  assert.equal(replacedTrack.status, 200);
  assert.equal(replacedTrack.body.album_art_path, newImgPath);
  assert.deepEqual(replacedTrack.body.album_art_position, trackPos);

  state.replacementPath = newImgPath;

  // 8. Original uploaded image file remains byte-for-byte unchanged on disk and over HTTP
  const servedImg = await fetch(BASE + state.posterPath);
  assert.equal(servedImg.status, 200);
  const servedBytes = Buffer.from(await servedImg.arrayBuffer());
  assert.deepEqual(servedBytes, PNG, 'original uploaded image bytes remain untouched');

  // 9. Validation rejects invalid positioning payloads
  const badPositions = [
    { x: -1, y: 50, zoom: 1 },
    { x: 50, y: 101, zoom: 1 },
    { x: 50, y: 50, zoom: 0.5 },
    { x: 50, y: 50, zoom: 6 },
    { unknown_ctx: { x: 50, y: 50, zoom: 1 } },
    [1, 2, 3],
    'not-valid-json'
  ];
  for (const badPos of badPositions) {
    const r = await api('PUT', `/api/admin/films/${state.filmId}`, { body: { poster_position: badPos } });
    assert.equal(r.status, 400, `should reject invalid poster_position: ${JSON.stringify(badPos)}`);
  }

  state.expectedPositions = { posterPos, stillPos, projPos, avatarPos, trackPos };
});

// ---------- Persistence across restart ----------
test('data AND admin session persist across a server restart', async () => {
  await stopServer();
  await startServer();

  const film = await api('GET', `/api/films/${state.filmId}`, { auth: false });
  assert.equal(film.status, 200);
  assert.equal(film.headers.get('cache-control'), 'no-store');
  assert.equal(film.body.teaser, 'Edited teaser');
  assert.equal(film.body.poster_path, state.replacementPath, 'replacement poster_path survives server restart');
  assert.deepEqual(film.body.poster_position, state.expectedPositions.posterPos, 'film poster_position survives server restart');
  assert.equal(film.body.images.length, 1);
  assert.deepEqual(film.body.images[0].image_position, state.expectedPositions.stillPos, 'film still image_position survives server restart');

  const proj = await api('GET', `/api/projects/${state.projectId}`, { auth: false });
  assert.equal(proj.status, 200);
  assert.equal(proj.headers.get('cache-control'), 'no-store');
  assert.equal(proj.body.description, 'Updated oscilloscope description.');
  assert.equal(proj.body.image_path, state.replacementPath, 'replacement project image_path survives server restart');
  assert.deepEqual(proj.body.image_position, state.expectedPositions.projPos, 'project image_position survives server restart');

  const about = await api('GET', '/api/about', { auth: false });
  assert.equal(about.status, 200);
  assert.equal(about.headers.get('cache-control'), 'no-store');
  assert.equal(about.body.headline, 'Systems & Backend Developer');
  assert.equal(about.body.bio, 'Updated bio text for persistence verification.');
  assert.equal(about.body.avatar_path, state.replacementPath, 'replacement avatar_path survives server restart');
  assert.deepEqual(about.body.avatar_position, state.expectedPositions.avatarPos, 'about avatar_position survives server restart');

  const curTrack = await api('GET', '/api/tracks/current', { auth: false });
  assert.equal(curTrack.headers.get('cache-control'), 'no-store');
  assert.equal(curTrack.body.id, state.trackId);
  assert.equal(curTrack.body.album_art_path, state.replacementPath, 'replacement album_art_path survives server restart');
  assert.deepEqual(curTrack.body.album_art_position, state.expectedPositions.trackPos, 'track album_art_position survives server restart');
  assert.equal((await api('GET', '/api/settings', { auth: false })).body.crackle_enabled, true);
  assert.equal((await fetch(BASE + state.posterPath)).status, 200, 'uploaded file persists');
  assert.equal((await api('GET', '/api/auth/check')).status, 200, 'session persists (SQLite store)');
});

// ---------- Optional TMDB import ----------
test('TMDB endpoints require an admin session', async () => {
  for (const u of ['/api/admin/movies/search?q=matrix', '/api/admin/movies/603']) {
    assert.equal((await api('GET', u, { auth: false })).status, 401, u);
  }
});

test('TMDB search validates input and returns title/year/poster suggestions', async () => {
  assert.equal((await api('GET', '/api/admin/movies/search')).status, 400);
  assert.equal((await api('GET', '/api/admin/movies/search?q=%20%20')).status, 400);
  assert.equal((await api('GET', '/api/admin/movies/search?q=' + 'a'.repeat(101))).status, 400);
  assert.equal((await api('GET', '/api/admin/movies/search?q=a&q=b')).status, 400);

  const r = await api('GET', '/api/admin/movies/search?q=matrix');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.results.length, 3);
  assert.deepEqual(r.body.results[0], {
    id: 603, title: 'The Matrix', original_title: 'The Matrix', year: '1999',
    poster: 'https://image.tmdb.org/t/p/w92/matrix.jpg'
  });
  assert.equal(r.body.results[1].poster, null, 'missing poster stays null');
  assert.equal(r.body.results[2].year, null, 'missing year stays null');

  const none = await api('GET', '/api/admin/movies/search?q=nothingmatches');
  assert.equal(none.status, 200);
  assert.deepEqual(none.body.results, []);

  // the key is used server-side only and never appears in what the browser receives
  assert.ok(tmdbRequests.some(x => x.path === '/tmdb/search/movie' && x.params.api_key === TEST_TMDB_KEY));
  assert.ok(!JSON.stringify([r.body, none.body]).includes(TEST_TMDB_KEY));
});

test('TMDB details map onto existing fields, extras go to metadata, personal fields are never produced', async () => {
  const r = await api('GET', '/api/admin/movies/603');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const { film, metadata } = r.body;
  assert.deepEqual(film, {
    title: 'The Matrix', year: '1999',
    director: 'Lana Wachowski, Lilly Wachowski',
    genre: 'Action, Sci-Fi',
    cast_members: Array.from({ length: 10 }, (_, i) => `Actor ${15 - i}`).join(', '),
    poster_path: 'https://image.tmdb.org/t/p/w500/matrix.jpg'
  });
  // dedicated fields are not duplicated in metadata
  for (const k of ['title', 'year', 'director', 'genre', 'cast', 'cast_members', 'poster']) assert.ok(!(k in metadata), k);
  assert.equal(metadata.runtime, '136 min', 'public site reads metadata.runtime');
  assert.equal(metadata.synopsis, 'A hacker learns the truth about reality.');
  assert.equal(metadata.tagline, 'Welcome to the Real World.');
  assert.equal(metadata.original_language, 'English');
  assert.equal(metadata.release_date, '1999-03-30');
  assert.equal(metadata.release_status, 'Released');
  assert.equal(metadata.certification, 'R');
  assert.equal(metadata.production_companies, 'Warner Bros. Pictures, Village Roadshow Pictures');
  assert.equal(metadata.production_countries, 'United States of America');
  assert.equal(metadata.spoken_languages, 'English');
  assert.equal(metadata.collection, 'The Matrix Collection');
  assert.equal(metadata.budget, '$63,000,000');
  assert.equal(metadata.revenue, '$463,517,383');
  assert.equal(metadata.keywords, 'simulation, dystopia');
  assert.equal(metadata.writers, 'Lana Wachowski');
  assert.equal(metadata.producers, 'Joel Silver');
  assert.equal(metadata.composer, 'Don Davis');
  assert.equal(metadata.cinematography, 'Bill Pope');
  assert.equal(metadata.editor, 'Zach Staenberg');
  assert.equal(metadata.imdb_id, 'tt0133093');
  assert.equal(metadata.backdrop_url, 'https://image.tmdb.org/t/p/w1280/back.jpg');
  assert.equal(metadata.tmdb_id, '603');
  assert.ok(Object.values(metadata).every(v => typeof v === 'string' && v.trim()), 'no empty entries');
  assert.ok(JSON.stringify(metadata).length < 4000);
  for (const k of ['rating', 'teaser', 'review', 'letterboxd_url', 'status']) {
    assert.ok(!(k in film) && !(k in metadata), `${k} is never imported`);
  }
  assert.ok(!JSON.stringify(r.body).includes(TEST_TMDB_KEY));
});

test('TMDB details with little data produce no meaningless empty entries', async () => {
  const r = await api('GET', '/api/admin/movies/777');
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.film, { title: 'Obscure Short', year: null, director: null, genre: null, cast_members: null, poster_path: null });
  assert.deepEqual(r.body.metadata, { tmdb_id: '777' });
});

test('TMDB errors are handled gracefully (bad id, unknown movie, rate limit, upstream failure)', async () => {
  for (const id of ['abc', '0', '-5', '1.5', '99999999999']) {
    assert.equal((await api('GET', `/api/admin/movies/${id}`)).status, 400, id);
  }
  const missing = await api('GET', '/api/admin/movies/424242');
  assert.equal(missing.status, 404);
  assert.match(missing.body.error, /not found/i);

  const limited = await api('GET', '/api/admin/movies/429');
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get('retry-after'), '12');
  assert.match(limited.body.error, /rate limit/i);
  const limitedSearch = await api('GET', '/api/admin/movies/search?q=ratelimit');
  assert.equal(limitedSearch.status, 429);

  const boom = await api('GET', '/api/admin/movies/500');
  assert.equal(boom.status, 502);
  assert.ok(!JSON.stringify(boom.body).includes(TEST_TMDB_KEY), 'upstream text is not relayed');
  assert.equal(boom.headers.get('cache-control'), 'no-store');
});

test('an imported film (https poster + metadata) saves and persists via the existing film routes; review, rating and teaser stay as written', async () => {
  const imp = (await api('GET', '/api/admin/movies/603')).body;
  const created = await api('POST', '/api/admin/films', {
    body: {
      ...imp.film, metadata: { ...imp.metadata, watched_on: '2026-10-01' },
      rating: 9, teaser: 'My own teaser.', review: 'My own review.', letterboxd_url: 'https://letterboxd.com/film/the-matrix/'
    }
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.equal(created.body.status, 'draft', 'importing never publishes');
  const got = (await api('GET', `/api/admin/films/${created.body.id}`)).body;
  assert.equal(got.title, 'The Matrix');
  assert.equal(got.poster_path, 'https://image.tmdb.org/t/p/w500/matrix.jpg');
  assert.deepEqual(got.genres, ['Action', 'Sci-Fi']);
  assert.equal(got.cast.length, 10);
  assert.equal(got.metadata.runtime, '136 min');
  assert.equal(got.metadata.production_companies, 'Warner Bros. Pictures, Village Roadshow Pictures');
  assert.equal(got.metadata.watched_on, '2026-10-01', 'manually added metadata coexists');
  assert.equal(got.rating, 9);
  assert.equal(got.teaser, 'My own teaser.');
  assert.equal(got.review, 'My own review.');

  // metadata stays editable: a partial update replaces it without touching personal content
  const edited = await api('PUT', `/api/admin/films/${created.body.id}`, { body: { metadata: { ...got.metadata, tagline: 'Edited tagline' } } });
  assert.equal(edited.status, 200);
  assert.equal(edited.body.metadata.tagline, 'Edited tagline');
  assert.equal(edited.body.review, 'My own review.');
  assert.equal((await api('DELETE', `/api/admin/films/${created.body.id}`)).status, 200);
});

test('admin form wires the TMDB search without leaking the key or letting Enter save', () => {
  const adminHtml = fs.readFileSync(path.join(__dirname, '..', 'admin.html'), 'utf8');
  const adminJs = fs.readFileSync(path.join(__dirname, '..', 'admin.js'), 'utf8');
  assert.match(adminJs, /\/api\/admin\/movies\/search\?q=/);
  assert.match(adminJs, /id="tmdb-q"/);
  assert.match(adminJs, /e\.key === 'Enter'[\s\S]{0,80}e\.preventDefault\(\)/, 'Enter in the search box is not a form submit');
  assert.match(adminJs, /setTimeout\(\(\) => search\(q\), 300\)/, 'debounced');
  assert.match(adminJs, /This product uses the TMDB API but is not endorsed or certified by/);
  for (const text of [adminHtml, adminJs]) {
    assert.ok(!text.includes(TEST_TMDB_KEY) && !/api_key|TMDB_API_KEY/.test(text), 'no TMDB key material in browser files');
  }
});

// ---------- Deletes ----------
test('admin deletes still, track, project, and review (stills cascade)', async () => {
  assert.equal((await api('DELETE', `/api/admin/films/images/${state.stillId}`)).status, 200);
  assert.equal((await api('DELETE', `/api/admin/tracks/${state.track2}`)).status, 200);
  assert.equal((await api('DELETE', `/api/admin/projects/${state.projectId}`)).status, 200);
  assert.equal((await api('GET', `/api/admin/projects/${state.projectId}`)).status, 404);
  assert.equal((await api('DELETE', `/api/admin/projects/${state.projectId}`)).status, 404);
  await api('POST', `/api/admin/films/${state.filmId}/images`, { body: { image_path: state.posterPath } });
  assert.equal((await api('DELETE', `/api/admin/films/${state.filmId}`)).status, 200);
  assert.equal((await api('GET', `/api/admin/films/${state.filmId}`)).status, 404);
  assert.equal((await api('DELETE', `/api/admin/films/${state.filmId}`)).status, 404);
});

// ---------- Media Cleanup (Unreferenced & Orphaned Uploads) ----------
test('media cleanup: replacing or deleting records removes unreferenced files, preserves shared references until last reference removed, never touches /images/... or https://..., and prunes aged orphans', async () => {
  const uploadImg = async (name = 'img.png') => {
    const r = await api('POST', '/api/admin/upload/image', { form: fileForm(name, 'image/png', PNG) });
    assert.equal(r.status, 201);
    return r.body.path;
  };
  const uploadAud = async (name = 'song.mp3') => {
    const r = await api('POST', '/api/admin/upload/audio', { form: fileForm(name, 'audio/mpeg', Buffer.from('ID3fakeaudio')) });
    assert.equal(r.status, 201);
    return r.body.path;
  };
  const diskPath = (urlPath) => path.join(ENV.UPLOADS_DIR, urlPath.replace(/^\/uploads\//, ''));
  const existsOnDisk = (urlPath) => fs.existsSync(diskPath(urlPath));

  // 1. Track: replacing album_art_path & audio_path deletes old files; deleting track deletes remaining files
  const trackArt1 = await uploadImg('track-art-1.png');
  const trackArt2 = await uploadImg('track-art-2.png');
  const trackAud1 = await uploadAud('track-aud-1.mp3');
  const trackAud2 = await uploadAud('track-aud-2.mp3');
  assert.ok(existsOnDisk(trackArt1) && existsOnDisk(trackArt2) && existsOnDisk(trackAud1) && existsOnDisk(trackAud2));

  const createdTrack = await api('POST', '/api/admin/tracks', {
    body: { title: 'Cleanup Track', audio_path: trackAud1, album_art_path: trackArt1 }
  });
  assert.equal(createdTrack.status, 201);

  const updatedTrack = await api('PUT', `/api/admin/tracks/${createdTrack.body.id}`, {
    body: { audio_path: trackAud2, album_art_path: trackArt2 }
  });
  assert.equal(updatedTrack.status, 200);
  assert.equal(existsOnDisk(trackArt1), false, 'old unreferenced track album art removed on PUT');
  assert.equal(existsOnDisk(trackAud1), false, 'old unreferenced track audio removed on PUT');
  assert.equal(existsOnDisk(trackArt2), true, 'new track album art kept');
  assert.equal(existsOnDisk(trackAud2), true, 'new track audio kept');

  assert.equal((await api('DELETE', `/api/admin/tracks/${createdTrack.body.id}`)).status, 200);
  assert.equal(existsOnDisk(trackArt2), false, 'track album art removed on DELETE');
  assert.equal(existsOnDisk(trackAud2), false, 'track audio removed on DELETE');

  // 2. Film & Film Stills: replacing poster_path, deleting still, and cascade-deleting film + stills
  const poster1 = await uploadImg('poster-1.png');
  const poster2 = await uploadImg('poster-2.png');
  const still1 = await uploadImg('still-1.png');
  const still2 = await uploadImg('still-2.png');

  const createdFilm = await api('POST', '/api/admin/films', {
    body: { title: 'Cleanup Film', poster_path: poster1 }
  });
  assert.equal(createdFilm.status, 201);

  const s1 = await api('POST', `/api/admin/films/${createdFilm.body.id}/images`, { body: { image_path: still1 } });
  const s2 = await api('POST', `/api/admin/films/${createdFilm.body.id}/images`, { body: { image_path: still2 } });
  assert.equal(s1.status, 201);
  assert.equal(s2.status, 201);

  // Replace film poster
  assert.equal((await api('PUT', `/api/admin/films/${createdFilm.body.id}`, { body: { poster_path: poster2 } })).status, 200);
  assert.equal(existsOnDisk(poster1), false, 'old unreferenced film poster removed on PUT');
  assert.equal(existsOnDisk(poster2), true, 'new film poster kept');

  // Delete single still
  assert.equal((await api('DELETE', `/api/admin/films/images/${s1.body.id}`)).status, 200);
  assert.equal(existsOnDisk(still1), false, 'deleted still image removed from disk');
  assert.equal(existsOnDisk(still2), true, 'remaining still image kept on disk');

  // Delete film -> cascades to remaining still2 and removes both poster2 and still2 from disk
  assert.equal((await api('DELETE', `/api/admin/films/${createdFilm.body.id}`)).status, 200);
  assert.equal(existsOnDisk(poster2), false, 'film poster removed on film DELETE');
  assert.equal(existsOnDisk(still2), false, 'cascaded film still removed on film DELETE');

  // 3. Project & About: replacing and deleting cleans up unreferenced files
  const projImg1 = await uploadImg('proj-1.png');
  const projImg2 = await uploadImg('proj-2.png');
  const createdProj = await api('POST', '/api/admin/projects', {
    body: { title: 'Cleanup Project', image_path: projImg1 }
  });
  assert.equal(createdProj.status, 201);

  assert.equal((await api('PUT', `/api/admin/projects/${createdProj.body.id}`, { body: { image_path: projImg2 } })).status, 200);
  assert.equal(existsOnDisk(projImg1), false, 'old project image removed on PUT');
  assert.equal(existsOnDisk(projImg2), true, 'new project image kept');

  assert.equal((await api('DELETE', `/api/admin/projects/${createdProj.body.id}`)).status, 200);
  assert.equal(existsOnDisk(projImg2), false, 'project image removed on DELETE');

  // About avatar replacement (Note: state.replacementPath was still shared by state.trackId and about;
  // delete state.trackId first, then replace about.avatar_path so state.replacementPath becomes unreferenced)
  const oldTrack = (await api('GET', '/api/tracks', { auth: false })).body.find(t => t.id === state.trackId);
  assert.ok(oldTrack);
  const oldTrackAudio = oldTrack.audio_path;
  assert.equal((await api('DELETE', `/api/admin/tracks/${state.trackId}`)).status, 200);
  assert.equal(existsOnDisk(oldTrackAudio), false, 'state.trackId audio deleted when track deleted');
  assert.equal(existsOnDisk(state.replacementPath), true, 'state.replacementPath still referenced by about.avatar_path');

  const aboutAvatar = await uploadImg('about-avatar.png');
  assert.equal((await api('PUT', '/api/admin/about', { body: { avatar_path: aboutAvatar } })).status, 200);
  assert.equal(existsOnDisk(state.replacementPath), false, 'old about avatar deleted once last reference in about is replaced');
  assert.equal(existsOnDisk(aboutAvatar), true, 'new about avatar kept on disk');

  // 4. Shared reference counting: if two records share the same /uploads/... path, deleting one does NOT delete the file until the last reference is removed
  const sharedImg = await uploadImg('shared.png');
  const sharedFilm = await api('POST', '/api/admin/films', { body: { title: 'Shared Ref Film', poster_path: sharedImg } });
  const sharedProj = await api('POST', '/api/admin/projects', { body: { title: 'Shared Ref Project', image_path: sharedImg } });
  assert.equal(sharedFilm.status, 201);
  assert.equal(sharedProj.status, 201);

  assert.equal((await api('DELETE', `/api/admin/films/${sharedFilm.body.id}`)).status, 200);
  assert.equal(existsOnDisk(sharedImg), true, 'shared file MUST remain when still referenced by another record');

  assert.equal((await api('DELETE', `/api/admin/projects/${sharedProj.body.id}`)).status, 200);
  assert.equal(existsOnDisk(sharedImg), false, 'shared file is deleted once the last reference is removed');

  // 5. Static /images/... and external https://... URLs are never touched
  const staticAssetOnDisk = path.join(__dirname, '..', 'public', 'images', 'iancu.jpeg');
  assert.equal(fs.existsSync(staticAssetOnDisk), true, 'static git-tracked image exists before test');

  const staticFilm = await api('POST', '/api/admin/films', {
    body: { title: 'Static & External Film', poster_path: '/images/iancu.jpeg' }
  });
  assert.equal(staticFilm.status, 201);
  assert.equal((await api('PUT', `/api/admin/films/${staticFilm.body.id}`, {
    body: { poster_path: 'https://images.unsplash.com/photo-1518709268805-4e9042af9f23' }
  })).status, 200);
  assert.equal(fs.existsSync(staticAssetOnDisk), true, 'static /images/iancu.jpeg is never touched on replacement');
  assert.equal((await api('DELETE', `/api/admin/films/${staticFilm.body.id}`)).status, 200);
  assert.equal(fs.existsSync(staticAssetOnDisk), true, 'static /images/iancu.jpeg is never touched on delete');

  // Reset about avatar back to static /images/iancu.jpeg and verify aboutAvatar upload is cleaned up
  assert.equal((await api('PUT', '/api/admin/about', { body: { avatar_path: '/images/iancu.jpeg' } })).status, 200);
  assert.equal(existsOnDisk(aboutAvatar), false, 'uploaded about avatar deleted when replaced by static /images/iancu.jpeg');
  assert.equal(fs.existsSync(staticAssetOnDisk), true, 'static /images/iancu.jpeg remains intact');

  // 6. pruneOrphanedUploads & cleanUploads CLI: deletes unreferenced files older than minAgeMs while preserving referenced & fresh in-flight files
  const refImg = await uploadImg('kept-referenced.png');
  const keepProj = await api('POST', '/api/admin/projects', { body: { title: 'Kept Referenced Project', image_path: refImg } });
  assert.equal(keepProj.status, 201);

  const freshOrphanImg = await uploadImg('fresh-orphan.png');
  const oldOrphanImg = await uploadImg('old-orphan.png');
  const oldOrphanAud = await uploadAud('old-orphan.mp3');

  // Backdate oldOrphanImg, oldOrphanAud, and refImg by 2 hours so refImg is also old (testing reference preservation vs age)
  const twoHoursAgo = new Date(Date.now() - 2 * 3600 * 1000);
  fs.utimesSync(diskPath(oldOrphanImg), twoHoursAgo, twoHoursAgo);
  fs.utimesSync(diskPath(oldOrphanAud), twoHoursAgo, twoHoursAgo);
  fs.utimesSync(diskPath(refImg), twoHoursAgo, twoHoursAgo);

  // Dry run via CLI (--dry-run) does not delete anything
  const dryCli = spawnSync(process.execPath, [path.join(__dirname, 'cleanUploads.js'), '--dry-run'], { env: ENV, encoding: 'utf8' });
  assert.equal(dryCli.status, 0, dryCli.stderr || dryCli.stdout);
  assert.match(dryCli.stdout, /\[WOULD DELETE\]/);
  assert.equal(existsOnDisk(oldOrphanImg), true, 'dry-run preserves old orphan image');
  assert.equal(existsOnDisk(oldOrphanAud), true, 'dry-run preserves old orphan audio');

  // Default run (minAgeMs = 1h) deletes aged orphans, preserves fresh in-flight orphan and aged referenced file
  const defaultCli = spawnSync(process.execPath, [path.join(__dirname, 'cleanUploads.js')], { env: ENV, encoding: 'utf8' });
  assert.equal(defaultCli.status, 0, defaultCli.stderr || defaultCli.stdout);
  assert.equal(existsOnDisk(oldOrphanImg), false, 'aged orphan image deleted by pruneOrphanedUploads');
  assert.equal(existsOnDisk(oldOrphanAud), false, 'aged orphan audio deleted by pruneOrphanedUploads');
  assert.equal(existsOnDisk(freshOrphanImg), true, 'fresh in-flight orphan (< minAgeMs) preserved');
  assert.equal(existsOnDisk(refImg), true, 'referenced upload preserved even when older than minAgeMs');

  // Run with --all (minAgeMs = 0) deletes the fresh orphan while still preserving the referenced upload
  const allCli = spawnSync(process.execPath, [path.join(__dirname, 'cleanUploads.js'), '--all'], { env: ENV, encoding: 'utf8' });
  assert.equal(allCli.status, 0, allCli.stderr || allCli.stdout);
  assert.equal(existsOnDisk(freshOrphanImg), false, '--all deletes fresh orphan immediately');
  assert.equal(existsOnDisk(refImg), true, '--all still preserves referenced upload');

  // Clean up test project
  assert.equal((await api('DELETE', `/api/admin/projects/${keepProj.body.id}`)).status, 200);
  assert.equal(existsOnDisk(refImg), false, 'refImg deleted when its project is deleted');
});

// ---------- Logout & brute-force protection ----------
test('logout invalidates the session', async () => {
  assert.equal((await api('POST', '/api/auth/logout')).status, 200);
  assert.equal((await api('GET', '/api/auth/check')).status, 401);
  assert.equal((await api('POST', '/api/admin/films', { body: { title: 'after logout' } })).status, 401);
});

test('repeated failed logins are throttled (429)', async () => {
  let last;
  for (let i = 0; i < 7; i++) {
    last = await api('POST', '/api/auth/login', { auth: false, body: { username: ADMIN.username, password: 'nope-nope-nope' } });
  }
  assert.equal(last.status, 429);
});


// ---------- Admin dashboard shell ----------
test('/admin serves the dashboard shell (no-store, noindex) and its assets', async () => {
  for (const p of ['/admin', '/admin/']) {
    const r = await api('GET', p, { auth: false });
    assert.equal(r.status, 200, p);
    assert.match(r.body, /Studio Login/);
    assert.equal(r.headers.get('cache-control'), 'no-store');
    assert.match(r.headers.get('x-robots-tag'), /noindex/);
  }
  for (const p of ['/admin.js', '/admin.css']) {
    assert.equal((await api('GET', p, { auth: false })).status, 200, p);
  }
  assert.equal((await api('GET', '/admin.html', { auth: false })).status, 404, 'raw file is only reachable via /admin');
});

test('dashboard files contain no secrets and the shell leaks no data', async () => {
  const files = ['admin.html', 'admin.js', 'admin.css'].map(f => fs.readFileSync(path.join(__dirname, '..', f), 'utf8')).join('\n');
  assert.ok(!files.includes(ENV.SESSION_SECRET));
  assert.ok(!/localStorage|sessionStorage|document\.cookie/.test(files), 'no client-side credential storage');
  const shell = (await api('GET', '/admin', { auth: false })).body;
  assert.ok(!/Blade Runner|Pulp Fiction/.test(shell), 'shell has no review data');
});

test('admin and auth API responses are not cacheable', async () => {
  for (const [m, u, b] of [['GET', '/api/admin/films'], ['POST', '/api/auth/login', { username: 'x', password: 'y' }], ['GET', '/api/auth/check']]) {
    const r = await api(m, u, { auth: false, body: b });
    assert.equal(r.headers.get('cache-control'), 'no-store', `${m} ${u}`);
  }
});

// ---------- Contact Form & Email Integration ----------
test('contact validation rejects missing fields, invalid emails, header injection, and oversized inputs', async () => {
  const invalidPayloads = [
    {},
    { name: '', email: 'jane@example.com', message: 'Hello' },
    { name: '   ', email: 'jane@example.com', message: 'Hello' },
    { name: 'Jane', email: '', message: 'Hello' },
    { name: 'Jane', email: 'not-an-email', message: 'Hello' },
    { name: 'Jane', email: 'jane@invalid', message: 'Hello' },
    { name: 'Jane', email: 'jane..doe@example.com', message: 'Hello' },
    { name: 'Jane', email: 'jane@example.com\r\nBcc: victim@example.com', message: 'Hello' },
    { name: 'Jane\r\nBcc: victim@example.com', email: 'jane@example.com', message: 'Hello' },
    { name: 'Jane', email: 'jane@example.com', message: '' },
    { name: 'Jane', email: 'jane@example.com', message: '    ' },
    { name: 'A'.repeat(101), email: 'jane@example.com', message: 'Hello' },
    { name: 'Jane', email: `${'a'.repeat(245)}@example.com`, message: 'Hello' },
    { name: 'Jane', email: 'jane@example.com', message: 'M'.repeat(5001) }
  ];

  for (const body of invalidPayloads) {
    const r = await api('POST', '/api/contact', { auth: false, body });
    assert.equal(r.status, 400, `should reject ${JSON.stringify(body).slice(0, 80)}`);
  }
  assert.equal(sentEmails.length, 0, 'no email should be sent for invalid submissions');
});

test('contact endpoint sends email via backend with fixed recipient, Reply-To, and escaped HTML', async () => {
  const r = await api('POST', '/api/contact', {
    auth: false,
    body: {
      name: 'Jane <script>alert(1)</script>',
      email: 'jane.visitor@example.com',
      message: 'Hey Ioesspie!\nLove your Blade Runner review & vinyl player.',
      turnstileToken: 'valid_test_token_123',
      // Attempted recipient/sender override must be ignored
      to: 'attacker@evil.com',
      from: 'spoof@evil.com'
    }
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.headers.get('cache-control'), 'no-store');
  assert.equal(sentEmails.length, 1);
  assert.equal(verifiedTurnstileTokens.length, 1);
  assert.equal(verifiedTurnstileTokens[0].body.response, 'valid_test_token_123');

  const sent = sentEmails[0];
  assert.equal(sent.headers.authorization, `Bearer ${TEST_RESEND_KEY}`);
  assert.deepEqual(sent.body.to, ['ianculjelea@gmail.com'], 'recipient is fixed to ianculjelea@gmail.com');
  assert.equal(sent.body.from, 'Portfolio Contact <onboarding@resend.dev>', 'sender uses authorized server address');
  assert.equal(sent.body.reply_to, 'jane.visitor@example.com', 'Reply-To is set to visitor email');
  assert.match(sent.body.subject, /^Portfolio Contact: Jane <script>alert\(1\)<\/script>$/);
  assert.match(sent.body.text, /jane\.visitor@example\.com/);
  assert.match(sent.body.text, /Submitted: \d{4}-\d{2}-\d{2}T/);
  assert.ok(!sent.body.html.includes('<script>alert(1)</script>'), 'raw script tag must be escaped in HTML email');
  assert.ok(sent.body.html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'), 'escaped script tag present in HTML');
  assert.ok(sent.body.html.includes('Blade Runner review &amp; vinyl player.'));
});

test('contact provider failures return 502 without falsely claiming success or leaking secrets', async () => {
  mockEmailFailNext = true;
  const r = await api('POST', '/api/contact', {
    auth: false,
    body: {
      name: 'Alex',
      email: 'alex@example.com',
      message: 'Testing provider failure handling.',
      turnstileToken: 'valid_test_token_123'
    }
  });
  assert.equal(r.status, 502);
  assert.ok(r.body.error, 'returns an error message');
  assert.ok(!JSON.stringify(r.body).includes(TEST_RESEND_KEY), 'never leaks RESEND_API_KEY in error response');
  assert.equal(sentEmails.length, 1, 'failed request was not recorded as delivered');
});

test('contact honeypot rejects bots and rate limiter blocks excessive submissions (429)', async () => {
  // Honeypot filled by bot -> rejected with 400 and does NOT call email provider
  const botRes = await api('POST', '/api/contact', {
    auth: false,
    body: {
      name: 'Spam Bot',
      email: 'bot@spam.example',
      message: 'Buy cheap watches!',
      website: 'https://spam.example'
    }
  });
  assert.equal(botRes.status, 400);
  assert.equal(sentEmails.length, 1, 'honeypot submission must not call email provider');

  // We have already used 3 rate-limit slots (1 success + 1 failed provider attempt + 1 honeypot).
  // Send 2 more valid messages to reach the limit of 5 per 15 minutes:
  for (let i = 0; i < 2; i++) {
    const ok = await api('POST', '/api/contact', {
      auth: false,
      body: { name: `Visitor ${i}`, email: `v${i}@example.com`, message: 'Hello there!', turnstileToken: 'valid_test_token_123' }
    });
    assert.equal(ok.status, 200);
  }
  assert.equal(sentEmails.length, 3);

  // 6th attempt within the window is rate-limited with 429 and does not call provider
  const throttled = await api('POST', '/api/contact', {
    auth: false,
    body: { name: 'Flood', email: 'flood@example.com', message: 'Another message', turnstileToken: 'valid_test_token_123' }
  });
  assert.equal(throttled.status, 429);
  assert.equal(sentEmails.length, 3, 'rate-limited request must not call email provider');
});

test('contact endpoint requires and verifies Cloudflare Turnstile token', async () => {
  // 1. Missing Turnstile token is rejected (400)
  const noToken = await api('POST', '/api/contact', {
    auth: false,
    headers: { 'x-test-reset-ratelimit': '1' },
    body: { name: 'No Token', email: 'notoken@example.com', message: 'Hello!' }
  });
  assert.equal(noToken.status, 400);
  assert.match(noToken.body.error, /CAPTCHA/i);

  // 2. Invalid Turnstile token rejected (400)
  const badToken = await api('POST', '/api/contact', {
    auth: false,
    body: { name: 'Bad Token', email: 'badtoken@example.com', message: 'Hello!', turnstileToken: 'bad_token' }
  });
  assert.equal(badToken.status, 400);
  assert.match(badToken.body.error, /failed or expired/i);

  // 3. Turnstile verification service outage returns 502
  mockTurnstileOutageNext = true;
  const outageRes = await api('POST', '/api/contact', {
    auth: false,
    body: { name: 'Outage User', email: 'outage@example.com', message: 'Hello!', turnstileToken: 'token_during_outage' }
  });
  assert.equal(outageRes.status, 502);
  assert.match(outageRes.body.error, /unavailable/i);

  // 4. GET /api/contact/config returns public site key and no-store
  const cfg = await api('GET', '/api/contact/config', { auth: false });
  assert.equal(cfg.status, 200);
  assert.equal(cfg.body.siteKey, TEST_TURNSTILE_SITE_KEY);
  assert.equal(cfg.headers.get('cache-control'), 'no-store');
  assert.ok(!JSON.stringify(cfg.body).includes(TEST_TURNSTILE_SECRET_KEY), 'secret key never exposed');
});

test('frontend contact form and CAPTCHA modal connect to backend and contain no secret keys', async () => {
  const publicFiles = ['iancu.html', 'iancu.js', 'mainStyle.css']
    .map(f => fs.readFileSync(path.join(__dirname, '..', f), 'utf8'))
    .join('\n');
  assert.ok(!publicFiles.includes(TEST_RESEND_KEY), 'no Resend API key in public files');
  assert.ok(!publicFiles.includes(TEST_TURNSTILE_SECRET_KEY), 'no Turnstile secret key in public files');
  assert.ok(!/api\.resend\.com/i.test(publicFiles), 'browser never calls Resend directly');
  assert.match(publicFiles, /fetch\(["']\/api\/contact["']/);
  assert.match(publicFiles, /id=["']contact-name["']/);
  assert.match(publicFiles, /id=["']contact-email["']/);
  assert.match(publicFiles, /id=["']contact-message["']/);
  assert.match(publicFiles, /id=["']contact-website["']/);
  assert.match(publicFiles, /id=["']captcha-modal["']/);
  assert.match(publicFiles, /id=["']turnstile-container["']/);
  assert.match(publicFiles, /challenges\.cloudflare\.com\/turnstile/);
});

test('frontend handleFormSubmit validates inputs, preserves drafts across modal open/close, and handles verification', async () => {
  const vm = require('node:vm');
  const jsCode = fs.readFileSync(path.join(__dirname, '..', 'iancu.js'), 'utf8');

  function makeClassList(initial = []) {
    const set = new Set(initial);
    return {
      add: (...cls) => cls.forEach(c => set.add(c)),
      remove: (...cls) => cls.forEach(c => set.delete(c)),
      contains: c => set.has(c),
      toggle: (c, force) => (force === undefined ? (set.has(c) ? set.delete(c) : set.add(c)) : (force ? set.add(c) : set.delete(c)))
    };
  }

  const elements = {
    'contact-name': { value: '', focus() {} },
    'contact-email': { value: '', focus() {} },
    'contact-message': { value: '', focus() {} },
    'contact-website': { value: '' },
    'contact-submit': { disabled: false, textContent: 'Send Transmission' },
    'form-feedback': { textContent: '', classList: makeClassList(['hidden']) },
    'captcha-modal': { classList: makeClassList(['hidden']) },
    'captcha-modal-status': { textContent: '' },
    'turnstile-container': { innerHTML: '' }
  };

  let fetchCalls = 0;
  let pendingResolve = null;
  const sessionStorageStore = new Map();

  const sandbox = {
    window: {
      matchMedia: () => ({ matches: false, addEventListener() {} }),
      addEventListener() {},
      turnstile: {
        render: (container, opts) => {
          sandbox.turnstileOpts = opts;
          return 'widget_test_1';
        },
        reset: () => {}
      }
    },
    sessionStorage: {
      getItem: k => sessionStorageStore.get(k) || null,
      setItem: (k, v) => sessionStorageStore.set(k, String(v)),
      removeItem: k => sessionStorageStore.delete(k)
    },
    location: { protocol: 'http:' },
    document: {
      getElementById: id => elements[id] || null,
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener() {},
      documentElement: { style: { setProperty() {}, removeProperty() {} } },
      body: { classList: makeClassList(), setAttribute() {}, removeAttribute() {} }
    },
    fetch: (url, opts) => {
      fetchCalls++;
      if (url === '/api/contact/config') {
        return Promise.resolve({
          ok: true,
          json: async () => ({ siteKey: '1x00000000000000000000AA' })
        });
      }
      return new Promise(resolve => {
        pendingResolve = { url, opts, resolve };
      });
    },
    setTimeout: (fn) => { if (typeof fn === 'function') fn(); return 1; },
    clearTimeout: () => {},
    setInterval: () => 1,
    clearInterval: () => {},
    console
  };
  vm.createContext(sandbox);
  vm.runInContext(jsCode, sandbox);

  let resetCalled = 0;
  const fakeEvent = {
    preventDefault() {},
    target: {
      reset() {
        resetCalled++;
        elements['contact-name'].value = '';
        elements['contact-email'].value = '';
        elements['contact-message'].value = '';
      },
      querySelector: () => null
    }
  };

  elements['contact-form'] = fakeEvent.target;

  // 1. Missing name rejected client-side without opening CAPTCHA modal or calling fetch
  sandbox.handleFormSubmit(fakeEvent);
  assert.equal(elements['captcha-modal'].classList.contains('hidden'), true);
  assert.ok(elements['form-feedback'].classList.contains('text-red-400'));
  assert.match(elements['form-feedback'].textContent, /enter your name/i);

  // 2. Invalid email rejected client-side without opening CAPTCHA modal
  elements['contact-name'].value = 'Jane Doe';
  elements['contact-email'].value = 'invalid-email';
  elements['contact-message'].value = 'Hello!';
  sandbox.handleFormSubmit(fakeEvent);
  assert.equal(elements['captcha-modal'].classList.contains('hidden'), true);
  assert.match(elements['form-feedback'].textContent, /valid email/i);

  // 3. Valid form inputs -> opens CAPTCHA modal and saves draft
  elements['contact-email'].value = 'jane@example.com';
  sandbox.handleFormSubmit(fakeEvent);
  await new Promise(r => setTimeout(r, 10));
  assert.equal(elements['captcha-modal'].classList.contains('hidden'), false, 'captcha modal should open');
  assert.ok(sessionStorageStore.has('hifi_contact_draft'), 'draft saved to sessionStorage');

  // 4. Closing the CAPTCHA modal preserves draft and hides modal
  sandbox.closeCaptchaModal();
  assert.equal(elements['captcha-modal'].classList.contains('hidden'), true, 'captcha modal hidden');
  assert.equal(elements['contact-name'].value, 'Jane Doe', 'name preserved');
  assert.equal(elements['contact-email'].value, 'jane@example.com', 'email preserved');
  assert.equal(elements['contact-message'].value, 'Hello!', 'message preserved');

  // 5. Reopening the CAPTCHA modal by pressing submit again works
  sandbox.handleFormSubmit(fakeEvent);
  await new Promise(r => setTimeout(r, 10));
  assert.equal(elements['captcha-modal'].classList.contains('hidden'), false);

  // 6. Turnstile verification callback succeeds -> submits form with token
  assert.ok(sandbox.turnstileOpts && typeof sandbox.turnstileOpts.callback === 'function');
  sandbox.turnstileOpts.callback('turnstile_verified_token_abc');
  await new Promise(r => setTimeout(r, 10));

  assert.equal(elements['contact-submit'].disabled, true);
  assert.equal(elements['contact-submit'].textContent, 'Sending...');

  // 7. Resolve with error -> closes modal, preserves draft, shows error feedback, does not reset form
  pendingResolve.resolve({
    ok: false,
    json: async () => ({ error: 'Unable to send message right now.' })
  });
  await new Promise(r => setTimeout(r, 10));

  assert.equal(elements['captcha-modal'].classList.contains('hidden'), true);
  assert.equal(elements['contact-submit'].disabled, false);
  assert.equal(elements['contact-submit'].textContent, 'Send Transmission');
  assert.equal(resetCalled, 0, 'form not reset on failure');
  assert.equal(elements['contact-name'].value, 'Jane Doe', 'draft preserved on failure');
  assert.ok(elements['form-feedback'].classList.contains('text-red-400'));
  assert.match(elements['form-feedback'].textContent, /Unable to send/);

  // 8. Subsequent successful submission -> resets form, clears draft, shows success feedback
  sandbox.handleFormSubmit(fakeEvent);
  await new Promise(r => setTimeout(r, 10));
  sandbox.turnstileOpts.callback('turnstile_verified_token_abc2');
  await new Promise(r => setTimeout(r, 10));
  pendingResolve.resolve({
    ok: true,
    json: async () => ({ message: 'Message sent successfully!' })
  });
  await new Promise(r => setTimeout(r, 10));

  assert.equal(resetCalled, 1, 'form is reset on success');
  assert.ok(!sessionStorageStore.has('hifi_contact_draft'), 'draft cleared on success');
  assert.ok(elements['form-feedback'].classList.contains('text-emerald-400'));
  assert.match(elements['form-feedback'].textContent, /Message sent successfully/i);
});

test('frontend and admin image positioning helpers render accurate styles and wire all 5 upload locations', () => {
  const vm = require('node:vm');
  const jsCode = fs.readFileSync(path.join(__dirname, '..', 'iancu.js'), 'utf8');
  const sandbox = {
    window: { matchMedia: () => ({ matches: false, addEventListener() {} }), addEventListener() {} },
    location: { protocol: 'http:' },
    document: {
      getElementById: () => null,
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener() {},
      documentElement: { style: { setProperty() {}, removeProperty() {} } },
      body: { classList: { add() {}, remove() {}, contains: () => false }, setAttribute() {}, removeAttribute() {} }
    },
    fetch: () => Promise.resolve({ ok: false }),
    setTimeout: () => 1,
    clearTimeout: () => {},
    console
  };
  vm.createContext(sandbox);
  vm.runInContext(jsCode, sandbox);

  // 1. Default fallback for records without positioning data
  assert.deepEqual({ ...sandbox.resolveImagePosition(null, 'card') }, { x: 50, y: 50, zoom: 1 });
  assert.equal(
    sandbox.getImagePositionStyle(null, 'card'),
    'object-fit: cover; object-position: 50% 50%; transform-origin: 50% 50%;'
  );

  // 2. Multi-context resolution (e.g. film poster in card vs modal)
  const multiPos = {
    card: { x: 20, y: 80, zoom: 1.5 },
    modal: { x: 65, y: 35, zoom: 1.2 }
  };
  assert.deepEqual({ ...sandbox.resolveImagePosition(multiPos, 'card') }, { x: 20, y: 80, zoom: 1.5 });
  assert.deepEqual({ ...sandbox.resolveImagePosition(multiPos, 'modal') }, { x: 65, y: 35, zoom: 1.2 });
  assert.equal(
    sandbox.getImagePositionStyle(multiPos, 'card'),
    'object-fit: cover; object-position: 20% 80%; transform-origin: 20% 80%; transform: scale(1.5);'
  );
  assert.equal(
    sandbox.getImagePositionStyle(multiPos, 'modal'),
    'object-fit: cover; object-position: 65% 35%; transform-origin: 65% 35%; transform: scale(1.2);'
  );

  // 3. applyImagePosition and resetImagePosition on DOM elements
  const imgEl = { style: {} };
  sandbox.applyImagePosition(imgEl, multiPos, 'card');
  assert.equal(imgEl.style.objectFit, 'cover');
  assert.equal(imgEl.style.objectPosition, '20% 80%');
  assert.equal(imgEl.style.transformOrigin, '20% 80%');
  assert.equal(imgEl.style.transform, 'scale(1.5)');

  sandbox.resetImagePosition(imgEl);
  assert.equal(imgEl.style.objectPosition, '50% 50%');
  assert.equal(imgEl.style.transformOrigin, '50% 50%');
  assert.equal(imgEl.style.transform, '');

  // 4. Verify admin crop dialog and all 5 upload locations are wired in admin.html / admin.js
  const adminHtml = fs.readFileSync(path.join(__dirname, '..', 'admin.html'), 'utf8');
  const adminJs = fs.readFileSync(path.join(__dirname, '..', 'admin.js'), 'utf8');
  assert.match(adminHtml, /id="crop-dialog"/);
  assert.match(adminHtml, /id="crop-stage"/);
  assert.match(adminHtml, /id="crop-zoom"/);
  assert.match(adminHtml, /id="crop-reset"/);
  assert.match(adminJs, /openPositionEditor/);
  for (const cfgKey of ['film_poster', 'film_still', 'track_art', 'project_image', 'about_avatar']) {
    assert.ok(adminJs.includes(cfgKey), `admin.js configures ${cfgKey}`);
  }
});

// ---------- Chrome Performance, Layer Compositing & Animation Keyframes ----------
test('performance optimizations: compositor isolation, no animated backdropFilter, clean will-change, and no nested card blur', () => {
  const css = fs.readFileSync(path.join(__dirname, '..', 'mainStyle.css'), 'utf8');
  const js = fs.readFileSync(path.join(__dirname, '..', 'iancu.js'), 'utf8');
  const html = fs.readFileSync(path.join(__dirname, '..', 'iancu.html'), 'utf8');

  // 1. Invalid 'will-change: opacity, backdrop-filter;' must be eliminated
  assert.equal(css.includes('will-change: opacity, backdrop-filter'), false, 'invalid backdrop-filter in will-change must be removed');
  assert.ok(css.includes('will-change: opacity;'), 'backdrops should promote opacity layer');

  // 2. Spinning vinyl should have hardware layer promotion
  assert.match(css, /\.spinning\s*\{[^}]*transform:\s*translateZ\(0\)/, '.spinning has translateZ(0) for compositor isolation');
  assert.match(css, /\.spinning\s*\{[^}]*will-change:\s*transform/, '.spinning has will-change: transform');

  // 3. Web Animations API keyframes in animateBackdrop must NOT animate backdropFilter
  // (Chromium drops or stalls on animated backdropFilter keyframes; opacity fade is GPU accelerated)
  const animateBackdropMatch = js.match(/function animateBackdrop\([\s\S]*?\n    \}/);
  assert.ok(animateBackdropMatch, 'animateBackdrop function exists');
  assert.equal(animateBackdropMatch[0].includes('backdropFilter: "blur('), false, 'animateBackdrop keyframes must not animate backdropFilter');

  // 4. Modal cards must not have redundant 24px blur underneath opaque background during scaling FLIP
  assert.match(css, /\.film-modal-card,\s*\.project-modal-card[\s\S]*?backdrop-filter:\s*none/, 'modal cards must disable redundant backdrop blur');
  assert.equal(html.includes('id="film-modal-card" class="film-modal-card bg-zinc-950/95 border border-amber-900/60 rounded-2xl md:rounded-3xl max-w-lg md:max-w-4xl lg:max-w-5xl w-full p-4 sm:p-6 md:p-8 relative shadow-2xl backdrop-blur-xl'), false, 'film-modal-card should not have backdrop-blur-xl class');
  assert.equal(html.includes('id="project-modal-card" class="project-modal-card bg-zinc-950/95 border border-amber-900/60 rounded-2xl md:rounded-3xl max-w-lg md:max-w-4xl lg:max-w-5xl w-full p-4 sm:p-6 md:p-8 relative shadow-2xl backdrop-blur-xl'), false, 'project-modal-card should not have backdrop-blur-xl class');

  // 5. Modal open animations must have onfinish / oncancel to release fill: "forwards" compositor lock
  assert.match(js, /modalCard\._flipAnim = openAnim;\s*openAnim\.onfinish\s*=/, 'modalCard openAnim releases compositor lock');
  assert.match(js, /modalEl\._backdropAnim = backdropAnim;\s*backdropAnim\.onfinish\s*=/, 'modalEl backdropAnim releases compositor lock');
});

// ---------- Mobile Volume Slider Interaction & Audio Synchronization ----------
test('mobile volume slider: touch drag, scroll prevention, sync, and mute/unmute', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'iancu.html'), 'utf8');
  const css = fs.readFileSync(path.join(__dirname, '..', 'mainStyle.css'), 'utf8');

  // 1. HTML markup has dedicated touch container and touch-none
  assert.match(html, /id="volume-fader-container"[^>]*touch-none/, 'volume fader container has touch-none');
  assert.match(css, /#volume-fader-container\s*\{[^}]*touch-action:\s*none/, 'CSS defines touch-action: none on container');
  assert.match(css, /\.mixer-fader\s*\{[^}]*touch-action:\s*none/, 'CSS defines touch-action: none on fader');

  // 2. DOM simulation for touch tracking
  const jsCode = fs.readFileSync(path.join(__dirname, '..', 'iancu.js'), 'utf8');

  const listeners = {};
  function makeEl(id, extra = {}) {
    return {
      id,
      className: '',
      style: {},
      attributes: {},
      setAttribute(k, v) { this.attributes[k] = String(v); },
      getAttribute(k) { return this.attributes[k]; },
      classList: {
        _set: new Set(),
        add(c) { this._set.add(c); },
        remove(c) { this._set.delete(c); },
        contains(c) { return this._set.has(c); }
      },
      addEventListener(evt, fn) {
        listeners[id] = listeners[id] || {};
        listeners[id][evt] = listeners[id][evt] || [];
        listeners[id][evt].push(fn);
      },
      getBoundingClientRect() {
        return { top: 100, left: 50, width: 32, height: 180, bottom: 280, right: 82 };
      },
      ...extra
    };
  }

  const containerEl = makeEl('volume-fader-container');
  const sliderEl = makeEl('volume-slider', { value: '0.8' });
  const muteBtn = makeEl('mute-btn');
  const muteIcon = makeEl('mute-icon');
  const muteLabel = makeEl('mute-label');
  const volumeDisplay = makeEl('volume-display');
  const audioEl = makeEl('music-player', { volume: 0.8 });

  const windowListeners = {};
  const mockWindow = {
    addEventListener(evt, fn) {
      windowListeners[evt] = windowListeners[evt] || [];
      windowListeners[evt].push(fn);
    },
    removeEventListener() {},
    matchMedia() { return { matches: false, addEventListener() {}, addListener() {} }; },
    innerWidth: 375,
    innerHeight: 667,
    location: { protocol: 'http:' }
  };

  const elements = {
    'volume-fader-container': containerEl,
    'volume-slider': sliderEl,
    'mute-btn': muteBtn,
    'mute-icon': muteIcon,
    'mute-label': muteLabel,
    'volume-display': volumeDisplay,
    'music-player': audioEl
  };

  const sandbox = {
    window: mockWindow,
    document: {
      getElementById(id) { return elements[id] || null; },
      querySelector() { return null; },
      querySelectorAll() { return []; },
      addEventListener() {},
      documentElement: { style: {} }
    },
    console
  };
  sandbox.window.document = sandbox.document;

  vm.createContext(sandbox);
  vm.runInContext(jsCode, sandbox);

  // Initialize audio and slider
  sandbox.initAudio();
  sandbox.setupVolumeSliderTouch();

  // Test 2a: touchstart at top of track (offset Y = 5 within rect top:100 => clientY: 105)
  // Height is 180, paddingTop 5, paddingBottom 5 -> trackHeight 170.
  // clientY 105 -> relativeY = 0 -> ratio = 1.0 (100% volume)
  let touchStartPrevented = false;
  const touchStartEvent = {
    touches: [{ clientY: 105 }],
    preventDefault() { touchStartPrevented = true; }
  };
  assert.ok(listeners['volume-fader-container']['touchstart'], 'touchstart listener attached');
  listeners['volume-fader-container']['touchstart'][0](touchStartEvent);

  assert.equal(touchStartPrevented, true, 'touchstart must call preventDefault to prevent mobile scrolling');
  assert.equal(sliderEl.value, 1, 'slider value updated to 1');
  assert.equal(volumeDisplay.textContent, '100%', 'volume display shows 100%');
  assert.equal(audioEl.volume, 1, 'audio volume set to 1.0');
  assert.equal(muteBtn.classList.contains('is-muted'), false, 'not muted');

  // Test 2b: touchmove to midpoint (clientY: 100 + 5 + 85 = 190) -> ratio = 0.5 (50% volume)
  let touchMovePrevented = false;
  const touchMoveEvent = {
    touches: [{ clientY: 190 }],
    preventDefault() { touchMovePrevented = true; }
  };
  assert.ok(windowListeners['touchmove'], 'window touchmove listener attached');
  windowListeners['touchmove'][0](touchMoveEvent);

  assert.equal(touchMovePrevented, true, 'touchmove must call preventDefault while dragging');
  assert.equal(sliderEl.value, 0.5, 'slider value updated to 0.5');
  assert.equal(volumeDisplay.textContent, '50%', 'volume display shows 50%');
  assert.equal(audioEl.volume, 0.5, 'audio volume set to 0.5');

  // Test 2c: Mute audio then drag slider -> auto un-mutes
  sandbox.toggleMute();
  assert.equal(muteBtn.classList.contains('is-muted'), true, 'muted via toggleMute');
  assert.equal(audioEl.volume, 0, 'audio muted to 0');

  // Drag slider upwards to 75%
  // 170 * (1 - 0.75) + 5 = 47.5 -> clientY = 147.5
  windowListeners['touchmove'][0]({
    touches: [{ clientY: 147.5 }],
    preventDefault() {}
  });
  assert.equal(muteBtn.classList.contains('is-muted'), false, 'dragging volume un-mutes automatically');
  assert.ok(audioEl.volume > 0.7, 'audio volume restored when dragging');

  // Test 2d: touchend stops dragging
  windowListeners['touchend'][0]();
});

// ---------- Project Links, Icons & Admin Mappings Verification ----------
test('project links and icons appear on public website cards, modal, and match admin', () => {
  const jsCode = fs.readFileSync(path.join(__dirname, '..', 'iancu.js'), 'utf8');
  const adminJs = fs.readFileSync(path.join(__dirname, '..', 'admin.js'), 'utf8');

  // 1. Verify getProjectLinkIcon handles all key platforms and explicit icons
  const sandbox = { window: {}, document: { addEventListener() {} }, console };
  sandbox.window.document = sandbox.document;
  vm.createContext(sandbox);
  vm.runInContext(jsCode, sandbox);

  assert.equal(sandbox.getProjectLinkIcon('GitHub Repo', 'https://github.com/abc'), 'fa-brands fa-github');
  assert.equal(sandbox.getProjectLinkIcon('GitLab Repo', 'https://gitlab.com/abc'), 'fa-brands fa-gitlab');
  assert.equal(sandbox.getProjectLinkIcon('Bitbucket Repo', 'https://bitbucket.org/abc'), 'fa-brands fa-bitbucket');
  assert.equal(sandbox.getProjectLinkIcon('itch.io Page', 'https://abc.itch.io'), 'fa-brands fa-itch-io');
  assert.equal(sandbox.getProjectLinkIcon('YouTube Demo', 'https://youtu.be/123'), 'fa-brands fa-youtube');
  assert.equal(sandbox.getProjectLinkIcon('Instagram Page', 'https://instagram.com/abc'), 'fa-brands fa-instagram');
  assert.equal(sandbox.getProjectLinkIcon('Steam Game', 'https://store.steampowered.com/app/123'), 'fa-brands fa-steam');
  assert.equal(sandbox.getProjectLinkIcon('Twitter Profile', 'https://x.com/abc'), 'fa-brands fa-x-twitter');
  assert.equal(sandbox.getProjectLinkIcon('LinkedIn', 'https://linkedin.com/in/abc'), 'fa-brands fa-linkedin');
  assert.equal(sandbox.getProjectLinkIcon('Project Documentation', 'https://docs.google.com/abc'), 'fa-solid fa-file-lines');
  assert.equal(sandbox.getProjectLinkIcon('Source Code', 'https://example.com/src'), 'fa-solid fa-code');
  assert.equal(sandbox.getProjectLinkIcon('Live Demo', 'https://example.com/demo'), 'fa-solid fa-play');
  assert.equal(sandbox.getProjectLinkIcon('Download Release', 'https://example.com/download'), 'fa-solid fa-download');
  assert.equal(sandbox.getProjectLinkIcon('Online Store', 'https://example.com/shop'), 'fa-solid fa-bag-shopping');
  assert.equal(sandbox.getProjectLinkIcon('Soundtrack', 'https://soundcloud.com/abc'), 'fa-solid fa-music');
  // Explicit icon takes precedence
  assert.equal(sandbox.getProjectLinkIcon('Custom Link', 'https://example.com', 'fa-solid fa-star'), 'fa-solid fa-star');
  // Fallback
  assert.equal(sandbox.getProjectLinkIcon('Generic Link', 'https://example.com'), 'fa-solid fa-arrow-up-right-from-square');

  // 2. Verify admin.js getLinkIconClass mirrors mappings
  assert.ok(adminJs.includes('getLinkIconClass'), 'admin.js has getLinkIconClass');
  assert.ok(adminJs.includes('fa-brands fa-github'), 'admin supports github');
  assert.ok(adminJs.includes('fa-brands fa-itch-io'), 'admin supports itch-io');
  assert.ok(adminJs.includes('fa-brands fa-youtube'), 'admin supports youtube');
  assert.ok(adminJs.includes('fa-brands fa-instagram'), 'admin supports instagram');
  assert.ok(adminJs.includes('fa-brands fa-steam'), 'admin supports steam');
  assert.ok(adminJs.includes('fa-brands fa-x-twitter'), 'admin supports x-twitter');

  // 3. Verify public website renderProjects includes link badges with icons and thumbnail fallback
  assert.ok(jsCode.includes('project-card-links'), 'iancu.js renders project-card-links on card');
  assert.ok(jsCode.includes('fa-solid fa-diagram-project'), 'iancu.js renders diagram-project icon fallback');
});

// ---------- About Me Overflow & Scrollbar Verification ----------
test('about me section is scrollable only when necessary without expanding container bubble', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'iancu.html'), 'utf8');
  const css = fs.readFileSync(path.join(__dirname, '..', 'mainStyle.css'), 'utf8');

  // 1. In HTML, #page-about has overflow-y-auto pr-1
  assert.match(html, /id="page-about"[^>]*overflow-y-auto/, '#page-about has overflow-y-auto in HTML');

  // 2. In CSS, #page-about is configured in desktop flex rules alongside films and projects
  assert.match(
    css,
    /#panel-info:not\(\.is-panel-zoomed\)\s*#page-about:not\(\.hidden\)/,
    '#page-about participates in symmetrical height flex rules'
  );
  assert.match(
    css,
    /#panel-info:not\(\.is-panel-zoomed\)\s*#page-about\s*\{[^}]*flex:\s*1 1 0%[^}]*overflow-y:\s*auto/,
    '#page-about has flex 1 1 0% and overflow-y: auto'
  );

  // 3. Zoomed panel also constrains #page-about
  assert.match(
    css,
    /#zoom-frame-info\.is-zoomed\s*#page-about/,
    'zoomed info panel constrains #page-about height'
  );

  // 4. Custom retro scrollbar styling exists
  assert.match(css, /scrollbar-width:\s*thin/, 'CSS supports thin scrollbars');
  assert.match(css, /scrollbar-color:\s*#4a2e2b/, 'CSS scrollbar-color matches retro aesthetic');
  assert.match(css, /::-webkit-scrollbar/, 'CSS defines webkit-scrollbar');
});

