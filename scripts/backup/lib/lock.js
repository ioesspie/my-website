'use strict';

const fs = require('fs');
const os = require('os');

class LockError extends Error {
  constructor(msg) { super(msg); this.code = 'LOCKED'; }
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
  } catch (e) {
    return e.code === 'EPERM';
  }
  // Guard against PID reuse where /proc is available (Linux): the process must still be a backup tool.
  try {
    const cmd = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8');
    return /backup|restore/.test(cmd);
  } catch (e) {
    return true;
  }
}

/**
 * Exclusive lock using an O_EXCL lock file containing the owner's PID.
 * A lock whose owner process no longer exists (crash, power loss, reboot) is stale and is replaced.
 * Returns a release() function.
 */
function acquireLock(lockPath) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(lockPath, 'wx', 0o600);
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, host: os.hostname(), started_at: new Date().toISOString() }));
      fs.closeSync(fd);
      let released = false;
      return function release() {
        if (released) return;
        released = true;
        try {
          const owner = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
          if (owner.pid === process.pid) fs.unlinkSync(lockPath);
        } catch (e) { /* already gone */ }
      };
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      let owner = null;
      try { owner = JSON.parse(fs.readFileSync(lockPath, 'utf8')); } catch (readErr) { /* unreadable: treat as stale below */ }
      if (owner && owner.pid && pidAlive(owner.pid)) {
        throw new LockError(`Another backup/maintenance run is active (pid ${owner.pid}, started ${owner.started_at}). Nothing was changed.`);
      }
      try { fs.unlinkSync(lockPath); } catch (unlinkErr) { /* race with another cleaner; retry */ }
    }
  }
  throw new LockError('Could not acquire the backup lock.');
}

module.exports = { acquireLock, LockError };
