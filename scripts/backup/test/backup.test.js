'use strict';

// Tests for the backup foundation. Everything runs in throw-away temp directories;
// no production (or development) data is ever read or written.
//   Run: npm run test:backup

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const Database = require('better-sqlite3');

const { loadConfig, loadEnvFiles, parseEnvFile, REPO_ROOT } = require('../lib/config');
const { createBackup } = require('../lib/create');
const { validateSet } = require('../lib/validate');
const { pruneStaging } = require('../lib/prune');
const { acquireLock } = require('../lib/lock');
const { extractSet, planRestore } = require('../lib/restore');
const store = require('../lib/store');
const fmt = require('../lib/format');
const { sha256File } = require('../lib/fsutil');

const REPO = path.resolve(__dirname, '..', '..', '..');
const CLI = path.join(__dirname, '..', 'backup.js');
const RESTORE_CLI = path.join(__dirname, '..', 'restore.js');
const log = require('../lib/log');
log.info = () => {}; log.warn = () => {}; // keep test output readable

function sha(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }

/** Build a realistic fixture: real schema from migrations/, WAL mode, nested uploads. */
function makeFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-test-'));
  const dbPath = path.join(root, 'var-lib', 'portfolio.db');
  const uploadsDir = path.join(root, 'var-lib', 'uploads');
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  fs.mkdirSync(path.join(uploadsDir, 'images', 'nested'), { recursive: true });
  fs.mkdirSync(path.join(uploadsDir, 'audio'), { recursive: true });
  fs.mkdirSync(path.join(uploadsDir, 'empty-dir'), { recursive: true });

  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  for (const f of fs.readdirSync(path.join(REPO, 'migrations')).filter((x) => x.endsWith('.sql')).sort()) {
    db.exec(fs.readFileSync(path.join(REPO, 'migrations', f), 'utf8'));
  }
  db.exec('CREATE TABLE IF NOT EXISTS _migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, filename TEXT UNIQUE NOT NULL, applied_at TEXT)');
  db.prepare("INSERT INTO _migrations(filename) VALUES ('001_initial.sql')").run();
  db.prepare("INSERT INTO admins(username,password_hash) VALUES ('admin','hash')").run();
  const files = {
    'images/a.jpg': crypto.randomBytes(5000),
    'images/nested/-weird name (1).png': crypto.randomBytes(777),
    'audio/t.mp3': crypto.randomBytes(20000)
  };
  for (const [rel, buf] of Object.entries(files)) {
    fs.writeFileSync(path.join(uploadsDir, rel), buf);
    fs.utimesSync(path.join(uploadsDir, rel), new Date('2026-01-01T00:00:00Z'), new Date('2026-01-01T00:00:00Z'));
  }
  fs.chmodSync(path.join(uploadsDir, 'audio/t.mp3'), 0o640);
  for (let i = 1; i <= 5; i++) {
    db.prepare('INSERT INTO films(title,review,poster_path,status) VALUES (?,?,?,?)')
      .run(`Film ${i}`, `Review ünïcode ${i}`, i === 1 ? '/uploads/images/a.jpg' : null, 'published');
  }
  db.prepare("INSERT INTO tracks(title,audio_path) VALUES ('Song','/uploads/audio/t.mp3')").run();
  // Hold the data in the WAL only: no automatic checkpoint, connection stays open like the real app.
  db.pragma('wal_autocheckpoint = 0');
  db.prepare("INSERT INTO films(title,status) VALUES ('Only in WAL','draft')").run();

  const env = (extra = {}) => ({ DB_PATH: dbPath, UPLOADS_DIR: uploadsDir, BACKUP_DIR: path.join(root, 'backups'), BACKUP_MIN_FREE_MB: '1', ...extra });
  return { root, dbPath, uploadsDir, db, files, env, cfg: (extra) => loadConfig(env(extra)), cleanup() { try { db.close(); } catch (e) { /* */ } fs.rmSync(root, { recursive: true, force: true }); } };
}

function treeHash(dir) {
  const parts = [];
  (function walk(d, rel) {
    for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const r = path.join(rel, e.name);
      if (e.isDirectory()) { parts.push(`D ${r}`); walk(path.join(d, e.name), r); }
      else parts.push(`F ${r} ${sha(fs.readFileSync(path.join(d, e.name)))}`);
    }
  })(dir, '');
  return sha(parts.join('\n'));
}

