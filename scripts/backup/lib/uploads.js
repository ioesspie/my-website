'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { sha256File, run, rmrf } = require('./fsutil');

const norm = (p) => p.replace(/^\.\//, '').replace(/\/+$/, '');

/**
 * Walk the uploads directory and decide what goes into the archive.
 *
 * How the application writes uploads (server/routes/upload.js): multer streams a request straight to
 * its FINAL random filename inside uploads/images or uploads/audio. There is no temp-name step, so a
 * file that is still being written is indistinguishable by name from a finished one. We therefore use
 * the snapshot time as a cut-off: only files last modified at or before the moment the database
 * snapshot was started are archived. Any upload that the snapshot references finished before then
 * (the client only learns the path after the upload completes), so nothing the database refers to is
 * excluded, while files still in flight (or uploaded later) are skipped instead of archived half-written.
 */
async function scanUploads(root, cutoffMs) {
  const files = [];
  const dirs = [];
  const skipped = [];

  function walk(abs, rel) {
    const entries = fs.readdirSync(abs, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1));
    for (const ent of entries) {
      const a = path.join(abs, ent.name);
      const r = rel ? `${rel}/${ent.name}` : ent.name;
      if (/[\n\r]/.test(ent.name)) throw new Error(`Unsupported file name (contains a line break): ${JSON.stringify(r)}`);
      let st;
      try { st = fs.lstatSync(a); } catch (e) {
        if (e.code === 'ENOENT') { skipped.push({ path: r, reason: 'vanished-during-scan' }); continue; }
        throw e;
      }
      if (st.isDirectory()) {
        dirs.push({ path: r, mode: st.mode & 0o7777 });
        walk(a, r);
      } else if (st.isFile()) {
        if (st.mtimeMs > cutoffMs) { skipped.push({ path: r, reason: 'modified-after-snapshot-start' }); continue; }
        files.push({ path: r, size: st.size, mode: st.mode & 0o7777, mtime_ms: Math.floor(st.mtimeMs), _abs: a, _st: st });
      } else {
        skipped.push({ path: r, reason: 'not-a-regular-file' });
      }
    }
  }
  walk(root, '');

  // Hash every file and make sure it did not change while we were reading it.
  const stable = [];
  for (const f of files) {
    let sha;
    let st2;
    try {
      sha = await sha256File(f._abs);
      st2 = fs.lstatSync(f._abs);
    } catch (e) {
      if (e.code === 'ENOENT') { skipped.push({ path: f.path, reason: 'vanished-during-scan' }); continue; }
      throw e;
    }
    if (st2.size !== f._st.size || Math.floor(st2.mtimeMs) !== Math.floor(f._st.mtimeMs)) {
      skipped.push({ path: f.path, reason: 'changed-during-scan' });
      continue;
    }
    stable.push({ path: f.path, size: f.size, sha256: sha, mode: f.mode, mtime_ms: f.mtime_ms });
  }
  return { files: stable, directories: dirs, skipped };
}

/** Create a gzip-compressed tar of exactly the files/dirs in the inventory (paths relative to root). */
async function createArchive(root, inventory, outFile, listFile) {
  const names = [...inventory.directories.map((d) => d.path), ...inventory.files.map((f) => f.path)]
    .sort().map((p) => `./${p}`);
  fs.writeFileSync(listFile, names.join('\n') + (names.length ? '\n' : ''), { mode: 0o600 });
  try {
    if (names.length === 0) {
      // An empty uploads directory is legal: create a valid empty archive.
      await run('tar', ['-czf', outFile, '-C', root, '-T', '/dev/null']);
    } else {
      await run('tar', ['--no-recursion', '--numeric-owner', '-czf', outFile, '-C', root, '-T', listFile]);
    }
  } finally {
    fs.rmSync(listFile, { force: true });
  }
  fs.chmodSync(outFile, 0o600);
}

async function listArchive(archive) {
  const { stdout } = await run('tar', ['-tzf', archive]);
  return stdout.split('\n').filter(Boolean).map(norm).filter((p) => p !== '.' && p !== '');
}

