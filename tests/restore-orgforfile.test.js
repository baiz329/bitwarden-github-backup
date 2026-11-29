'use strict';

/**
 * v1.0.4: orgForFile must keep the id fragment through the whole pull /
 * restore path, and resolveTargetOrgId must not silently pick the first
 * org when two orgs slug alike.
 *
 * Regression for the v1.0.3 E2E failure: `restore --import` pulled 3 files,
 * imported the first org (A&B) fine, then refused the second org (A B)
 * with E_TARGET_NOT_EMPTY and never ran the personal file — because
 * pull() prefixes local filenames with a timestamp, so the manifest
 * lookup never matched, and the fallback dropped the id fragment, so the
 * slug-only match hit the first org.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bwb-orgforfile-data-'));
process.env.BWB_DATA_DIR = dataDir;
process.env.BWB_KEY_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'bwb-orgforfile-key-'));

const { orgForFile, resolveTargetOrgId } = require('../src/core/restore');
const { config } = require('../src/config');

const ORG_AB_ID = '4a6b495e-1111-4111-8111-111111111111'; // A&B -> idfrag 4a6b495e
const ORG_AB2_ID = '9f8e7d6c-2222-4222-8222-222222222222'; // A B -> idfrag 9f8e7d6c
const STAMP = '20261127-120000';
const FILE_AB = `vault-org-A-B-4a6b495e-${STAMP}.json`;
const FILE_AB2 = `vault-org-A-B-9f8e7d6c-${STAMP}.json`;
const FILE_PERSONAL = `vault-${STAMP}.json`;
const PULL_PREFIX = '20261128040000-';

function writeManifest() {
  fs.mkdirSync(config.repoDir, { recursive: true });
  const record = {
    files: [
      { file: `vault/${FILE_PERSONAL}`, bytes: 100, organizationId: null },
      { file: `vault/${FILE_AB}`, bytes: 100, organizationId: ORG_AB_ID },
      { file: `vault/${FILE_AB2}`, bytes: 100, organizationId: ORG_AB2_ID },
    ],
    organizations: [
      { id: ORG_AB_ID, name: 'A&B', itemCount: 2 },
      { id: ORG_AB2_ID, name: 'A B', itemCount: 2 },
    ],
  };
  fs.writeFileSync(path.join(config.repoDir, 'last-run.json'), JSON.stringify(record));
}

function removeManifest() {
  try { fs.unlinkSync(path.join(config.repoDir, 'last-run.json')); } catch { /* already gone */ }
}

test('pulled A&B file resolves to the A&B org via the manifest', () => {
  writeManifest();
  const org = orgForFile(`${PULL_PREFIX}${FILE_AB}`);
  assert.equal(org.id, ORG_AB_ID);
  assert.equal(org.name, 'A&B');
  assert.equal(org.slug, 'A-B');
  assert.equal(org.idfrag, '4a6b495e');
});

test('pulled A B file resolves to the A B org, not the first slug match', () => {
  writeManifest();
  const org = orgForFile(`${PULL_PREFIX}${FILE_AB2}`);
  assert.equal(org.id, ORG_AB2_ID);
  assert.equal(org.name, 'A B');
  assert.equal(org.slug, 'A-B');
  assert.equal(org.idfrag, '9f8e7d6c');
});

test('filename fallback keeps the id fragment when the manifest is missing', () => {
  removeManifest();
  const org = orgForFile(`${PULL_PREFIX}${FILE_AB2}`);
  assert.equal(org.id, null);
  assert.equal(org.name, null);
  assert.equal(org.slug, 'A-B');
  assert.equal(org.idfrag, '9f8e7d6c');
});

test('personal file resolves to null', () => {
  writeManifest();
  assert.equal(orgForFile(`${PULL_PREFIX}${FILE_PERSONAL}`), null);
  assert.equal(orgForFile(FILE_PERSONAL), null);
});

function fakeBw(orgs) {
  return { listOrganizations: async () => orgs };
}

test('resolveTargetOrgId matches by name when two target orgs slug alike', async () => {
  const bw = fakeBw([
    { id: 'tgt-1', name: 'A&B' },
    { id: 'tgt-2', name: 'A B' },
  ]);
  assert.equal(await resolveTargetOrgId(bw, { name: 'A B', slug: 'A-B', idfrag: '9f8e7d6c' }), 'tgt-2');
  assert.equal(await resolveTargetOrgId(bw, { name: 'A&B', slug: 'A-B', idfrag: '4a6b495e' }), 'tgt-1');
});

test('resolveTargetOrgId refuses instead of guessing when the name is unknown and the slug collides', async () => {
  const bw = fakeBw([
    { id: 'tgt-1', name: 'A&B' },
    { id: 'tgt-2', name: 'A B' },
  ]);
  await assert.rejects(
    () => resolveTargetOrgId(bw, { name: null, slug: 'A-B', idfrag: '9f8e7d6c' }),
    (err) => err.code === 'E_IMPORT_ORG_AMBIGUOUS',
  );
});

test('resolveTargetOrgId falls back to a unique slug match', async () => {
  const bw = fakeBw([{ id: 'tgt-1', name: 'A&B' }]);
  assert.equal(await resolveTargetOrgId(bw, { name: null, slug: 'A-B', idfrag: '4a6b495e' }), 'tgt-1');
});

test('resolveTargetOrgId refuses when the target has no such org', async () => {
  const bw = fakeBw([{ id: 'tgt-1', name: 'Other' }]);
  await assert.rejects(
    () => resolveTargetOrgId(bw, { name: 'A&B', slug: 'A-B', idfrag: '4a6b495e' }),
    (err) => err.code === 'E_IMPORT_ORG',
  );
});