test('creates a consistent, valid set that includes WAL-only data and never alters the source', async () => {
  const fx = makeFixture();
  try {
    // prove the premise: a naive copy of the main file would miss the WAL-only row
    const naive = path.join(fx.root, 'naive.db');
    fs.copyFileSync(fx.dbPath, naive);
    let naiveRows = 0; // a naive copy may even lack the schema (it can still be sitting in the WAL)
    try { naiveRows = new Database(naive, { readonly: true }).prepare('select count(*) c from films').get().c; } catch (e) { /* no table at all */ }
    assert.ok(fs.existsSync(fx.dbPath + '-wal') && fs.statSync(fx.dbPath + '-wal').size > 0, 'fixture has a non-empty WAL');
    assert.ok(naiveRows < 6, `naive copy misses WAL data (saw ${naiveRows} rows)`);

    const before = { wal: await sha256File(fx.dbPath + '-wal'), main: await sha256File(fx.dbPath), up: treeHash(fx.uploadsDir) };
    const cfg = fx.cfg();
    const { id, dir, manifest } = await createBackup(cfg);

    assert.match(id, fmt.ID_RE);
    assert.deepEqual(fs.readdirSync(dir).sort(), ['SHA256SUMS', 'manifest.json', 'portfolio.db', 'uploads.tar.gz']);
    for (const f of fs.readdirSync(dir)) assert.equal(fs.statSync(path.join(dir, f)).mode & 0o777, 0o600, `${f} is 0600`);
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
    assert.equal(manifest.database.tables.films, 6, 'snapshot contains the WAL-only film');
    assert.equal(manifest.source.journal_mode, 'wal');
    assert.equal(manifest.uploads.file_count, 3);
    assert.equal(fs.readdirSync(cfg.paths.tmp).length, 0, 'no temp leftovers');
    assert.equal(fs.existsSync(path.join(dir, 'portfolio.db-wal')), false);

    const res = await validateSet(dir, { deep: true });
    assert.deepEqual(res.errors, []);
    assert.equal(res.valid, true);

    // `sha256sum -c` compatibility of SHA256SUMS
    if (spawnSync('sha256sum', ['--version']).status === 0) {
      assert.equal(spawnSync('sha256sum', ['-c', 'SHA256SUMS'], { cwd: dir }).status, 0);
    } else {
      assert.equal(spawnSync('shasum', ['-a', '256', '-c', 'SHA256SUMS'], { cwd: dir }).status, 0);
    }

    // source untouched
    assert.equal(await sha256File(fx.dbPath + '-wal'), before.wal, 'live WAL unchanged');
    assert.equal(await sha256File(fx.dbPath), before.main, 'live db file unchanged');
    assert.equal(treeHash(fx.uploadsDir), before.up, 'live uploads unchanged');
  } finally { fx.cleanup(); }
});

test('restore into an isolated directory reproduces database and uploads exactly', async () => {
  const fx = makeFixture();
  try {
    const cfg = fx.cfg();
    const { dir } = await createBackup(cfg);
    const dest = path.join(fx.root, 'restore-test');
    const r = await extractSet(cfg, dir, dest);
    assert.deepEqual(r.problems, []);
    assert.equal(r.ok, true);

    const restored = new Database(path.join(dest, 'portfolio.db'), { readonly: true });
    assert.equal(restored.pragma('integrity_check', { simple: true }), 'ok');
    const titles = restored.prepare('select title from films order by id').all().map((x) => x.title);
    assert.deepEqual(titles, ['Film 1', 'Film 2', 'Film 3', 'Film 4', 'Film 5', 'Only in WAL']);
    assert.equal(restored.prepare("select review from films where id=1").get().review, 'Review ünïcode 1');
    restored.close();

    for (const [rel, buf] of Object.entries(fx.files)) {
      assert.deepEqual(fs.readFileSync(path.join(dest, 'uploads', rel)), buf, rel);
    }
    assert.ok(fs.statSync(path.join(dest, 'uploads', 'empty-dir')).isDirectory(), 'empty directory preserved');
    assert.equal(fs.statSync(path.join(dest, 'uploads/audio/t.mp3')).mode & 0o777, 0o640, 'permissions preserved');
    assert.equal(Math.floor(fs.statSync(path.join(dest, 'uploads/images/a.jpg')).mtimeMs / 1000), Date.parse('2026-01-01T00:00:00Z') / 1000, 'mtime preserved');

    // refuses unsafe destinations
    await assert.rejects(() => extractSet(cfg, dir, dest), /not empty/);
    await assert.rejects(() => extractSet(cfg, dir, path.join(fx.uploadsDir, 'x')), /overlaps/);
    await assert.rejects(() => extractSet(cfg, dir, path.join(path.dirname(fx.dbPath), 'restore')), /overlaps/);
  } finally { fx.cleanup(); }
});

