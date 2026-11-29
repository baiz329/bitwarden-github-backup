'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const ADMIN = 'admin-password-for-tests';

function tmp(name) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `bwb-web-${name}-`));
}

async function waitFor(url, timeoutMs = 60000) {
  // 60 s, not 30 s: on a 1-vCPU container running the whole suite the
  // server child can take well over 30 s to answer its first /healthz
  // (observed 2026-11-27 on OCI2: the previous web test alone took 33 s).
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.ok) return true;
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`server did not start: ${url}`);
}

test('web UI: auth, CSRF, cookie flags and download allowlist', async (t) => {
  const dataDir = tmp('data');
  const keyDir = tmp('key');
  const port = 18000 + Math.floor(Math.random() * 1000);
  const base = `http://127.0.0.1:${port}`;

  const child = spawn(process.execPath, [path.join(ROOT, 'src', 'index.js')], {
    cwd: ROOT,
    env: {
      ...process.env,
      BWB_DATA_DIR: dataDir,
      BWB_KEY_DIR: keyDir,
      BWB_DRY_RUN: '1',
      BWB_ADMIN_PASSWORD: ADMIN,
      BWB_PORT: String(port),
      BWB_HOST: '127.0.0.1',
      BWB_LOG_LEVEL: 'error',
    },
    stdio: 'ignore',
  });
  t.after(() => { try { child.kill('SIGTERM'); } catch { /* ignore */ } });

  await waitFor(`${base}/healthz`);

  // Unauthenticated API is closed.
  let res = await fetch(`${base}/api/status`);
  assert.equal(res.status, 401);

  // Pages redirect to the login form.
  res = await fetch(`${base}/`, { redirect: 'manual' });
  assert.equal(res.status, 303);
  assert.equal(res.headers.get('location'), '/login');

  // Login requires the CSRF header and a JSON body.
  res = await fetch(`${base}/api/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: ADMIN }),
  });
  assert.equal(res.status, 403);

  res = await fetch(`${base}/api/login`, {
    method: 'POST',
    headers: { 'content-type': 'text/plain', 'x-requested-with': 'bwb' },
    body: JSON.stringify({ password: ADMIN }),
  });
  assert.equal(res.status, 415);

  // Wrong password is rejected, right password returns a hardened cookie.
  res = await fetch(`${base}/api/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-requested-with': 'bwb' },
    body: JSON.stringify({ password: 'wrong-password-123' }),
  });
  assert.equal(res.status, 400);

  res = await fetch(`${base}/api/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-requested-with': 'bwb' },
    body: JSON.stringify({ password: ADMIN }),
  });
  assert.equal(res.status, 200);
  const cookie = (res.headers.getSetCookie?.() || [res.headers.get('set-cookie')])[0];
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Strict/);
  const session = cookie.split(';')[0];

  res = await fetch(`${base}/api/status`, { headers: { cookie: session } });
  assert.equal(res.status, 200);
  const status = await res.json();
  assert.equal(status.app.dryRun, true);
  assert.equal(status.schedule.enabled, true);

  // Mutating calls need the explicit CSRF header.
  res = await fetch(`${base}/api/backup`, { method: 'POST', headers: { cookie: session } });
  assert.equal(res.status, 403);

  res = await fetch(`${base}/api/backup`, {
    method: 'POST',
    headers: { cookie: session, 'x-requested-with': 'bwb' },
  });
  assert.equal(res.status, 202);

  // Path traversal and .git access are refused.
  for (const evil of ['.git/config', '../secrets.enc', 'vault/../../secrets.enc']) {
    res = await fetch(`${base}/api/download?path=${encodeURIComponent(evil)}`, {
      headers: { cookie: session },
    });
    assert.equal(res.status, 400, `expected 400 for ${evil}`);
  }

  // Secrets never leave the server, not even partially.
  res = await fetch(`${base}/api/settings`, { headers: { cookie: session } });
  const payload = await res.json();
  const secretsText = JSON.stringify(payload.secrets);
  assert.ok(!secretsText.includes('scrypt$'), 'password hash must never leave the server');
  assert.ok(!secretsText.includes('sessionSecret'), 'session secret must never leave the server');
  for (const field of Object.values(payload.secrets)) {
    if (field && typeof field === 'object' && field.preview) assert.equal(field.preview, '••••••••');
  }

  // Export password must be typed twice when it is set through the API.
  res = await fetch(`${base}/api/settings`, {
    method: 'PUT',
    headers: { cookie: session, 'x-requested-with': 'bwb', 'content-type': 'application/json' },
    body: JSON.stringify({ settings: {}, secrets: { exportPassword: 'export-password-1', exportPasswordConfirm: 'export-password-2' } }),
  });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).code, 'E_CONFIRM');

  // Password change requires the current password and rotates the session.
  res = await fetch(`${base}/api/password`, {
    method: 'PUT',
    headers: { cookie: session, 'x-requested-with': 'bwb', 'content-type': 'application/json' },
    body: JSON.stringify({ current: 'not-the-password', next: 'another-password-123' }),
  });
  assert.equal(res.status, 400);

  res = await fetch(`${base}/api/password`, {
    method: 'PUT',
    headers: { cookie: session, 'x-requested-with': 'bwb', 'content-type': 'application/json' },
    body: JSON.stringify({ current: ADMIN, next: 'another-password-123' }),
  });
  assert.equal(res.status, 200);
});

test('a second install cannot claim an already initialised admin password', async (t) => {
  const dataDir = tmp('data2');
  const keyDir = tmp('key2');
  const port = 19000 + Math.floor(Math.random() * 800);
  const base = `http://127.0.0.1:${port}`;

  const child = spawn(process.execPath, [path.join(ROOT, 'src', 'index.js')], {
    cwd: ROOT,
    env: {
      ...process.env,
      BWB_DATA_DIR: dataDir,
      BWB_KEY_DIR: keyDir,
      BWB_DRY_RUN: '1',
      BWB_ADMIN_PASSWORD: ADMIN,
      BWB_PORT: String(port),
      BWB_LOG_LEVEL: 'error',
    },
    stdio: 'ignore',
  });
  t.after(() => { try { child.kill('SIGTERM'); } catch { /* ignore */ } });
  await waitFor(`${base}/healthz`);

  const res = await fetch(`${base}/api/setup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-requested-with': 'bwb' },
    body: JSON.stringify({ password: 'attacker-password-123' }),
  });
  assert.equal(res.status, 400);
  const body = await res.json();
  assert.equal(body.code, 'E_ALREADY_INIT');
});

function startServer(t, extraEnv) {
  const dataDir = tmp(`web-${Math.random().toString(36).slice(2, 8)}`);
  const keyDir = tmp(`key-${Math.random().toString(36).slice(2, 8)}`);
  const port = 18000 + Math.floor(Math.random() * 1500);
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [path.join(ROOT, 'src', 'index.js')], {
    cwd: ROOT,
    env: {
      ...process.env,
      BWB_DATA_DIR: dataDir,
      BWB_KEY_DIR: keyDir,
      BWB_DRY_RUN: '1',
      BWB_PORT: String(port),
      BWB_HOST: '127.0.0.1',
      BWB_LOG_LEVEL: 'error',
      ...extraEnv,
    },
    stdio: 'ignore',
  });
  t.after(() => { try { child.kill('SIGTERM'); } catch { /* ignore */ } });
  return { base, child };
}

test('readJson errors carry real codes, and a JSON null body is not a 500', async (t) => {
  const { base } = startServer(t, { BWB_ADMIN_PASSWORD: ADMIN });
  await waitFor(`${base}/healthz`);
  const headers = { 'x-requested-with': 'bwb' };

  // Wrong content type -> 415 with a real code, not E_INTERNAL.
  let res = await fetch(`${base}/api/login`, {
    method: 'POST',
    headers: { ...headers, 'content-type': 'text/plain' },
    body: 'password=x',
  });
  assert.equal(res.status, 415);
  assert.equal((await res.json()).code, 'E_WRONG_CONTENT_TYPE');

  // Oversized body -> 413 with a real code.
  res = await fetch(`${base}/api/login`, {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify({ password: 'x'.repeat(70 * 1024) }),
  });
  assert.equal(res.status, 413);
  assert.equal((await res.json()).code, 'E_BODY_TOO_LARGE');

  // JSON null is valid JSON but not an object: treated as an empty body,
  // so login fails with a plain 400 (bad password), never a 500.
  res = await fetch(`${base}/api/login`, {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json' },
    body: 'null',
  });
  assert.equal(res.status, 400);
  assert.notEqual((await res.json()).code, 'E_INTERNAL');

  // Malformed JSON -> 400 with a real code.
  res = await fetch(`${base}/api/login`, {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json' },
    body: '{not json',
  });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).code, 'E_BAD_JSON');
});

test('login lockout keys on the last X-Forwarded-For hop, not the spoofable first', async (t) => {
  const { base } = startServer(t, { BWB_ADMIN_PASSWORD: ADMIN, BWB_TRUST_PROXY: '1', BWB_TRUST_PROXY_HOPS: '1' });
  await waitFor(`${base}/healthz`);
  const login = (xff) => fetch(`${base}/api/login`, {
    method: 'POST',
    headers: {
      'x-requested-with': 'bwb',
      'content-type': 'application/json',
      'x-forwarded-for': xff,
    },
    body: JSON.stringify({ password: 'wrong-password' }),
  });

  // Five failures from the same last hop (5.6.7.8), first segment spoofed.
  for (let i = 0; i < 5; i += 1) {
    const res = await login('9.9.9.9, 5.6.7.8');
    assert.equal(res.status, 400, `attempt ${i + 1} must be a plain bad-password 400`);
  }
  // Sixth attempt with a DIFFERENT spoofed first segment but the same last
  // hop is still locked: the lock follows the proxy-seen address.
  let res = await login('1.1.1.1, 5.6.7.8');
  assert.equal(res.status, 429);
  assert.equal((await res.json()).code, 'E_LOCKED');

  // A different last hop is a different client: not locked.
  res = await login('1.1.1.1, 6.6.6.6');
  assert.equal(res.status, 400);
  assert.equal((await res.json()).code, 'E_BAD_PASSWORD');
});

test('concurrent /api/setup calls: exactly one wins', async (t) => {
  const { base } = startServer(t, {}); // no admin password yet
  await waitFor(`${base}/healthz`);
  const setup = () => fetch(`${base}/api/setup`, {
    method: 'POST',
    headers: { 'x-requested-with': 'bwb', 'content-type': 'application/json' },
    body: JSON.stringify({ password: 'first-admin-password-123' }),
  });
  const [a, b] = await Promise.all([setup(), setup()]);
  const statuses = [a.status, b.status].sort();
  assert.deepEqual(statuses, [200, 400], 'one setup must win, the other must lose');
  const loser = a.status === 400 ? a : b;
  assert.equal((await loser.json()).code, 'E_ALREADY_INIT');
});