function assertSafeEntryNames(names) {
  for (const n of names) {
    if (n.startsWith('/') || n.split('/').includes('..')) throw new Error(`Archive contains an unsafe path: ${n}`);
  }
}

function walkRelative(root) {
  const out = [];
  (function walk(abs, rel) {
    for (const ent of fs.readdirSync(abs, { withFileTypes: true })) {
      const r = rel ? `${rel}/${ent.name}` : ent.name;
      out.push({ rel: r, abs: path.join(abs, ent.name), ent });
      if (ent.isDirectory()) walk(path.join(abs, ent.name), r);
    }
  })(root, '');
  return out;
}

/**
 * Check that a directory tree matches the inventory in the manifest: same files, sizes and contents,
 * no extra or missing entries; permission differences are reported as warnings.
 */
async function verifyTree(root, inventory) {
  const errors = [];
  const warnings = [];
  const expectedFiles = new Map(inventory.files.map((f) => [f.path, f]));
  const expectedDirs = new Set(inventory.directories.map((d) => d.path));
  const seen = new Set();
  for (const { rel, abs, ent } of walkRelative(root)) {
    seen.add(rel);
    if (ent.isDirectory()) {
      if (!expectedDirs.has(rel)) errors.push(`unexpected directory: ${rel}`);
    } else if (ent.isFile()) {
      const exp = expectedFiles.get(rel);
      if (!exp) { errors.push(`unexpected file: ${rel}`); continue; }
      const st = fs.lstatSync(abs);
      if (st.size !== exp.size) { errors.push(`size mismatch: ${rel} (${st.size} != ${exp.size})`); continue; }
      if ((await sha256File(abs)) !== exp.sha256) errors.push(`content mismatch: ${rel}`);
      else if ((st.mode & 0o777) !== (exp.mode & 0o777)) warnings.push(`permission differs: ${rel} (${(st.mode & 0o777).toString(8)} vs ${(exp.mode & 0o777).toString(8)})`);
    } else {
      errors.push(`unexpected entry type: ${rel}`);
    }
  }
  for (const p of [...expectedFiles.keys(), ...expectedDirs]) {
    if (!seen.has(p)) errors.push(`missing: ${p}`);
  }
  return { errors, warnings };
}

/**
 * Verify an uploads archive against the manifest inventory.
 * Standard: gzip integrity + tar listing equals the inventory.
 * Deep: additionally extracts into a throw-away directory and compares every file's size/hash.
 */
async function verifyArchive(archive, inventory, { deep = false, tmpBase = os.tmpdir() } = {}) {
  const errors = [];
  const warnings = [];
  try {
    await run('gzip', ['-t', archive]);
  } catch (e) {
    return { errors: [`gzip integrity check failed: ${e.message}`], warnings };
  }
  let names;
  try {
    names = await listArchive(archive);
    assertSafeEntryNames(names);
  } catch (e) {
    return { errors: [`cannot list archive: ${e.message}`], warnings };
  }
  const expected = [...inventory.directories.map((d) => d.path), ...inventory.files.map((f) => f.path)].sort();
  const actual = [...names].sort();
  if (JSON.stringify(expected) !== JSON.stringify(actual)) {
    const a = new Set(actual);
    const e = new Set(expected);
    const missing = expected.filter((x) => !a.has(x)).slice(0, 5);
    const extra = actual.filter((x) => !e.has(x)).slice(0, 5);
    errors.push(`archive entries differ from manifest inventory (missing: ${missing.join(', ') || '-'}; extra: ${extra.join(', ') || '-'})`);
    return { errors, warnings };
  }
  if (deep) {
    const dir = fs.mkdtempSync(path.join(tmpBase, 'verify-uploads-'));
    try {
      await extractArchive(archive, dir);
      const r = await verifyTree(dir, inventory);
      errors.push(...r.errors);
      warnings.push(...r.warnings);
    } finally {
      rmrf(dir);
    }
  }
  return { errors, warnings };
}

async function extractArchive(archive, destDir) {
  await run('tar', ['-xzpf', archive, '-C', destDir, '--no-same-owner']);
}

module.exports = { scanUploads, createArchive, verifyArchive, verifyTree, extractArchive, listArchive };