test('backup works while another process keeps writing to the live database', async () => {
  const fx = makeFixture();
  try {
    fx.db.close();
    const writer = spawn(process.execPath, ['-e', `
      const D=require(${JSON.stringify(require.resolve('better-sqlite3'))});
      const db=new D(${JSON.stringify(fx.dbPath)}); db.pragma('busy_timeout=5000');
      let n=0,errs=0;
      const t=setInterval(()=>{try{db.prepare("insert into films(title,status) values (?,?)").run('w'+(n++),'draft');}catch(e){errs++;}},2);
      process.on('SIGTERM',()=>{clearInterval(t);console.log(JSON.stringify({n,errs}));process.exit(0);});
      console.log('ready');
    `], { stdio: ['ignore', 'pipe', 'inherit'] });
    let out = '';
    writer.stdout.on('data', (d) => { out += d; });
    await new Promise((r) => { const i = setInterval(() => { if (out.includes('ready')) { clearInterval(i); r(); } }, 20); });
    await new Promise((r) => setTimeout(r, 200));

    const cfg = fx.cfg();
    const sets = [];
    for (let i = 0; i < 3; i++) sets.push(await createBackup(cfg));
    out = '';
    writer.kill('SIGTERM');
    await new Promise((r) => writer.on('close', r));
    const stats = JSON.parse(out.trim().split('\n').pop());
    assert.equal(stats.errs, 0, 'writer never got SQLITE_BUSY or any other error during backups');
    assert.ok(stats.n > 50, `writer made progress (${stats.n} inserts)`);
    let prev = 0;
    for (const s of sets) {
      const v = await validateSet(s.dir, { deep: true });
      assert.equal(v.valid, true, v.errors.join(';'));
      assert.ok(s.manifest.database.tables.films >= prev, 'later snapshots are not older');
      prev = s.manifest.database.tables.films;
    }
  } finally { fx.cleanup(); }
});

test('fails safely when the database is missing, not a database, or the uploads dir is missing', async () => {
  const fx = makeFixture();
  try {
    const cfg = fx.cfg();
    store.ensureLayout(cfg);
    // not a database
    const garbage = path.join(fx.root, 'garbage.db');
    fs.writeFileSync(garbage, crypto.randomBytes(8192));
    await assert.rejects(() => createBackup(fx.cfg({ DB_PATH: garbage })));
    // missing db: must not be created either
    const missing = path.join(fx.root, 'nope', 'portfolio.db');
    await assert.rejects(() => createBackup(fx.cfg({ DB_PATH: missing })), /not found/);
    assert.equal(fs.existsSync(path.dirname(missing)), false, 'did not create the database directory');
    // empty (zero byte) database must not produce a "valid" backup
    const empty = path.join(fx.root, 'empty.db');
    fs.writeFileSync(empty, '');
    await assert.rejects(() => createBackup(fx.cfg({ DB_PATH: empty })), /missing expected table/);
    // missing uploads
    await assert.rejects(() => createBackup(fx.cfg({ UPLOADS_DIR: path.join(fx.root, 'no-uploads') })), /Uploads directory not found/);

    assert.deepEqual(store.listSetIds(cfg), [], 'no set published by any failed run');
    assert.deepEqual(fs.readdirSync(cfg.paths.tmp), [], 'no partial data left behind');
    assert.equal(fs.readdirSync(cfg.paths.failed).length, 4, 'each failure is recorded');
    assert.equal(store.readStatus(cfg).last_run.result, 'failure');
  } finally { fx.cleanup(); }
});

test('a failed run never removes older valid sets', async () => {
  const fx = makeFixture();
  try {
    const cfg = fx.cfg({ BACKUP_REQUIRED_DESTINATIONS: 'none', BACKUP_LOCAL_KEEP: '1' });
    const a = await createBackup(cfg);
    await assert.rejects(() => createBackup(fx.cfg({ BACKUP_REQUIRED_DESTINATIONS: 'none', BACKUP_LOCAL_KEEP: '1', DB_PATH: path.join(fx.root, 'gone.db') })));
    assert.deepEqual(store.listSetIds(cfg), [a.id]);
    assert.equal((await validateSet(a.dir, { deep: true })).valid, true);
  } finally { fx.cleanup(); }
});

