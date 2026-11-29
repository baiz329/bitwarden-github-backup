'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');

const ROOT = path.resolve(__dirname, '..');
const CLI = path.join(ROOT, 'src', 'cli.js');

function tmp(name) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `bwb-${name}-`));
}

function bareRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '--bare', '-b', 'main', dir], { stdio: 'ignore' });
  return pathToFileURL(dir).href;
}

function writeSettings(dataDir, repoUrl, extra = {}) {
  fs.mkdirSync(dataDir, { recursive: true });
  const settings = {
    version: 1,
    schedule: { enabled: false, mode: 'cron', cron: '0 3 * * *', intervalMinutes: 1440 },
    repo: { url: repoUrl, branch: 'main', folder: 'vault' },
    retention: { mode: 'keep-last-n', keep: 5 },
    ...extra,
  };
  fs.writeFileSync(path.join(dataDir, 'settings.json'), JSON.stringify(settings, null, 2));
}

function runCli(args, { dataDir, keyDir, env = {} }) {
  const res = execFileSync(process.execPath, [CLI, ...args], {
    cwd: ROOT,
    env: {
      ...process.env,
      BWB_DATA_DIR: dataDir,
      BWB_KEY_DIR: keyDir,
      BWB_DRY_RUN: '1',
      BWB_LOG_LEVEL: 'error',
      EXPORT_PASSWORD: 'export-password-for-tests-123',
      ...env,
    },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return res;
}

function runCliAllowFail(args, opts) {
  try {
    return { code: 0, stdout: runCli(args, opts), stderr: '' };
  } catch (err) {
    return { code: err.status ?? 1, stdout: String(err.stdout || ''), stderr: String(err.stderr || '') };
  }
}

function gitShow(repoDir, ref) {
  return execFileSync('git', ['-C', repoDir, 'show', ref], { encoding: 'utf8' });
}

function listTree(repoDir) {
  return execFileSync('git', ['-C', repoDir, 'ls-tree', '-r', '--name-only', 'main'], {
    encoding: 'utf8',
  }).split('\n').filter(Boolean);
}

test('dry-run backup pushes an encrypted export, then only a heartbeat', () => {
  const dataDir = tmp('data');
  const keyDir = tmp('key');
  const remote = bareRepo(path.join(tmp('remote'), 'repo.git'));
  writeSettings(dataDir, remote);

  const first = JSON.parse(runCli(['backup'], { dataDir, keyDir }));
  assert.equal(first.status, 'success');
  assert.equal(first.changed, true);
  assert.ok(first.itemCount > 0);

  const files = listTree(dataDir + '/repo');
  assert.ok(files.includes('last-run.json'));
  const vault = files.filter((f) => f.startsWith('vault/vault-') && f.endsWith('.json'));
  assert.equal(vault.length, 1);

  const record = JSON.parse(gitShow(dataDir + '/repo', 'main:last-run.json'));
  assert.equal(record.status, 'success');
  assert.equal(record.schema, 1);

  const second = JSON.parse(runCli(['backup'], { dataDir, keyDir }));
  assert.equal(second.status, 'success');
  assert.equal(second.changed, false);
  assert.equal(listTree(dataDir + '/repo').filter((f) => f.startsWith('vault/vault-')).length, 1);

  const third = JSON.parse(runCli(['backup'], { dataDir, keyDir, env: { BWB_DRY_RUN_CHANGE: '1' } }));
  assert.equal(third.changed, true);
  assert.equal(listTree(dataDir + '/repo').filter((f) => f.startsWith('vault/vault-')).length, 2);
});

test('a failed push keeps the encrypted file and a later run does not lose it', () => {
  const dataDir = tmp('data-loss');
  const keyDir = tmp('key');
  const broken = pathToFileURL(path.join(tmp('broken'), 'missing.git')).href;
  writeSettings(dataDir, broken);

  const failed = runCliAllowFail(['backup'], { dataDir, keyDir });
  assert.equal(failed.code, 1);
  assert.match(failed.stdout + failed.stderr, /E_GIT|失败/);

  const staged = fs.readdirSync(path.join(dataDir, 'staging')).filter((f) => f.endsWith('.json'));
  assert.equal(staged.length, 1, 'the encrypted export must stay in staging');

  const localRecord = JSON.parse(fs.readFileSync(path.join(dataDir, 'repo', 'last-run.json'), 'utf8'));
  assert.equal(localRecord.status, 'failed');

  // Point at a working repository; the next run must push the backlog.
  const remote = bareRepo(path.join(tmp('remote'), 'repo.git'));
  writeSettings(dataDir, remote);
  const retry = JSON.parse(runCli(['backup'], { dataDir, keyDir }));
  assert.equal(retry.status, 'success');

  const vault = listTree(path.join(dataDir, 'repo')).filter((f) => f.startsWith('vault/vault-'));
  assert.ok(vault.length >= 1);
  assert.equal(fs.readdirSync(path.join(dataDir, 'staging')).filter((f) => f.endsWith('.json')).length, 0);
});

test('losing the local clone forces a fresh export instead of silently skipping', () => {
  const dataDir = tmp('relost');
  const keyDir = tmp('key');
  const remote = bareRepo(path.join(tmp('remote'), 'repo.git'));
  writeSettings(dataDir, remote);
  const first = JSON.parse(runCli(['backup'], { dataDir, keyDir }));
  assert.equal(first.changed, true);

  // Simulate a wiped data volume: clone gone, fingerprint still present.
  fs.rmSync(path.join(dataDir, 'repo'), { recursive: true, force: true });
  const second = JSON.parse(runCli(['backup'], { dataDir, keyDir }));
  assert.equal(second.status, 'success');
  assert.equal(second.changed, true, 'a missing local vault copy must trigger a push');
  assert.ok(listTree(path.join(dataDir, 'repo')).some((f) => f.startsWith('vault/vault-')));
});

test('attachments are downloaded, archived and encrypted with the export password', () => {
  const dataDir = tmp('attach');
  const keyDir = tmp('key');
  const remote = bareRepo(path.join(tmp('remote'), 'repo.git'));
  writeSettings(dataDir, remote, { export: { filePrefix: 'vault', attachments: true } });

  const run = JSON.parse(runCli(['backup'], { dataDir, keyDir }));
  assert.equal(run.status, 'success');

  const files = listTree(path.join(dataDir, 'repo'));
  const archive = files.find((f) => f.startsWith('vault/attachments/') && f.endsWith('.tar.gz.enc'));
  assert.ok(archive, `attachment archive missing: ${files.join(', ')}`);

  const local = path.join(dataDir, 'repo', archive);
  const verified = JSON.parse(runCli(['verify', local], { dataDir, keyDir }));
  assert.equal(verified.ok, true);

  const out = path.join(tmp('attach-out'), 'attachments.tar.gz');
  runCli(['decrypt-attachments', local, out], { dataDir, keyDir });
  const listing = execFileSync('tar', ['-tzf', path.basename(out)], {
    cwd: path.dirname(out), encoding: 'utf8',
  });
  assert.match(listing, /notes\.txt/);
});

test('restore lists versions and pulls a verifiable encrypted file', () => {
  const dataDir = tmp('restore');
  const keyDir = tmp('key');
  const remote = bareRepo(path.join(tmp('remote'), 'repo.git'));
  writeSettings(dataDir, remote);
  runCli(['backup'], { dataDir, keyDir });

  const listing = runCli(['restore', '--list'], { dataDir, keyDir });
  assert.match(listing, /vault\/vault-\d{8}-\d{6}\.json/);

  const file = listTree(path.join(dataDir, 'repo'))
    .find((f) => f.startsWith('vault/vault-') && f.endsWith('.json'));
  const out = tmp('pulled');
  const pulled = runCli(['restore', '--file', file, '--out', out], { dataDir, keyDir });
  assert.match(pulled, /已拉取/);

  const written = fs.readdirSync(out);
  assert.equal(written.length, 1);
  const payload = JSON.parse(fs.readFileSync(path.join(out, written[0]), 'utf8'));
  assert.equal(payload.encrypted, true);
  assert.ok(payload.data);
});

test('restore --import uses the dry-run client and does not need a real vault', () => {
  const dataDir = tmp('import');
  const keyDir = tmp('key');
  const remote = bareRepo(path.join(tmp('remote'), 'repo.git'));
  writeSettings(dataDir, remote);
  runCli(['backup'], { dataDir, keyDir });

  const out = tmp('pulled-import');
  const result = runCli(['restore', '--out', out, '--import'], { dataDir, keyDir });
  assert.match(result, /dry-run: 已模拟导入/);
});

test('the same value for master and export password is refused', () => {
  const dataDir = tmp('samepw');
  const keyDir = tmp('key');
  const remote = bareRepo(path.join(tmp('remote'), 'repo.git'));
  writeSettings(dataDir, remote);

  const result = runCliAllowFail(['backup'], {
    dataDir,
    keyDir,
    env: { BW_PASSWORD: 'same-password-123', EXPORT_PASSWORD: 'same-password-123' },
  });
  assert.equal(result.code, 1);
  assert.match(result.stdout + result.stderr, /E_SAME_PASSWORD|不能和主密码相同/);
});

test('a corrupt credentials file stops the app instead of reopening setup', () => {
  const dataDir = tmp('corrupt');
  const keyDir = tmp('key');
  const remote = bareRepo(path.join(tmp('remote'), 'repo.git'));
  writeSettings(dataDir, remote);
  runCli(['backup'], { dataDir, keyDir });

  const secretsFile = path.join(dataDir, 'secrets.enc');
  fs.writeFileSync(secretsFile, '{"iv": "AAAA", truncated');

  const result = runCliAllowFail(['backup'], { dataDir, keyDir });
  assert.equal(result.code, 1);
  assert.match(result.stdout + result.stderr, /E_SECRETS_CORRUPT|损坏/);
  // The original bytes must stay in place for recovery.
  assert.match(fs.readFileSync(secretsFile, 'utf8'), /truncated/);
});

test('a missing master key never silently regenerates and bricks the store', () => {
  const dataDir = tmp('nokey');
  const keyDir = tmp('key');
  const remote = bareRepo(path.join(tmp('remote'), 'repo.git'));
  writeSettings(dataDir, remote);
  runCli(['backup'], { dataDir, keyDir });

  const keyFile = path.join(keyDir, 'master.key');
  assert.ok(fs.existsSync(keyFile));
  fs.rmSync(keyFile);

  const result = runCliAllowFail(['backup'], { dataDir, keyDir });
  assert.equal(result.code, 1);
  assert.match(result.stdout + result.stderr, /E_KEY_MISSING|主密钥/);
  assert.equal(fs.existsSync(keyFile), false, 'no new key may be created while secrets.enc exists');
});
