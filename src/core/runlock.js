'use strict';

/**
 * Cross-process backup lock (v1.0.4: flock(2) semantics).
 *
 * The old `inflight` flag in backup.js only worked inside one process, so
 * a CLI run (`scripts/backup.sh --docker`) could run concurrently with the
 * built-in scheduler. v1.0.3 (F6) fixed that with a lock file recording the
 * owner's pid, reclaimed when `process.kill(pid, 0)` said the owner was
 * dead. That breaks across containers: pid namespaces differ, so container
 * A's pid does not exist in container B and B reclaims A's live lock
 * (observed 2026-11-28 on OCI2: two CLI backups in two containers sharing
 * one data dir both ran to completion).
 *
 * This lock is held by the kernel on an open file description. Acquire
 * opens the lock file and runs `flock --nonblock --exclusive` on the
 * inherited fd in a short-lived helper child. The lock survives the
 * helper's exit because the fd stays open in this process, and it is
 * released automatically when this process dies (the kernel closes the
 * fd) — no pid bookkeeping, no stale reclamation, and it works across
 * containers sharing the data directory. Verified 2026-11-28: while held
 * another process's `flock -n` fails; after the holder is SIGKILLed the
 * next `flock -n` succeeds.
 *
 * The lock file itself is never unlinked: it is the rendezvous point, and
 * unlinking it would let a new file (a new inode) be locked independently
 * of the old one. One small file in the data directory is the price; a
 * leftover file from v1.0.3 (with `pid=` content) is harmless — flock
 * ignores the content.
 *
 * Fallback: where no `flock` binary exists (e.g. Windows), the v1.0.3
 * O_EXCL + pid file is used, with the same E_BUSY contract but only
 * same-machine staleness semantics. Mixed-version note: a v1.0.3 pid lock
 * and a v1.0.4 flock lock on the same file do NOT exclude each other (the
 * pid holder never takes a flock), so do not run two versions against one
 * data directory during an upgrade.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { AppError } = require('../lib/errors');
const logger = require('../logger');

function lockPath(dataDir) {
  return path.join(dataDir, 'backup.lock');
}

let flockChecked = false;
let flockUsable = false;
let flockWarned = false;

/**
 * Functional probe: run the exact invocation tryFlock uses, on a scratch
 * file. A `--version` check would be wrong here — the Alpine image ships
 * BusyBox flock, which has no --version flag but supports the `-n -x <fd>`
 * form fine (verified 2026-11-28 in the :1.0.4 image).
 */
function checkFlock() {
  if (flockChecked) return flockUsable;
  flockChecked = true;
  try {
    const probe = path.join(os.tmpdir(), `bwb-flock-probe-${process.pid}`);
    const fd = fs.openSync(probe, 'a', 0o600);
    try {
      const r = spawnSync('flock', ['-n', '-x', '3'], { stdio: ['ignore', 'ignore', 'ignore', fd] });
      flockUsable = !r.error && r.status === 0;
    } finally {
      try { fs.closeSync(fd); } catch { /* ignore */ }
      try { fs.unlinkSync(probe); } catch { /* ignore */ }
    }
  } catch {
    flockUsable = false;
  }
  return flockUsable;
}

/**
 * Try to take an exclusive flock on an already-open fd. Returns
 * { ok: true, fd } on success, { ok: false, busy: true } when another
 * process holds the lock, { ok: false, spawnFailed: true } when the
 * helper could not run at all (caller falls back to the pid lock).
 */