test('validation detects tampering, corruption and mixed-up sets', async () => {
  const fx = makeFixture();
  try {
    const cfg = fx.cfg();
    const a = await createBackup(cfg);
    fx.db.prepare("insert into films(title,status) values ('later','draft')").run();
    const extraImg = path.join(fx.uploadsDir, 'images', 'later.jpg');
    fs.writeFileSync(extraImg, crypto.randomBytes(512));
    fs.utimesSync(extraImg, new Date('2026-01-01T00:00:00Z'), new Date('2026-01-01T00:00:00Z'));
    await new Promise((r) => setTimeout(r, 1100));
    const b = await createBackup(cfg);
    const copy = (src, name) => { const d = path.join(fx.root, name); fs.cpSync(src, d, { recursive: true }); return d; };

    // 1. flipped byte in the archive
    let d = copy(a.dir, `${a.id}`.replace(a.id, 'x1') ); // generic dir name (warning only)
    const tarPath = path.join(d, 'uploads.tar.gz');
    const buf = fs.readFileSync(tarPath); buf[Math.floor(buf.length / 2)] ^= 0xff; fs.writeFileSync(tarPath, buf);
    let r = await validateSet(d, { deep: true });
    assert.equal(r.valid, false); assert.match(r.errors.join(), /checksum mismatch/);

    // 2. corrupted database page
    d = copy(a.dir, 'x2');
    const dbBuf = fs.readFileSync(path.join(d, 'portfolio.db')); dbBuf[4096 + 100] ^= 0xff; fs.writeFileSync(path.join(d, 'portfolio.db'), dbBuf);
    r = await validateSet(d); assert.equal(r.valid, false);

    // 3. database from another run swapped in (even with the manifest left alone)
    d = copy(a.dir, 'x3');
    fs.copyFileSync(path.join(b.dir, 'portfolio.db'), path.join(d, 'portfolio.db'));
    r = await validateSet(d); assert.equal(r.valid, false); assert.match(r.errors.join(), /checksum mismatch/);

    // 4. uploads from another run swapped in
    d = copy(a.dir, 'x4');
    fs.copyFileSync(path.join(b.dir, 'uploads.tar.gz'), path.join(d, 'uploads.tar.gz'));
    r = await validateSet(d); assert.equal(r.valid, false);

    // 5. both swapped AND checksums rewritten by an attacker/mistake -> manifest id/dir mismatch is still caught
    d = path.join(fx.root, a.id); fs.cpSync(b.dir, d, { recursive: true });
    r = await validateSet(d); assert.equal(r.valid, false); assert.match(r.errors.join(), /does not match manifest backup_id/);

    // 6. missing / extra files
    d = copy(a.dir, 'x6'); fs.rmSync(path.join(d, 'SHA256SUMS'));
    assert.equal((await validateSet(d)).valid, false);
    d = copy(a.dir, 'x7'); fs.writeFileSync(path.join(d, 'portfolio.db-wal'), 'x');
    assert.equal((await validateSet(d)).valid, false);

    // 7. truncated archive
    d = copy(a.dir, 'x8'); fs.truncateSync(path.join(d, 'uploads.tar.gz'), 100);
    assert.equal((await validateSet(d)).valid, false);

    // originals still valid
    assert.equal((await validateSet(a.dir, { deep: true })).valid, true);
    assert.equal((await validateSet(b.dir, { deep: true })).valid, true);
    assert.notEqual(a.manifest.database.sha256, b.manifest.database.sha256);
  } finally { fx.cleanup(); }
});

test('locking prevents concurrent runs and recovers from stale locks', async () => {
  const fx = makeFixture();
  try {
    const cfg = fx.cfg();
    store.ensureLayout(cfg);
    const release = acquireLock(cfg.paths.lock);
    await assert.rejects(() => createBackup(cfg), (e) => e.code === 'LOCKED');
    const cli = spawnSync(process.execPath, [CLI, 'create'], { env: { ...process.env, ...fx.env() } });
    assert.equal(cli.status, 75, 'CLI exits 75 when another run is active');
    release();
    // stale lock from a dead process
    fs.writeFileSync(cfg.paths.lock, JSON.stringify({ pid: 2 ** 22 - 3, started_at: 'x' }));
    const r = await createBackup(cfg);
    assert.equal((await validateSet(r.dir)).valid, true);
    assert.equal(fs.existsSync(cfg.paths.lock), false, 'lock released');
  } finally { fx.cleanup(); }
});

test('interrupted-run leftovers in tmp/ are never counted as backups and are cleaned up', async () => {
  const fx = makeFixture();
  try {
    const cfg = fx.cfg();
    store.ensureLayout(cfg);
    fs.mkdirSync(path.join(cfg.paths.tmp, '20260101T000000Z-deadbeef.partial'));
    fs.writeFileSync(path.join(cfg.paths.tmp, '20260101T000000Z-deadbeef.partial', 'portfolio.db'), 'half');
    assert.deepEqual(store.listSetIds(cfg), []);
    await createBackup(cfg);
    assert.deepEqual(fs.readdirSync(cfg.paths.tmp), []);
    assert.equal(store.listSetIds(cfg).length, 1);
  } finally { fx.cleanup(); }
});

async function makeSets(fx, cfg, n) {
  const out = [];
  for (let i = 0; i < n; i++) {
    out.push(await createBackup(cfg));
    await new Promise((r) => setTimeout(r, 1050)); // ids are second-resolution + random; keep ordering obvious
  }
  return out;
}

