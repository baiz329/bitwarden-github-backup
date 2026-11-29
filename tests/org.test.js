'use strict';

/**
 * v1.0.2: organization vaults are exported per org (v1.0.1 silently skipped
 * them). These tests use the dry-run client with BWB_DRY_RUN_ORG=1, which
 * pretends the account belongs to one org ("测试组织", 2 items).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');

const ROOT = path.resolve(__dirname, '..');
const CLI = path.join(ROOT, 'src', 'cli.js');

// Isolate data/key dirs before any src module is loaded (latestFiles reads
// config.repoDir from these).
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bwb-org-data-'));
const keyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bwb-org-key-'));
process.env.BWB_DATA_DIR = dataDir;
process.env.BWB_KEY_DIR = keyDir;

const { combineFingerprints, fingerprint } = require('../src/core/fingerprint');
const { latestFiles } = require('../src/core/restore');

function tmp(name) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `bwb-org-${name}-`));
}

function bareRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '--bare', '-b', 'main', dir], { stdio: 'ignore' });
  return pathToFileURL(dir).href;
}

function writeSettings(dir, repoUrl) {
  fs.mkdirSync(dir, { recursive: true });
  const settings = {
    version: 1,
    schedule: { enabled: false, mode: 'cron', cron: '0 3 * * *', intervalMinutes: 1440 },
    repo: { url: repoUrl, branch: 'main', folder: 'vault' },
    retention: { mode: 'keep-last-n', keep: 5 },
  };
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify(settings, null, 2));
}

function runCli(args, env = {}) {
  const res = execFileSync(process.execPath, [CLI, ...args], {
    cwd: ROOT,
    env: {
      ...process.env,
      BWB_DATA_DIR: dataDir,
      BWB_KEY_DIR: keyDir,
      BWB_DRY_RUN: '1',
      BWB_DRY_RUN_ORG: '1',
      BWB_LOG_LEVEL: 'error',
      EXPORT_PASSWORD: 'export-password-for-tests-123',
      ...env,
    },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return res;
}

function listTree(repoDir) {
  return execFileSync('git', ['-C', repoDir, '-c', 'core.quotepath=false', 'ls-tree', '-r', '--name-only', 'main'], {
    encoding: 'utf8',
  }).split('\n').filter(Boolean);
}

function gitShow(repoDir, ref) {
  return execFileSync('git', ['-C', repoDir, 'show', ref], { encoding: 'utf8' });
}

test('combineFingerprints merges per-vault hashes and sums counts', () => {
  const personal = fingerprint({ items: [{ id: 'a', name: 'x' }], folders: [], collections: [] });
  const org = fingerprint({ items: [{ id: 'b', name: 'y' }], folders: [], collections: [] });
  const combined = combineFingerprints([
    { scope: 'personal', ...personal },
    { scope: 'org:o1', orgId: 'o1', orgName: '测试组织', ...org },
  ]);
  assert.equal(combined.itemCount, 2);
  assert.equal(combined.organizations.length, 1);
  assert.equal(combined.organizations[0].name, '测试组织');
  assert.equal(combined.organizations[0].itemCount, 1);

  // A change in either vault changes the combined hash.
  const changed = combineFingerprints([
    { scope: 'personal', ...fingerprint({ items: [{ id: 'a', name: 'CHANGED' }], folders: [], collections: [] }) },
    { scope: 'org:o1', orgId: 'o1', orgName: '测试组织', ...org },
  ]);
  assert.notEqual(changed.hash, combined.hash);
});

test('dry-run backup with an org exports one file per vault and records coverage', () => {
  const remote = bareRepo(path.join(tmp('remote'), 'repo.git'));
  writeSettings(dataDir, remote);

  const run = JSON.parse(runCli(['backup']));
  assert.equal(run.status, 'success');
  assert.equal(run.changed, true);
  assert.equal(run.files.length, 2, 'personal vault + one org vault');
  assert.equal(run.organizations.length, 1);
  assert.equal(run.organizations[0].itemCount, 2);
  assert.equal(run.itemCount, 5, '3 personal + 2 org items');

  const files = listTree(path.join(dataDir, 'repo'));
  const vault = files.filter((f) => f.startsWith('vault/vault-') && f.endsWith('.json'));
  assert.equal(vault.length, 2);
  assert.ok(vault.some((f) => f.includes('-org-')), `org file missing: ${vault.join(', ')}`);

  // v1.0.3, F2: the org filename carries the org-id fragment, so two orgs
  // that slug alike cannot collide. The dry-run org id is not a UUID, so
  // the fragment is the sha256 fallback (first 8 hex chars).
  const { orgIdFrag } = require('../src/lib/format');
  const frag = orgIdFrag('org-00000000-0000-0000-0000-000000000001');
  assert.ok(
    vault.some((f) => f.includes(`-org-测试组织-${frag}-`)),
    `org file lacks the id fragment ${frag}: ${vault.join(', ')}`,
  );

  const record = JSON.parse(gitShow(path.join(dataDir, 'repo'), 'main:last-run.json'));
  assert.equal(record.status, 'success');
  assert.equal(record.coverage.personalVault, true);
  assert.equal(record.coverage.attachments, 'not-backed-up');
  assert.equal(record.organizations.length, 1);
  assert.equal(record.files.length, 2);

  // Second run: no change, no new files.
  const second = JSON.parse(runCli(['backup']));
  assert.equal(second.changed, false);
  assert.equal(listTree(path.join(dataDir, 'repo')).filter((f) => f.startsWith('vault/vault-')).length, 2);

  // v1.0.3, F4: the heartbeat run's manifest still lists the full vault
  // inventory (it used to write files: [], so restore.sh could not resolve
  // org names from it at all).
  const heartbeat = JSON.parse(gitShow(path.join(dataDir, 'repo'), 'main:last-run.json'));
  assert.equal(heartbeat.changed, false);
  assert.equal(heartbeat.files.length, 2, `heartbeat manifest must list all vault files: ${JSON.stringify(heartbeat.files)}`);
  const orgEntry = heartbeat.files.find((f) => f.file.includes('-org-'));
  assert.ok(orgEntry, 'heartbeat manifest is missing the org file');
  assert.equal(orgEntry.organizationId, 'org-00000000-0000-0000-0000-000000000001');
  assert.equal(heartbeat.files.find((f) => !f.file.includes('-org-')).organizationId, null);
});

test('latestFiles returns the newest file of each vault', () => {
  const files = latestFiles({ repo: { folder: 'vault', branch: 'main' } });
  assert.equal(files.length, 2);
  assert.ok(files.some((f) => !f.includes('-org-')), 'personal file missing');
  assert.ok(files.some((f) => f.includes('-org-')), 'org file missing');
});
