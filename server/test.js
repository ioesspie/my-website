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
const os = require('node:os');
const path = require('node:path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'hifi-test-'));
const PORT = 3900 + Math.floor(Math.random() * 90);
const BASE = `http://127.0.0.1:${PORT}`;
const ADMIN = { username: 'testadmin', password: 'correct-horse-battery' };
const ENV = {
  ...process.env,
  NODE_ENV: 'test',
  PORT: String(PORT),
  DB_PATH: path.join(TMP, 'test.db'),
  UPLOADS_DIR: path.join(TMP, 'uploads'),
  SESSION_SECRET: 'test-secret-0123456789abcdef',
  ADMIN_USERNAME: ADMIN.username,
  ADMIN_PASSWORD: ADMIN.password
};

let server;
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

async function api(method, url, { body, auth = true, form } = {}) {
  const headers = {};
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
  const seed = spawnSync(process.execPath, [path.join(__dirname, 'seed.js')], { env: ENV, encoding: 'utf8' });
  assert.equal(seed.status, 0, seed.stderr || seed.stdout);
  await startServer();
});

after(async () => {
  if (server && server.exitCode === null) await stopServer();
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
    ['GET', '/api/auth/check']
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

// ---------- Persistence across restart ----------
test('data AND admin session persist across a server restart', async () => {
  await stopServer();
  await startServer();

  const film = await api('GET', `/api/films/${state.filmId}`, { auth: false });
  assert.equal(film.status, 200);
  assert.equal(film.body.teaser, 'Edited teaser');
  assert.equal(film.body.images.length, 1);

  const proj = await api('GET', `/api/projects/${state.projectId}`, { auth: false });
  assert.equal(proj.status, 200);
  assert.equal(proj.body.description, 'Updated oscilloscope description.');

  const about = await api('GET', '/api/about', { auth: false });
  assert.equal(about.status, 200);
  assert.equal(about.body.headline, 'Systems & Backend Developer');
  assert.equal(about.body.bio, 'Updated bio text for persistence verification.');

  assert.equal((await api('GET', '/api/tracks/current', { auth: false })).body.id, state.trackId);
  assert.equal((await api('GET', '/api/settings', { auth: false })).body.crackle_enabled, true);
  assert.equal((await fetch(BASE + state.posterPath)).status, 200, 'uploaded file persists');
  assert.equal((await api('GET', '/api/auth/check')).status, 200, 'session persists (SQLite store)');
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