test('retention: unverified sets are never pruned; verified older sets are; newest are always kept', async () => {
  const fx = makeFixture();
  try {
    const cfg = fx.cfg({ BACKUP_LOCAL_KEEP: '2' }); // required destination defaults to "oci"
    const sets = await makeSets(fx, cfg, 4);
    const ids = sets.map((s) => s.id);
    assert.deepEqual(store.listSetIds(cfg), ids, 'nothing pruned while nothing is verified at OCI');

    // a marker with the wrong digest must not count
    store.writeMarker(cfg, ids[0], 'oci', { verified_at_utc: 'x', checksums_sha256: 'f'.repeat(64) });
    assert.equal(await store.isVerifiedAt(cfg, ids[0], 'oci'), false);
    let r = await pruneStaging(cfg);
    assert.deepEqual(r.deleted, []);

    // correct digest for the oldest two
    for (const id of ids.slice(0, 2)) {
      store.writeMarker(cfg, id, 'oci', { verified_at_utc: 'x', checksums_sha256: await sha256File(path.join(store.setDirOf(cfg, id), 'SHA256SUMS')) });
    }
    r = await pruneStaging(cfg, { dryRun: true });
    assert.deepEqual(r.deleted, ids.slice(0, 2));
    assert.deepEqual(store.listSetIds(cfg), ids, 'dry-run deletes nothing');
    r = await pruneStaging(cfg);
    assert.deepEqual(r.deleted, ids.slice(0, 2));
    assert.deepEqual(store.listSetIds(cfg), ids.slice(2), 'newest two kept');
    assert.deepEqual(fs.readdirSync(cfg.paths.state), [], 'markers of deleted sets removed');

    // verified markers on the NEWEST sets never cause them to be deleted
    for (const id of ids.slice(2)) {
      store.writeMarker(cfg, id, 'oci', { verified_at_utc: 'x', checksums_sha256: await sha256File(path.join(store.setDirOf(cfg, id), 'SHA256SUMS')) });
    }
    await pruneStaging(cfg);
    assert.deepEqual(store.listSetIds(cfg), ids.slice(2));
  } finally { fx.cleanup(); }
});

test('retention: an invalid newest set is not counted as a valid copy and never lets the last good one be deleted', async () => {
  const fx = makeFixture();
  try {
    const creating = fx.cfg({ BACKUP_LOCAL_KEEP: '1' }); // default "oci" required: nothing is pruned while creating
    const cfg = fx.cfg({ BACKUP_LOCAL_KEEP: '1', BACKUP_REQUIRED_DESTINATIONS: 'none' });
    const sets = await makeSets(fx, creating, 2);
    // corrupt the newest set
    fs.appendFileSync(path.join(sets[1].dir, 'uploads.tar.gz'), 'junk');
    const r = await pruneStaging(cfg);
    assert.deepEqual(r.deleted, [], 'the only valid set (older) is protected');
    assert.deepEqual(r.invalid, [sets[1].id]);
    assert.deepEqual(store.listSetIds(cfg), sets.map((s) => s.id));
  } finally { fx.cleanup(); }
});

test('retention: "none" mode keeps exactly BACKUP_LOCAL_KEEP newest valid sets', async () => {
  const fx = makeFixture();
  try {
    const cfg = fx.cfg({ BACKUP_LOCAL_KEEP: '2', BACKUP_REQUIRED_DESTINATIONS: 'none' });
    const sets = await makeSets(fx, cfg, 4);
    assert.deepEqual(store.listSetIds(cfg), sets.slice(2).map((s) => s.id), 'pruning happened automatically after each successful run');
  } finally { fx.cleanup(); }
});

test('Task 2 interface: pending / mark-transferred via CLI', async () => {
  const fx = makeFixture();
  try {
    const cfg = fx.cfg();
    const { id, dir } = await createBackup(cfg);
    const env = { ...process.env, ...fx.env() };
    const run = (...args) => spawnSync(process.execPath, [CLI, ...args], { env, encoding: 'utf8' });
    assert.equal(run('pending', '--destination', 'oci').stdout.trim(), id);
    assert.equal(run('path', id).stdout.trim(), dir);
    assert.equal(run('mark-transferred', id, '--destination', 'oci', '--checksums-sha256', 'a'.repeat(64)).status, 1);
    assert.equal(run('pending', '--destination', 'oci').stdout.trim(), id, 'still pending after a wrong digest');
    const good = await sha256File(path.join(dir, 'SHA256SUMS'));
    assert.equal(run('mark-transferred', id, '--destination', 'oci', '--checksums-sha256', good, '--remote-ref', 'bucket/obj').status, 0);
    assert.equal(run('pending', '--destination', 'oci').stdout.trim(), '');
    assert.equal(run('pending', '--destination', 'macbook').stdout.trim(), id, 'destinations are independent');
    assert.equal(run('validate', id, '--deep').status, 0);
    assert.equal(run('status').status, 0);
    assert.equal(run('bogus').status, 2);
  } finally { fx.cleanup(); }
});