function tryFlock(file) {
  const fd = fs.openSync(file, 'a', 0o600);
  let res;
  try {
    // The fd is inherited by the helper as fd 3; flock locks that open
    // file description, and the lock stays held as long as WE keep the fd
    // open, even after the helper exits.
    res = spawnSync('flock', ['-n', '-x', '3'], { stdio: ['ignore', 'ignore', 'ignore', fd] });
  } catch {
    try { fs.closeSync(fd); } catch { /* ignore */ }
    return { ok: false, spawnFailed: true };
  }
  if (res.error) {
    try { fs.closeSync(fd); } catch { /* ignore */ }
    return { ok: false, spawnFailed: true };
  }
  if (res.status !== 0) {
    // Lock held by another process (any pid namespace, any container).
    try { fs.closeSync(fd); } catch { /* ignore */ }
    return { ok: false, busy: true };
  }
  return { ok: true, fd };
}

function flockHandle(file, fd) {
  let released = false;
  return {
    file,
    release() {
      if (released) return;
      released = true;
      // Closing our fd releases the kernel lock; the file stays as the
      // rendezvous point for the next acquirer (see header comment).
      try { fs.closeSync(fd); } catch { /* ignore */ }
    },
  };
}

// --- v1.0.3 pid-based fallback (only where no flock binary exists) ---

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means the process exists but belongs to another user.
    return err.code === 'EPERM';
  }
}

function readLock(file) {
  try {
    const raw = fs.readFileSync(file, 'utf8');
    const m = raw.match(/pid=(\d+)/);
    return { pid: m ? Number(m[1]) : null, raw };
  } catch {
    return null;
  }
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function acquirePidFallback(file) {
  const deadline = Date.now() + 5000;
  for (let attempt = 0; attempt < 200; attempt++) {
    let fd;
    try {
      fd = fs.openSync(file, 'wx', 0o600);
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      const held = readLock(file);
      if (held && held.pid !== null && pidAlive(held.pid)) {
        throw new AppError('E_BUSY', `已有备份任务正在执行（进程 ${held.pid} 持有锁），请稍候`);
      }
      if (held && held.pid === null && Date.now() < deadline && held.raw.trim() === '') {
        // Half-written lock (empty file): a creator was interrupted
        // between create and write. Wait briefly for it to finish
        // writing, then reclaim. Non-empty garbage is not a half-write
        // (no live creator writes garbage), so it falls through and is
        // reclaimed at once instead of burning the whole grace period.
        sleepSync(50);
        continue;
      }
      // Stale (owner dead, or half-written past its grace period): reclaim
      // and retry. The attempt cap bounds the loop if reclaim keeps losing
      // a race with another process.
      try { fs.unlinkSync(file); } catch { /* lost a race with another reclaimer */ }
      continue;
    }
    try {
      fs.writeFileSync(fd, `pid=${process.pid}\nstarted=${new Date().toISOString()}\n`);
    } catch { /* a lock without a pid is still a valid lock; see reclaim above */ }
    let released = false;
    return {
      file,
      release() {
        if (released) return;
        released = true;
        try { fs.closeSync(fd); } catch { /* ignore */ }
        try { fs.unlinkSync(file); } catch { /* ignore: already gone */ }
      },
    };
  }
  throw new AppError('E_BUSY', '备份锁被占用，请稍候再试');
}

/**
 * Acquire the lock, throwing E_BUSY when another live process holds it.
 * Returns a handle with release() (idempotent).
 */
function acquireLock(dataDir) {
  const file = lockPath(dataDir);
  fs.mkdirSync(dataDir, { recursive: true });
  if (checkFlock()) {
    const r = tryFlock(file);
    if (r.ok) return flockHandle(file, r.fd);
    if (r.busy) throw new AppError('E_BUSY', '已有备份任务正在执行，请稍候');
    // Helper could not run at all: fall through to the pid lock.
    if (!flockWarned) {
      flockWarned = true;
      logger.warn('flock 助手无法运行，回退到进程锁（跨容器互斥失效）');
    }
  } else if (!flockWarned) {
    flockWarned = true;
    logger.warn('本机没有 flock 命令，回退到进程锁（跨容器互斥失效）');
  }
  return acquirePidFallback(file);
}

module.exports = { acquireLock, lockPath };
