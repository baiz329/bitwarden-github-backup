'use strict';

/**
 * v1.0.4: cross-process backup lock, flock(2) semantics.
 *
 * v1.0.3 (F6) used a pid file: the lock recorded the owner's pid and was
 * reclaimed when `process.kill(pid, 0)` said the owner was dead. That
 * breaks across containers — pid namespaces differ, so container A's pid
 * does not exist in container B and B reclaims A's live lock (observed
 * 2026-11-28 on OCI2). The lock is now held by the kernel on an open
 * file description (`flock` on an inherited fd): no pid bookkeeping, no
 * stale reclamation, and a dead holder's lock is released by the kernel.
 *
 * Contract change: the lock file is never unlinked — it is the rendezvous
 * point (unlinking it would let a new inode be locked independently of
 * the old one). Release frees the lock (a later acquire succeeds); the
 * file itself may remain.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const { acquireLock, lockPath } = require('../src/core/runlock');

const RUNLOCK = path.join(__dirname, '..', 'src', 'core', 'runlock.js');

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'bwb-lock-'));
}

test('F6: second acquire while held throws E_BUSY, release frees it', () => {
  const dir = tmpDir();
  const lock = acquireLock(dir);
  assert.ok(fs.existsSync(lockPath(dir)));
  assert.throws(() => acquireLock(dir), /E_BUSY|已有备份任务正在执行/);
  lock.release();
  // The file may remain as the rendezvous point; what matters is that
  // the lock itself is free again.
  const again = acquireLock(dir);
  assert.ok(fs.existsSync(lockPath(dir)));
  again.release();
  assert.doesNotThrow(() => acquireLock(dir).release());
});

test('F6: release is idempotent', () => {
  const dir = tmpDir();
  const lock = acquireLock(dir);
  lock.release();
  lock.release();
  assert.doesNotThrow(() => acquireLock(dir).release());
});

test('F6: a lock file with stale v1.0.3 pid content does not block acquire', () => {
  const dir = tmpDir();
  // A real, now-dead pid: spawn a process and wait for it to exit.
  const child = spawnSync(process.execPath, ['-e', '']);
  assert.equal(child.status, 0);
  const deadPid = child.pid;
  assert.ok(deadPid > 0);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(lockPath(dir), `pid=${deadPid}\nstarted=2026-11-01T00:00:00.000Z\n`);
  const lock = acquireLock(dir);
  assert.ok(fs.existsSync(lockPath(dir)));
  lock.release();
});

test('F6: a lock file with unreadable content does not block acquire', () => {
  const dir = tmpDir();
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(lockPath(dir), 'garbage, no pid here\n');
  const started = Date.now();
  const lock = acquireLock(dir);
  // No grace period under flock: the file content is irrelevant, only a
  // live kernel lock matters.
  assert.ok(Date.now() - started < 2000, 'acquire must not wait on file content');
  lock.release();
});

function waitForOutput(child, needle, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    let buf = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`timed out waiting for child to print ${needle}`));
    }, timeoutMs);
    child.stdout.on('data', (d) => {
      buf += String(d);
      if (buf.includes(needle)) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`child exited early with code ${code} before printing ${needle}`));
    });
  });
}

test('F6/flock: a live holder in another process blocks acquire with E_BUSY, and SIGKILL frees it', async () => {
  const dir = tmpDir();
  const child = spawn(process.execPath, ['-e', `
    const { acquireLock } = require(${JSON.stringify(RUNLOCK)});
    acquireLock(${JSON.stringify(dir)});
    console.log('LOCKED');
    setTimeout(() => {}, 30000);
  `], { stdio: ['ignore', 'pipe', 'inherit'] });
  try {
    await waitForOutput(child, 'LOCKED');
    assert.throws(() => acquireLock(dir), /E_BUSY|已有备份任务正在执行/);
  } finally {
    child.kill('SIGKILL');
    await new Promise((resolve) => child.on('exit', resolve));
  }
  // The kernel releases the flock when the holder dies — no stale file
  // to reclaim, no pid to check.
  const lock = acquireLock(dir);
  lock.release();
});

test('F6/flock: a holder that exits without releasing frees the lock', () => {
  const dir = tmpDir();
  const r = spawnSync(process.execPath, ['-e', `
    const { acquireLock } = require(${JSON.stringify(RUNLOCK)});
    acquireLock(${JSON.stringify(dir)});
  `], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const lock = acquireLock(dir);
  lock.release();
});
