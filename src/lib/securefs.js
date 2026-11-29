'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const CHUNK = 64 * 1024;

/**
 * Best-effort secure erase: overwrite a file with random bytes, fsync, then
 * unlink. Directories are handled recursively.
 *
 * Honest limitation: on SSDs/flash, wear-levelling can keep old blocks
 * around, so overwriting is a mitigation, not a guarantee. The real
 * protection is the 0700 staging directory plus deleting promptly — this
 * just makes sure a plaintext file is never left recoverable through the
 * ordinary filesystem after a normal (non-SIGKILL) exit.
 */
function secureRemoveFile(file) {
  let fd;
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile()) return false;
    fd = fs.openSync(file, 'r+');
    const buf = crypto.randomBytes(CHUNK);
    let remaining = stat.size;
    let pos = 0;
    while (remaining > 0) {
      const n = Math.min(CHUNK, remaining);
      fs.writeSync(fd, buf, 0, n, pos);
      pos += n;
      remaining -= n;
    }
    fs.fsyncSync(fd);
  } catch {
    // Fall through to plain unlink: a half-overwritten file is still better
    // removed than left behind.
  } finally {
    try { if (fd !== undefined) fs.closeSync(fd); } catch { /* ignore */ }
  }
  try { fs.unlinkSync(file); return true; } catch { return false; }
}

function secureRemoveDir(dir) {
  try {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) secureRemoveDir(full);
      else secureRemoveFile(full);
    }
    fs.rmdirSync(dir);
    return true;
  } catch {
    return false;
  }
}

function secureRemove(target) {
  try {
    const stat = fs.statSync(target);
    return stat.isDirectory() ? secureRemoveDir(target) : secureRemoveFile(target);
  } catch {
    return false;
  }
}

module.exports = { secureRemove, secureRemoveFile, secureRemoveDir };
