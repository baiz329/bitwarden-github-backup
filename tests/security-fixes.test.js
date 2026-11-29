'use strict';

/**
 * Regression tests for the v1.0.1 fixes (audit 2026-11-27, verified against
 * the official @bitwarden/cli 2026.11.1):
 *   - exportPlain must use --raw (otherwise real bw writes a plaintext file
 *     to the working directory and stdout is just "Saved ...")
 *   - verifyBackupFile / verifyPayload must accept the `ct` field
 *   - a pasted token URL must be stripped *and* keep owner/name
 *   - changing the admin password must rotate the session secret
 *   - the reverse watchdog must run from the scheduler, not only by hand
 *   - maskSecret / gitEnv must never expose secret material
 *   - decrypt-attachments must refuse --password
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');

// Isolate data/key dirs before any src module is loaded.
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bwb-secfix-data-'));
const keyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bwb-secfix-key-'));
process.env.BWB_DATA_DIR = dataDir;
process.env.BWB_KEY_DIR = keyDir;
for (const v of ['BW_PASSWORD', 'EXPORT_PASSWORD', 'GITHUB_TOKEN', 'BW_CLIENTID', 'BW_CLIENTSECRET']) {
  delete process.env[v];
}

const { BwClient } = require('../src/core/bwcli');
const { verifyBackupFile } = require('../src/core/backup');
const { verifyPayload } = require('../src/core/restore');
const { maskSecret } = require('../src/lib/format');
const { gitEnv } = require('../src/core/git');
const { normalizeRepo } = require('../src/store/settings');
const { secureRemove } = require('../src/lib/securefs');

function tmp(name) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `bwb-secfix-${name}-`));
}

test('exportPlain passes --raw so stdout is JSON and no plaintext file is written', async () => {
  const scratch = tmp('cwd');
  const fake = path.join(scratch, 'fake-bw.js');
  fs.writeFileSync(fake, `#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.writeFileSync(require('node:path').join(__dirname, 'argv.json'), JSON.stringify(args));
if (args[0] === 'export') {
  if (args.includes('--raw')) {
    process.stdout.write(JSON.stringify({ encrypted: false, items: [{ id: 'x', name: 't' }] }));
  } else {
    const target = process.cwd() + '/bitwarden_export_test.json';
    fs.writeFileSync(target, JSON.stringify({ encrypted: false, items: [] }));
    process.stdout.write('Saved ' + target);
  }
  process.exit(0);
}
process.exit(0);
`, { mode: 0o755 });
  const argvFile = path.join(scratch, 'argv.json');

  const home = tmp('home');
  const client = new BwClient({ cliPath: process.execPath, cliArgs: [fake], home });
  client.session = 'fake-session-token';

  const prev = process.cwd();
  process.chdir(scratch);
  try {
    const out = await client.exportPlain();
    assert.equal(out.encrypted, false);
    assert.equal(out.items.length, 1);
    const seenArgs = JSON.parse(fs.readFileSync(argvFile, 'utf8'));
    assert.ok(seenArgs.includes('--raw'), 'export must pass --raw');
    assert.ok(!seenArgs.includes('--output'), 'export must not take --output for the fingerprint');
    assert.deepEqual(
      fs.readdirSync(scratch).filter((f) => f.startsWith('bitwarden_export')),
      [],
      'no plaintext export file may be left in the working directory',
    );
  } finally {
    process.chdir(prev);
  }
});

test('verifyBackupFile and verifyPayload accept real password-protected exports (ct field)', () => {
  const dir = tmp('ct');
  const ctBody = Buffer.from('fake-ciphertext-payload-0123456789').toString('base64');
  const ctFile = path.join(dir, 'vault-ct.json');
  fs.writeFileSync(ctFile, JSON.stringify({
    encrypted: true, salt: 'AAAAAAAAAAAAAAAAAAAAAA==', kdfIterations: 100000, kdf: 0, ct: ctBody,
  }));
  assert.equal(verifyBackupFile(ctFile).ok, true);

  const dataFile = path.join(dir, 'vault-data.json');
  fs.writeFileSync(dataFile, JSON.stringify({
    encrypted: true, data: Buffer.from('old-style-ciphertext-payload-0123456789').toString('base64'),
  }));
  assert.equal(verifyBackupFile(dataFile).ok, true);

  const neither = path.join(dir, 'vault-neither.json');
  fs.writeFileSync(neither, JSON.stringify({ encrypted: true, salt: 'AAAAAAAAAAAAAAAAAAAAAA==', kdfIterations: 100000 }));
  assert.equal(verifyBackupFile(neither).ok, false);

  const longCt = Buffer.from('ciphertext-payload-for-restore-check-0123456789abcdef').toString('base64');
  assert.doesNotThrow(() => verifyPayload(Buffer.from(JSON.stringify({ encrypted: true, ct: longCt }))));
  assert.doesNotThrow(() => verifyPayload(Buffer.from(JSON.stringify({ encrypted: true, data: longCt }))));
  // Long enough (>= 64 bytes) to reach the ct/data check, not the size check.
  assert.throws(
    () => verifyPayload(Buffer.from(JSON.stringify({ encrypted: true, salt: 'AAAAAAAAAAAAAAAAAAAAAA==', kdfIterations: 100000 }))),
    (err) => err.code === 'E_VERIFY',
  );
});

test('a pasted token URL is stripped and still resolves owner/name', () => {
  const withToken = normalizeRepo('https://user:ghp_secret@github.com/owner/repo.git');
  assert.equal(withToken.url, 'https://github.com/owner/repo.git');
  assert.ok(!withToken.url.includes('ghp_secret'));
  assert.equal(withToken.owner, 'owner');
  assert.equal(withToken.name, 'repo');

  const bareToken = normalizeRepo('https://token@github.com/acme/vault-backup.git');
  assert.equal(bareToken.url, 'https://github.com/acme/vault-backup.git');
  assert.equal(bareToken.owner, 'acme');
  assert.equal(bareToken.name, 'vault-backup');
});

test('changing the admin password rotates the session secret', async () => {
  const { store } = require('../src/store/secrets');
  const auth = require('../src/web/auth');
  const { issueToken, verifyToken } = require('../src/lib/crypto');

  store.load();
  await auth.setup('old-admin-password-123');
  const secretBefore = store.load().data.sessionSecret;
  const token = issueToken(secretBefore, { sub: 'admin' }, 3600);
  assert.ok(verifyToken(secretBefore, token));

  await auth.changePassword('old-admin-password-123', 'new-admin-password-456');
  const secretAfter = store.load().data.sessionSecret;
  assert.notEqual(secretAfter, secretBefore, 'sessionSecret must change');
  assert.equal(verifyToken(secretAfter, token), null, 'old sessions must stop verifying');
  assert.ok(verifyToken(secretAfter, issueToken(secretAfter, { sub: 'admin' }, 3600)));
});

test('the scheduler runs the reverse watchdog automatically (hourly)', async (t) => {
  const watchdog = require('../src/core/watchdog');
  const scheduler = require('../src/scheduler');
  const calls = [];
  const orig = watchdog.reverseCheck;
  watchdog.reverseCheck = async (args) => { calls.push(args); return { ok: true }; };
  t.after(() => { watchdog.reverseCheck = orig; });

  await scheduler.maybeRunWatchdog({ watchdog: { reverseEnabled: true } });
  assert.equal(calls.length, 1, 'enabled watchdog must run from the scheduler');
  await scheduler.maybeRunWatchdog({ watchdog: { reverseEnabled: true } });
  assert.equal(calls.length, 1, 'second call within the hour is throttled');
  await scheduler.maybeRunWatchdog({ watchdog: { reverseEnabled: false } });
  assert.equal(calls.length, 1, 'disabled watchdog must not run');
});

test('maskSecret never reveals any part of a secret', () => {
  assert.equal(maskSecret('correct-horse-battery-staple'), '••••••••');
  assert.equal(maskSecret('ghp_abcdefghij1234567890'), '••••••••');
  assert.equal(maskSecret(''), '');
});

test('git token is never present in plaintext in the git child environment', () => {
  const env = gitEnv({ token: 'ghp_testtoken1234567890', repoUrl: 'https://github.com/acme/vault-backup.git' });
  assert.equal(env.GIT_CONFIG_COUNT, '1');
  assert.ok(!JSON.stringify(env).includes('ghp_testtoken1234567890'));
  assert.ok(!('GITHUB_TOKEN' in env));
});

test('secureRemove overwrites file contents before deleting', () => {
  const dir = tmp('wipe');
  const file = path.join(dir, 'secret.txt');
  const marker = 'PLAINTEXT-MARKER-1234567890';
  fs.writeFileSync(file, marker.repeat(10));

  const fsMod = require('node:fs');
  let bytesWritten = 0;
  const origWrite = fsMod.writeSync;
  fsMod.writeSync = (...a) => { const n = origWrite(...a); bytesWritten += n; return n; };
  try {
    assert.equal(secureRemove(file), true);
  } finally {
    fsMod.writeSync = origWrite;
  }
  assert.ok(bytesWritten >= marker.length * 10, 'contents must be overwritten first');
  assert.equal(fs.existsSync(file), false);

  const sub = path.join(dir, 'sub');
  fs.mkdirSync(sub);
  fs.writeFileSync(path.join(sub, 'a.txt'), marker);
  assert.equal(secureRemove(dir), true);
  assert.equal(fs.existsSync(dir), false);
});

test('decrypt-attachments refuses --password and accepts EXPORT_PASSWORD', async () => {
  const dir = tmp('dec');
  const { encryptFile } = require('../src/core/crypto-file');
  const plain = path.join(dir, 'plain.tar.gz');
  fs.writeFileSync(plain, 'fake-tar-content');
  const enc = path.join(dir, 'plain.tar.gz.enc');
  await encryptFile(plain, enc, 'export-password-for-tests-123');

  const out = path.join(dir, 'out.tar.gz');
  const baseEnv = {
    ...process.env,
    BWB_DATA_DIR: dataDir,
    BWB_KEY_DIR: keyDir,
    EXPORT_PASSWORD: 'export-password-for-tests-123',
  };
  const refused = spawnSync(process.execPath,
    [path.join(ROOT, 'src', 'cli.js'), 'decrypt-attachments', enc, out, '--password', 'export-password-for-tests-123'],
    { encoding: 'utf8', env: baseEnv });
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /已拒绝 --password/);

  const ok = spawnSync(process.execPath,
    [path.join(ROOT, 'src', 'cli.js'), 'decrypt-attachments', enc, out],
    { encoding: 'utf8', env: baseEnv });
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(fs.readFileSync(out, 'utf8'), 'fake-tar-content');
});

test('ensureServer skips `bw config server` when the profile already points at the same server', async () => {
  const scratch = tmp('ensure-server');
  const callsFile = path.join(scratch, 'calls.json');
  const urlFile = path.join(scratch, 'server-url.txt');
  const fake = path.join(scratch, 'fake-bw.js');
  fs.writeFileSync(fake, `#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const args = process.argv.slice(2);
const calls = JSON.parse(fs.readFileSync(${JSON.stringify(callsFile)}, 'utf8'));
calls.push(args);
fs.writeFileSync(${JSON.stringify(callsFile)}, JSON.stringify(calls));
if (args[0] === 'status') {
  const url = fs.readFileSync(${JSON.stringify(urlFile)}, 'utf8').trim();
  process.stdout.write(JSON.stringify({ serverUrl: url, status: 'locked', userEmail: 'u@example.com' }));
  process.exit(0);
}
process.exit(0);
`, { mode: 0o755 });

  // Case 1: same URL (trailing-slash difference only) -> config server must NOT run.
  fs.writeFileSync(callsFile, '[]');
  fs.writeFileSync(urlFile, 'https://vw.local:18080');
  const home1 = tmp('home1');
  const client1 = new BwClient({ cliPath: process.execPath, cliArgs: [fake], home: home1, serverUrl: 'https://vw.local:18080/' });
  await client1.ensureServer();
  const calls1 = JSON.parse(fs.readFileSync(callsFile, 'utf8'));
  assert.deepEqual(calls1.map((c) => c[0]), ['status'],
    'config server must be skipped when the URL already matches (bw refuses it while logged in)');

  // Case 2: different URL -> config server MUST run with the new URL.
  fs.writeFileSync(callsFile, '[]');
  fs.writeFileSync(urlFile, 'https://vw.local:18080');
  const home2 = tmp('home2');
  const client2 = new BwClient({ cliPath: process.execPath, cliArgs: [fake], home: home2, serverUrl: 'https://other.example:8443' });
  await client2.ensureServer();
  const calls2 = JSON.parse(fs.readFileSync(callsFile, 'utf8'));
  assert.ok(calls2.some((c) => c[0] === 'config' && c[1] === 'server' && c[2] === 'https://other.example:8443'),
    'config server must run when the URL differs');
});

test('baseEnv forwards NODE_EXTRA_CA_CERTS to bw children (private-CA Vaultwarden)', () => {
  const prev = process.env.NODE_EXTRA_CA_CERTS;
  try {
    process.env.NODE_EXTRA_CA_CERTS = '/tls/ca.pem';
    const client = new BwClient({ home: tmp('home-ca') });
    assert.equal(client.baseEnv().NODE_EXTRA_CA_CERTS, '/tls/ca.pem');
    delete process.env.NODE_EXTRA_CA_CERTS;
    assert.equal('NODE_EXTRA_CA_CERTS' in client.baseEnv(), false);
  } finally {
    if (prev === undefined) delete process.env.NODE_EXTRA_CA_CERTS;
    else process.env.NODE_EXTRA_CA_CERTS = prev;
  }
});
