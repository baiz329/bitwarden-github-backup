'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bwb-settings-'));
const keyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bwb-settings-key-'));
process.env.BWB_DATA_DIR = dataDir;
process.env.BWB_KEY_DIR = keyDir;
delete process.env.BW_PASSWORD;
delete process.env.EXPORT_PASSWORD;
delete process.env.GITHUB_TOKEN;

const settingsStore = require('../src/store/settings');
const { store } = require('../src/store/secrets');
const { config } = require('../src/config');

test('repository input is normalised and embedded credentials are stripped', () => {
  assert.deepEqual(settingsStore.normalizeRepo('owner/repo'), {
    url: 'https://github.com/owner/repo.git',
    owner: 'owner',
    name: 'repo',
  });
  const withToken = settingsStore.normalizeRepo('https://user:ghp_secret@github.com/owner/repo.git');
  assert.equal(withToken.url, 'https://github.com/owner/repo.git');
  assert.ok(!withToken.url.includes('ghp_secret'));
  // A pasted token URL must still resolve owner/name (used by the watchdog
  // and the push log); previously they came back empty.
  assert.equal(withToken.owner, 'owner');
  assert.equal(withToken.name, 'repo');
  const bareToken = settingsStore.normalizeRepo('https://token@github.com/acme/vault-backup.git');
  assert.equal(bareToken.url, 'https://github.com/acme/vault-backup.git');
  assert.equal(bareToken.owner, 'acme');
  assert.equal(bareToken.name, 'vault-backup');
});

test('plain HTTP remotes are refused', () => {
  assert.throws(
    () => settingsStore.validate({
      ...JSON.parse(JSON.stringify(settingsStore.DEFAULT_SETTINGS)),
      repo: { ...settingsStore.DEFAULT_SETTINGS.repo, url: 'http://example.com/o/r.git' },
    }),
    /E_INSECURE_REMOTE|https/,
  );
});

test('avoid window must be a valid, complete HH:MM pair', () => {
  const base = JSON.parse(JSON.stringify(settingsStore.DEFAULT_SETTINGS));
  assert.throws(
    () => settingsStore.validate({ ...base, schedule: { ...base.schedule, avoidStart: '25:00', avoidEnd: '04:00' } }),
    /HH:MM/,
  );
  assert.throws(
    () => settingsStore.validate({ ...base, schedule: { ...base.schedule, avoidStart: '23:30' } }),
    /同时填写/,
  );
  const ok = settingsStore.validate({ ...base, schedule: { ...base.schedule, avoidStart: '23:30', avoidEnd: '04:00' } });
  assert.equal(ok.schedule.avoidStart, '23:30');
});

test('export password cannot equal the master password, and weak ones are refused', () => {
  store.load();
  assert.throws(
    () => store.update({ bwPassword: 'same-secret-123456', exportPassword: 'same-secret-123456' }),
    /E_SAME_PASSWORD|不能和主密码相同/,
  );
  assert.throws(
    () => store.update({ exportPassword: 'short' }),
    /E_WEAK_EXPORT_PASSWORD|至少/,
  );
});

test('secrets are encrypted on disk and never rendered back', () => {
  store.load();
  store.update({ bwPassword: 'master-password-123456', exportPassword: 'export-password-abcdef' });

  const onDisk = fs.readFileSync(config.secretsFile, 'utf8');
  assert.ok(!onDisk.includes('master-password-123456'));
  assert.ok(!onDisk.includes('export-password-abcdef'));
  const envelope = JSON.parse(onDisk);
  assert.equal(envelope.alg, 'AES-256-GCM');
  assert.ok(envelope.iv && envelope.tag && envelope.data);

  const view = store.maskedView();
  assert.equal(view.bwPassword.configured, true);
  assert.equal(view.bwPassword.preview, '••••••••');
  assert.ok(!JSON.stringify(view).includes('master-password'));

  // A fresh store instance must decrypt the same file with the same key.
  delete require.cache[require.resolve('../src/store/secrets')];
  delete require.cache[require.resolve('../src/store/keyring')];
  const reloaded = require('../src/store/secrets').store;
  reloaded.load();
  assert.equal(reloaded.get('bwPassword'), 'master-password-123456');
});

test('file permissions are tightened to 0600 where the platform supports it', { skip: process.platform === 'win32' }, () => {
  const mode = fs.statSync(config.secretsFile).mode & 0o777;
  assert.equal(mode, 0o600);
});

test('F5: localhost lookalike remotes are rejected, real loopback is allowed', () => {
  const base = () => JSON.parse(JSON.stringify(settingsStore.DEFAULT_SETTINGS));
  const withRepo = (url) => {
    const s = base();
    s.repo.url = url;
    return s;
  };
  // Attacker hosts that the old prefix regex accepted.
  assert.throws(() => settingsStore.validate(withRepo('http://localhost.evil.example/o/r.git')), /E_INSECURE_REMOTE|https/);
  assert.throws(() => settingsStore.validate(withRepo('http://127.0.0.1.nip.io/o/r.git')), /E_INSECURE_REMOTE|https/);
  assert.throws(() => settingsStore.validate(withRepo('http://example.com/o/r.git')), /E_INSECURE_REMOTE|https/);
  // Exact loopback hosts stay usable for local test remotes.
  settingsStore.validate(withRepo('http://localhost:8080/o/r.git'));
  settingsStore.validate(withRepo('http://127.0.0.1:8080/o/r.git'));
  settingsStore.validate(withRepo('http://[::1]:8080/o/r.git'));
  settingsStore.validate(withRepo('https://github.com/o/r.git'));
});

test('F5: notification servers must be https unless loopback', () => {
  const base = () => JSON.parse(JSON.stringify(settingsStore.DEFAULT_SETTINGS));
  const withBark = (server) => {
    const s = base();
    s.notify.bark.server = server;
    return s;
  };
  assert.throws(() => settingsStore.validate(withBark('http://example.com')), /E_SETTINGS|https/);
  assert.throws(() => settingsStore.validate(withBark('http://192.168.1.10:8080')), /E_SETTINGS|https/);
  settingsStore.validate(withBark('https://api.day.app'));
  settingsStore.validate(withBark('http://localhost:8080'));
  settingsStore.validate(withBark('http://127.0.0.1:8080'));
});

test('F7: PUT /api/settings cannot change bw.cliPath; only BW_CLI_PATH can', () => {
  delete process.env.BW_CLI_PATH;
  settingsStore.reload();
  // A stored cliPath (even a hostile one) is dropped: it is no longer a
  // known settings key, so mergeDeep ignores it.
  settingsStore.save({ bw: { cliPath: '/tmp/evil-bw' } });
  assert.equal(settingsStore.resolve().settings.bw.cliPath, 'bw');
  const onDisk = JSON.parse(fs.readFileSync(config.settingsFile, 'utf8'));
  assert.equal(onDisk.bw.cliPath, undefined);

  process.env.BW_CLI_PATH = '/tmp/custom-bw';
  try {
    assert.equal(settingsStore.resolve().settings.bw.cliPath, '/tmp/custom-bw');
  } finally {
    delete process.env.BW_CLI_PATH;
  }
  settingsStore.reload();
  assert.equal(settingsStore.resolve().settings.bw.cliPath, 'bw');
});