test('restore plan warns when the live database is newer than the backup', async () => {
  const fx = makeFixture();
  try {
    const cfg = fx.cfg();
    const { manifest } = await createBackup(cfg);
    let p = planRestore(cfg, manifest);
    assert.equal(p.liveIsNewer, false);
    fx.db.prepare("insert into films(title,status) values ('newer','draft')").run();
    p = planRestore(cfg, manifest);
    assert.equal(p.liveIsNewer, true);
    assert.equal(p.rows.find((r) => r.table === 'films').delta, 1);
  } finally { fx.cleanup(); }
});

test('uploads still being written at snapshot time are skipped, not archived half-written', async () => {
  const fx = makeFixture();
  try {
    const fresh = path.join(fx.uploadsDir, 'images', 'in-flight.jpg');
    // simulate a file whose mtime lies in the future relative to the snapshot start
    fs.writeFileSync(fresh, 'partial');
    const future = new Date(Date.now() + 60000);
    fs.utimesSync(fresh, future, future);
    const { manifest, dir } = await createBackup(fx.cfg());
    assert.deepEqual(manifest.uploads.skipped.map((s) => s.path), ['images/in-flight.jpg']);
    assert.equal(manifest.uploads.file_count, 3);
    assert.equal((await validateSet(dir, { deep: true })).valid, true);
    assert.ok(fs.existsSync(fresh), 'original left in place');
  } finally { fx.cleanup(); }
});

test('refuses to run with a backup directory that is public, inside uploads or in the app tree', () => {
  const fx = makeFixture();
  try {
    assert.throws(() => fx.cfg({ BACKUP_DIR: path.join(fx.uploadsDir, 'backups') }), /inside the uploads/);
    assert.throws(() => fx.cfg({ BACKUP_DIR: path.join(REPO, 'public', 'b') }), /public/);
    assert.throws(() => fx.cfg({ BACKUP_DIR: path.join(REPO, 'backups') }), /outside the application/);
    assert.throws(() => fx.cfg({ BACKUP_DIR: path.dirname(fx.dbPath) }), /same directory|inside the uploads|must not/);
  } finally { fx.cleanup(); }
});

test('manifest contains the documented fields', async () => {
  const fx = makeFixture();
  try {
    const { manifest: m } = await createBackup(fx.cfg());
    assert.equal(m.format, 'ioesspie-backup-set');
    assert.equal(m.format_version, 1);
    for (const k of ['backup_id', 'created_at_utc', 'created_at_local', 'timezone', 'hostname', 'tool', 'source']) assert.ok(m[k], k);
    assert.equal(m.database.integrity_check, 'ok');
    assert.ok(m.database.schema_sha256 && m.database.latest_migration);
    assert.ok(m.uploads.files.every((f) => /^[0-9a-f]{64}$/.test(f.sha256)));
    assert.deepEqual(fmt.checkManifestShape(m), []);
  } finally { fx.cleanup(); }
});

