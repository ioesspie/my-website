'use strict';

const fs = require('fs');
const os = require('os');
const crypto = require('crypto');

class LockError extends Error {
  constructor(msg) { super(msg); this.code = 'LOCKED'; }
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
  } catch (e) {
    return e.code === 'EPERM';
  }
  // Guard against PID reuse where /proc is available (Linux): the process must still be a backup tool.
  if (process.platform === 'linux') {
    try {
      const cmd = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8');
      return /backup|restore/.test(cmd);
    } catch (e) {
      // If /proc/<pid>/cmdline vanished (ENOENT), the process just exited; treat EACCES as alive.
      return e.code !== 'ENOENT';
    }
  }
  return true;
}

function readLockOwner(lockPath) {
  try {
    return JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  } catch (e) {
    return e && e.code === 'ENOENT' ? 'ENOENT' : null;
  }
}

function acquireReapGuard(reapPath) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(reapPath, 'wx', 0o600);
      fs.closeSync(fd);
      return () => { try { fs.unlinkSync(reapPath); } catch (e) { /* already removed */ } };
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try {
        const st = fs.statSync(reapPath);
        if (Date.now() - st.mtimeMs < 30000) {
          throw new LockError('Another backup/maintenance run is active. Nothing was changed.');
        }
        fs.unlinkSync(reapPath);
      } catch (se) {
        if (se.code === 'LOCKED') throw se;
        if (se.code !== 'ENOENT') throw new LockError('Another backup/maintenance run is active. Nothing was changed.');
      }
    }
  }
  throw new LockError('Another backup/maintenance run is active. Nothing was changed.');
}

/**
 * Exclusive lock using an atomic link from a populated temp file to lockPath (never leaves a 0-byte lock).
 * A lock whose owner process no longer exists (crash, power loss, reboot) is reaped under a .reap guard.
 * Returns a release() function.
 */
function acquireLock(lockPath) {
  const token = crypto.randomBytes(8).toString('hex');
  const payload = JSON.stringify({ pid: process.pid, token, host: os.hostname(), started_at: new Date().toISOString() });
  const tmpPath = `${lockPath}.init-${process.pid}-${token}`;
  fs.writeFileSync(tmpPath, payload, { flag: 'wx', mode: 0o600 });

  const makeRelease = () => {
    let released = false;
    return function release() {
      if (released) return;
      released = true;
      try {
        const owner = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
        if (owner && owner.pid === process.pid && owner.token === token) fs.unlinkSync(lockPath);
      } catch (e) { /* already gone */ }
    };
  };

  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        fs.linkSync(tmpPath, lockPath);
        return makeRelease();
      } catch (e) {
        if (e.code !== 'EEXIST') throw e;
        const owner = readLockOwner(lockPath);
        if (owner === 'ENOENT') continue;
        if (owner && owner.pid && pidAlive(owner.pid)) {
          throw new LockError(`Another backup/maintenance run is active (pid ${owner.pid}, started ${owner.started_at}). Nothing was changed.`);
        }
        const releaseReap = acquireReapGuard(`${lockPath}.reap`);
        try {
          const cur = readLockOwner(lockPath);
          if (cur !== 'ENOENT') {
            if (cur && cur.pid && pidAlive(cur.pid)) {
              throw new LockError(`Another backup/maintenance run is active (pid ${cur.pid}, started ${cur.started_at}). Nothing was changed.`);
            }
            try { fs.unlinkSync(lockPath); } catch (ue) { if (ue.code !== 'ENOENT') throw ue; }
          }
          fs.linkSync(tmpPath, lockPath);
          return makeRelease();
        } catch (le) {
          if (le.code === 'EEXIST') throw new LockError('Another backup/maintenance run is active. Nothing was changed.');
          throw le;
        } finally {
          releaseReap();
        }
      }
    }
    throw new LockError('Could not acquire the backup lock.');
  } finally {
    try { fs.unlinkSync(tmpPath); } catch (e) { /* already removed */ }
  }
}

module.exports = { acquireLock, LockError };
