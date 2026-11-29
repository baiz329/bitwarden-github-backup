'use strict';

/**
 * v1.0.3: retention is per vault (F1) and org filenames carry an id
 * fragment (F2).
 *
 * F1: the old applyRetention fed every vault file into one pool, so with
 * keep-last-n=30 a personal vault plus one org only kept 15 runs, and with
 * keep=1 a no-change heartbeat run deleted the previous run's org file.
 * Each vault now gets its own quota.
 *
 * F2: org names that slug alike ("A&B" and "A B" both slug to "A-B", and
 * Bitwarden even allows two orgs with the same name) used to overwrite each
 * other in the same run. Filenames now carry the first 8 hex chars of the
 * org id, and a same-run collision is a hard error.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bwb-v103-data-'));
const keyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bwb-v103-key-'));
process.env.BWB_DATA_DIR = dataDir;
process.env.BWB_KEY_DIR = keyDir;

const { applyRetention, buildVaultFileNames, vaultGroupKey } = require('../src/core/backup');
const { orgIdFrag, orgSlug, parseOrgFileName } = require('../src/lib/format');

const repoVault = path.join(dataDir, 'repo', 'vault');

function writeVaultFile(name) {
  fs.mkdirSync(repoVault, { recursive: true });
  fs.writeFileSync(path.join(repoVault, name), '{"encrypted":true,"data":"x"}');
}

function stamp(offsetDays) {
  const d = new Date(Date.now() - offsetDays * 86400000);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-030000`;
}

function listVaultFiles() {
  return fs.readdirSync(repoVault).sort();
}

const SETTINGS = (mode, keep) => ({ repo: { folder: 'vault' }, retention: { mode, keep } });

test('F1: keep-last-n gives each vault its own quota', () => {
  // 20 personal + 20 org files, keep=30: the old pooled code kept 30
  // total; per-vault retention keeps all 40.
  for (let i = 0; i < 20; i++) {
    writeVaultFile(`vault-${stamp(i)}.json`);
    writeVaultFile(`vault-org-Team-abcdef01-${stamp(i)}.json`);
  }
  const res = applyRetention(SETTINGS('keep-last-n', 30));
  assert.equal(res.deleted, 0);
  assert.equal(res.kept, 40);
  assert.deepEqual(res.keptByVault, { personal: 20, 'org:Team:abcdef01': 20 });
  assert.equal(listVaultFiles().length, 40);
});

test('F1: keep=1 keeps the newest file of EVERY vault, not just one', () => {
  // Two runs per vault; keep=1 must keep the newest personal AND the
  // newest org file (the old code kept one file overall, and a heartbeat
  // run could delete the previous run's org file).
  for (const f of listVaultFiles()) fs.unlinkSync(path.join(repoVault, f));
  writeVaultFile(`vault-${stamp(2)}.json`);
  writeVaultFile(`vault-${stamp(1)}.json`);
  writeVaultFile(`vault-org-Team-abcdef01-${stamp(2)}.json`);
  writeVaultFile(`vault-org-Team-abcdef01-${stamp(1)}.json`);
  const res = applyRetention(SETTINGS('keep-last-n', 1));
  assert.equal(res.deleted, 2);
  assert.equal(res.kept, 2);
  assert.deepEqual(res.keptByVault, { personal: 1, 'org:Team:abcdef01': 1 });
  const kept = listVaultFiles();
  assert.ok(kept.some((f) => f === `vault-${stamp(1)}.json`), kept.join(','));
  assert.ok(kept.some((f) => f === `vault-org-Team-abcdef01-${stamp(1)}.json`), kept.join(','));
});

test('F1: tiered keeps one file per bucket PER vault', () => {
  // Same week bucket and same month bucket in both vaults: the old pooled
  // code kept one vault's file per bucket (whichever readdir returned
  // first); per-vault retention keeps both.
  for (const f of listVaultFiles()) fs.unlinkSync(path.join(repoVault, f));
  writeVaultFile(`vault-${stamp(10)}.json`);
  writeVaultFile(`vault-${stamp(40)}.json`);
  writeVaultFile(`vault-org-Team-abcdef01-${stamp(10)}.json`);
  writeVaultFile(`vault-org-Team-abcdef01-${stamp(40)}.json`);
  const res = applyRetention(SETTINGS('tiered', 30));
  assert.equal(res.deleted, 0, 'each vault keeps its own weekly/monthly representative');
  assert.deepEqual(res.keptByVault, { personal: 2, 'org:Team:abcdef01': 2 });
});

test('F1: legacy v1.0.2 filenames (slug only) still group per org', () => {
  for (const f of listVaultFiles()) fs.unlinkSync(path.join(repoVault, f));
  writeVaultFile(`vault-${stamp(1)}.json`);
  writeVaultFile(`vault-org-Team-${stamp(1)}.json`);
  const res = applyRetention(SETTINGS('keep-last-n', 1));
  assert.equal(res.kept, 2);
  assert.deepEqual(res.keptByVault, { personal: 1, 'org:Team': 1 });
  assert.equal(vaultGroupKey('vault-org-Team-20261101-030000.json'), 'org:Team');
  assert.equal(vaultGroupKey('vault-20261101-030000.json'), 'personal');
});

test('F2: orgIdFrag is the UUID head, sha256 fallback otherwise', () => {
  assert.equal(orgIdFrag('d2ed524b-1111-2222-3333-444455556666'), 'd2ed524b');
  assert.equal(orgIdFrag('D2ED524B-1111-2222-3333-444455556666'), 'd2ed524b');
  const fallback = orgIdFrag('org-00000000-0000-0000-0000-000000000001');
  assert.match(fallback, /^[0-9a-f]{8}$/);
  assert.equal(fallback, crypto.createHash('sha256').update('org-00000000-0000-0000-0000-000000000001').digest('hex').slice(0, 8));
  assert.equal(orgIdFrag('org-00000000-0000-0000-0000-000000000001'), orgIdFrag('org-00000000-0000-0000-0000-000000000001'));
  assert.equal(orgIdFrag(''), '00000000');
});

test('F2: colliding slugs get different filenames', () => {
  const orgs = [
    { org: { id: '11111111-1111-1111-1111-111111111111', name: 'A&B' } },
    { org: { id: '22222222-2222-2222-2222-222222222222', name: 'A B' } },
  ];
  assert.equal(orgSlug('A&B'), 'A-B');
  assert.equal(orgSlug('A B'), 'A-B');
  const files = buildVaultFileNames('vault', orgs, '20261128-010000');
  assert.equal(files.length, 3); // personal + 2 orgs
  assert.equal(files[1].fileName, 'vault-org-A-B-11111111-20261128-010000.json');
  assert.equal(files[2].fileName, 'vault-org-A-B-22222222-20261128-010000.json');
  assert.notEqual(files[1].fileName, files[2].fileName);

  // Same name AND same id in one run is a real collision: refuse loudly.
  assert.throws(
    () => buildVaultFileNames('vault', [
      { org: { id: '11111111-1111-1111-1111-111111111111', name: 'Team' } },
      { org: { id: '11111111-1111-1111-1111-111111111111', name: 'Team' } },
    ], '20261128-010000'),
    /E_EXPORT_NAME_COLLISION|导出文件名冲突/,
  );
});

test('F2: parseOrgFileName reads new and legacy names', () => {
  assert.deepEqual(
    parseOrgFileName('vault-org-A-B-11111111-20261128-010000.json'),
    { slug: 'A-B', idfrag: '11111111', stamp: '20261128-010000' },
  );
  assert.deepEqual(
    parseOrgFileName('vault-org-E2E组织-20261127-150000.json'),
    { slug: 'E2E组织', idfrag: null, stamp: '20261127-150000' },
  );
  assert.equal(parseOrgFileName('vault-20261128-010000.json'), null);
  assert.equal(parseOrgFileName('vault-org-Team-abcdef12-20261128-010000.json').slug, 'Team');
});