test('config: precedence aligns with systemd, fails closed on missing/unreadable files, resolves relative paths from REPO_ROOT', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-cfg-test-'));
  const prevCwd = process.cwd();
  const portfolioEnv = path.join(dir, 'portfolio.env');
  const backupEnv = path.join(dir, 'backup.env');
  const secretEnv = path.join(dir, 'unreadable.env');
  try {
    assert.deepEqual(
      parseEnvFile('DB_PATH="./d.db" # trailing\nUPLOADS_DIR=\'./u\' # single\nexport BACKUP_LOCAL_KEEP=4 # inline\n'),
      { DB_PATH: './d.db', UPLOADS_DIR: './u', BACKUP_LOCAL_KEEP: '4' }
    );

    fs.writeFileSync(portfolioEnv, 'DB_PATH=/p/db\nUPLOADS_DIR=/p/up\nBACKUP_LOCAL_KEEP=9\nSESSION_SECRET=ignored\n');
    fs.writeFileSync(backupEnv, 'BACKUP_LOCAL_KEEP=7\nBACKUP_DIR=/b/dir\n');
    const env = { BACKUP_MIN_FREE_MB: '123' };
    const inherited = loadEnvFiles([portfolioEnv], env, { required: true });
    loadEnvFiles([backupEnv, path.join(dir, 'optional-missing.env')], env, { required: false, inherited });
    assert.equal(env.DB_PATH, '/p/db');
    assert.equal(env.BACKUP_LOCAL_KEEP, '7', 'later file overrides earlier file');
    assert.equal(env.BACKUP_MIN_FREE_MB, '123', 'real process environment overrides files');
    assert.equal(env.SESSION_SECRET, undefined, 'secrets are ignored');

    assert.throws(
      () => loadEnvFiles([path.join(dir, 'missing-required.env')], {}, { required: true }),
      /Cannot read env file/
    );

    if (!process.getuid || process.getuid() !== 0) {
      fs.writeFileSync(secretEnv, 'BACKUP_LOCAL_KEEP=5\n', { mode: 0o000 });
      assert.throws(() => loadEnvFiles([secretEnv], {}, { required: true }), /Cannot read env file/);
      assert.throws(() => loadEnvFiles([secretEnv], {}, { required: false }), /Cannot read env file/);
    }

    process.chdir(dir);
    const relCfg = loadConfig({ DB_PATH: './data/test.db', UPLOADS_DIR: './uploads', BACKUP_DIR: path.join(dir, 'bk') });
    assert.equal(relCfg.dbPath, path.join(REPO_ROOT, 'data', 'test.db'));
    assert.equal(relCfg.uploadsDir, path.join(REPO_ROOT, 'uploads'));

    const cliFail = spawnSync(process.execPath, [CLI, '--require-env-from', path.join(dir, 'nope.env'), 'status'], { encoding: 'utf8' });
    assert.equal(cliFail.status, 1);
    assert.match(cliFail.stderr, /Cannot read env file/);
  } finally {
    process.chdir(prevCwd);
    try { fs.chmodSync(secretEnv, 0o600); } catch (e) { /* */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('cleanTmp removes leftover .partial/.deleting dirs without deleting unrelated scratch dirs', async () => {
  const fx = makeFixture();
  try {
    const cfg = fx.cfg();
    store.ensureLayout(cfg);
    const scratch = path.join(cfg.paths.tmp, 'verify-uploads-concurrent');
    fs.mkdirSync(scratch, { recursive: true });
    fs.writeFileSync(path.join(scratch, 'marker.txt'), 'keep');
    fs.mkdirSync(path.join(cfg.paths.tmp, '20260101T000000Z-deadbeef.partial'), { recursive: true });
    fs.mkdirSync(path.join(cfg.paths.tmp, '20260101T000000Z-deadbeef.deleting'), { recursive: true });

    const { dir } = await createBackup(cfg);
    assert.equal(fs.existsSync(path.join(scratch, 'marker.txt')), true, 'active scratch dir was preserved');
    assert.equal(fs.existsSync(path.join(cfg.paths.tmp, '20260101T000000Z-deadbeef.partial')), false);
    assert.equal(fs.existsSync(path.join(cfg.paths.tmp, '20260101T000000Z-deadbeef.deleting')), false);
    assert.equal((await validateSet(dir, { deep: true, tmpBase: os.tmpdir() })).valid, true);
  } finally { fx.cleanup(); }
});

test('atomic lock prevents races across concurrent processes for both fresh and stale locks', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-lock-race-'));
  const lockPath = path.join(dir, 'backup.lock');
  const lockModule = JSON.stringify(require.resolve('../lib/lock'));
  const script = `
    const { acquireLock } = require(${lockModule});
    try {
      const release = acquireLock(${JSON.stringify(lockPath)});
      process.stdout.write('ACQUIRED\\n');
      process.stdin.resume();
      process.stdin.on('end', () => { release(); process.exit(0); });
    } catch (e) {
      if (e.code === 'LOCKED') { process.stdout.write('LOCKED\\n'); process.exit(75); }
      process.stderr.write(String(e && e.stack || e));
      process.exit(1);
    }
  `;
  async function runRace() {
    const children = [];
    const closePromises = [];
    const stderrs = [];
    let acquired = 0;
    let locked = 0;
    let winner = null;
    for (let i = 0; i < 6; i++) {
      const c = spawn(process.execPath, ['-e', script], { stdio: ['pipe', 'pipe', 'pipe'] });
      closePromises.push(new Promise((r) => c.once('close', r)));
      c.stderr.on('data', (d) => stderrs.push(String(d)));
      c.stdout.on('data', (d) => {
        for (const line of String(d).split('\n').filter(Boolean)) {
          if (line === 'ACQUIRED') { acquired++; winner = c; }
          if (line === 'LOCKED') locked++;
        }
      });
      children.push(c);
    }
    try {
      const deadline = Date.now() + 8000;
      while (acquired + locked < 6 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.equal(acquired, 1, `expected exactly 1 lock winner, got ${acquired}; stderr=${stderrs.join('')}`);
      assert.equal(locked, 5, `expected 5 locked losers, got ${locked}; stderr=${stderrs.join('')}`);
      winner.stdin.end();
      await Promise.all(closePromises);
      assert.deepEqual(fs.readdirSync(dir), [], 'no lock, .init-*, or .reap leftovers');
    } catch (e) {
      for (const c of children) { try { c.kill('SIGKILL'); } catch (ke) { /* */ } }
      throw e;
    }
  }
  try {
    await runRace();
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 2 ** 22 - 3, started_at: 'stale' }));
    await runRace();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('restore plan handles missing and corrupted live databases gracefully', async () => {
  const fx = makeFixture();
  try {
    const cfg = fx.cfg();
    const { dir, manifest } = await createBackup(cfg);

    const missingDb = path.join(fx.root, 'missing.db');
    const pMissing = planRestore({ ...cfg, dbPath: missingDb }, manifest);
    assert.equal(pMissing.live_integrity_ok, false);
    assert.equal(pMissing.liveIsNewer, false);
    assert.ok(pMissing.live_error);
    const cliMissing = spawnSync(process.execPath, [RESTORE_CLI, 'plan', dir], {
      env: { ...process.env, ...fx.env({ DB_PATH: missingDb }) }, encoding: 'utf8'
    });
    assert.equal(cliMissing.status, 0);
    assert.match(cliMissing.stdout, /Live DB integrity: PROBLEM/);

    const corruptDb = path.join(fx.root, 'corrupt.db');
    fs.writeFileSync(corruptDb, crypto.randomBytes(8192));
    const pCorrupt = planRestore({ ...cfg, dbPath: corruptDb }, manifest);
    assert.equal(pCorrupt.live_integrity_ok, false);
    assert.equal(pCorrupt.liveIsNewer, false);
    assert.ok(pCorrupt.live_error);
    const cliCorrupt = spawnSync(process.execPath, [RESTORE_CLI, 'plan', dir], {
      env: { ...process.env, ...fx.env({ DB_PATH: corruptDb }) }, encoding: 'utf8'
    });
    assert.equal(cliCorrupt.status, 0);
    assert.match(cliCorrupt.stdout, /Live DB integrity: PROBLEM/);
  } finally { fx.cleanup(); }
});

test('status reports a problem when unverified staged sets exceed BACKUP_PENDING_WARN', async () => {
  const fx = makeFixture();
  try {
    const cfg = fx.cfg({ BACKUP_PENDING_WARN: '1' }); // required destination defaults to "oci"
    await makeSets(fx, cfg, 2);
    const res = spawnSync(process.execPath, [CLI, 'status', '--json'], {
      env: { ...process.env, ...fx.env({ BACKUP_PENDING_WARN: '1' }) }, encoding: 'utf8'
    });
    assert.equal(res.status, 1);
    const summary = JSON.parse(res.stdout);
    assert.equal(summary.healthy, false);
    assert.equal(summary.sets_waiting_for_external_verification, 2);
    assert.ok(summary.problems.some((p) => /waiting for external verification/.test(p)));
  } finally { fx.cleanup(); }
});

test('UTF-8 filenames in uploads archive, validate deep, and restore cleanly', async () => {
  const fx = makeFixture();
  try {
    // macOS bsdtar normalizes tar entry names to NFD while Linux GNU tar preserves NFC bytes as-is.
    const utf8Rel = 'images/café-über-π.jpg'.normalize(process.platform === 'darwin' ? 'NFD' : 'NFC');
    const utf8Buf = crypto.randomBytes(1234);
    const utf8Path = path.join(fx.uploadsDir, utf8Rel);
    fs.writeFileSync(utf8Path, utf8Buf);
    fs.utimesSync(utf8Path, new Date('2026-01-01T00:00:00Z'), new Date('2026-01-01T00:00:00Z'));

    const cfg = fx.cfg();
    const { dir, manifest } = await createBackup(cfg);
    assert.equal(manifest.uploads.file_count, 4);
    assert.ok(manifest.uploads.files.some((f) => f.path === utf8Rel));
    const v = await validateSet(dir, { deep: true });
    assert.equal(v.valid, true, v.errors.join(';'));

    const dest = path.join(fx.root, 'restore-utf8');
    const r = await extractSet(cfg, dir, dest);
    assert.equal(r.ok, true, r.problems.join(';'));
    assert.deepEqual(fs.readFileSync(path.join(dest, 'uploads', utf8Rel)), utf8Buf);
  } finally { fx.cleanup(); }
});

test('empty uploads directory backs up, validates deep, and restores cleanly', async () => {
  const fx = makeFixture();
  try {
    const emptyUploads = path.join(fx.root, 'empty-uploads');
    fs.mkdirSync(emptyUploads, { recursive: true });
    const cfg = fx.cfg({ UPLOADS_DIR: emptyUploads });
    const { dir, manifest } = await createBackup(cfg);
    assert.equal(manifest.uploads.file_count, 0);
    assert.equal(manifest.uploads.directory_count, 0);
    const v = await validateSet(dir, { deep: true });
    assert.equal(v.valid, true, v.errors.join(';'));

    const dest = path.join(fx.root, 'restore-empty');
    const r = await extractSet(cfg, dir, dest);
    assert.equal(r.ok, true, r.problems.join(';'));
    assert.deepEqual(fs.readdirSync(path.join(dest, 'uploads')), []);
  } finally { fx.cleanup(); }
});
