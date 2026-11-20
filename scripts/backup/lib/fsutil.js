'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(file);
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

function sha256String(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

/** fsync a file or directory so its contents/entries survive a power loss. */
function fsyncPath(p) {
  const fd = fs.openSync(p, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function mkdirp(dir, mode = 0o700) {
  fs.mkdirSync(dir, { recursive: true, mode });
}

/** Write a small file atomically (temp file in same dir + fsync + rename). */
function writeFileAtomic(file, data, mode = 0o600) {
  const tmp = `${file}.tmp-${process.pid}`;
  const fd = fs.openSync(tmp, 'w', mode);
  try {
    fs.writeFileSync(fd, data);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.chmodSync(tmp, mode);
  fs.renameSync(tmp, file);
  fsyncPath(path.dirname(file));
}

function rmrf(p) {
  fs.rmSync(p, { recursive: true, force: true });
}

function isInside(child, parent) {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** realpath() that also works for paths that do not exist yet (resolves the nearest existing ancestor). */
function resolveReal(p) {
  let cur = path.resolve(p);
  const rest = [];
  while (!fs.existsSync(cur)) {
    rest.unshift(path.basename(cur));
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return path.join(fs.realpathSync(cur), ...rest);
}

function freeBytes(p) {
  const s = fs.statfsSync(p);
  return Number(s.bavail) * Number(s.bsize);
}

/** Total size in bytes of regular files below dir (does not follow symlinks). */
function treeBytes(dir) {
  let total = 0;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    try {
      if (ent.isDirectory()) total += treeBytes(p);
      else if (ent.isFile()) total += fs.lstatSync(p).size;
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
  }
  return total;
}

/** Run an external program without a shell. Resolves {stdout, stderr}; rejects on non-zero exit. */
function run(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, COPYFILE_DISABLE: '1', LC_ALL: 'C.UTF-8' }
    });
    const out = [];
    const err = [];
    child.stdout.on('data', (d) => out.push(d));
    child.stderr.on('data', (d) => err.push(d));
    child.on('error', reject);
    child.on('close', (code) => {
      const stdout = Buffer.concat(out).toString('utf8');
      const stderr = Buffer.concat(err).toString('utf8');
      if (code === 0) return resolve({ stdout, stderr });
      const e = new Error(`${cmd} ${args.slice(0, 3).join(' ')} ... exited with code ${code}: ${stderr.trim().slice(0, 500)}`);
      e.code = 'CMD_FAILED';
      e.exitCode = code;
      reject(e);
    });
  });
}

module.exports = {
  sha256File, sha256String, fsyncPath, mkdirp, writeFileAtomic, rmrf,
  isInside, resolveReal, freeBytes, treeBytes, run
};
