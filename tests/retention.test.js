'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { selectDeletions, parseTimestamp, isoWeekKey } = require('../src/core/retention');

const NOW = new Date(2026, 10, 27, 12, 0, 0);

function file(offsetDays, hour = 3, minute = 0) {
  const d = new Date(NOW.getTime() - offsetDays * 86400000);
  d.setHours(hour, minute, 0, 0);
  const stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}-${String(d.getHours()).padStart(2, '0')}${String(d.getMinutes()).padStart(2, '0')}00`;
  return { path: `vault/vault-${stamp}.json`, date: d };
}

test('keep-last-n keeps the newest N files', () => {
  const files = Array.from({ length: 35 }, (_, i) => file(i));
  const deletions = selectDeletions(files, { mode: 'keep-last-n', keep: 30, now: NOW });
  assert.equal(deletions.length, 5);
  const kept = files.map((f) => f.path).filter((p) => !deletions.includes(p));
  assert.equal(kept.length, 30);
  assert.ok(kept.includes(files[0].path));
});

test('keep-last-n with keep=1 keeps exactly the newest file', () => {
  const files = [file(9), file(1)];
  const deletions = selectDeletions(files, { mode: 'keep-last-n', keep: 1, now: NOW });
  assert.deepEqual(deletions, [files[0].path]);
});

test('files written in the last hour are never deleted', () => {
  const a = { path: 'vault/vault-20261127-115500.json', date: new Date(2026, 10, 27, 11, 55, 0) };
  const b = { path: 'vault/vault-20261127-115000.json', date: new Date(2026, 10, 27, 11, 50, 0) };
  const deletions = selectDeletions([a, b], { mode: 'keep-last-n', keep: 1, now: NOW });
  assert.deepEqual(deletions, []);
});

test('keep-all never deletes', () => {
  const files = Array.from({ length: 50 }, (_, i) => file(i * 3));
  assert.deepEqual(selectDeletions(files, { mode: 'keep-all', now: NOW }), []);
});

test('tiered keeps everything from the last week', () => {
  const files = Array.from({ length: 7 }, (_, i) => file(i));
  assert.deepEqual(selectDeletions(files, { mode: 'tiered', now: NOW }), []);
});

test('tiered keeps one file per week beyond 7 days', () => {
  const older = file(10, 3);
  const sameWeekNewer = file(10, 15);
  const deletions = selectDeletions([older, sameWeekNewer], { mode: 'tiered', now: NOW });
  assert.deepEqual(deletions, [older.path]);
  assert.equal(isoWeekKey(older.date), isoWeekKey(sameWeekNewer.date));
});

test('tiered keeps one file per month beyond 8 weeks', () => {
  const older = file(100, 3);
  const newer = file(100, 15);
  const deletions = selectDeletions([older, newer], { mode: 'tiered', now: NOW });
  assert.deepEqual(deletions, [older.path]);
});

test('tiered drops anything older than ~14 months but keeps the newest', () => {
  const ancient = file(500);
  const newerAncient = file(480);
  const deletions = selectDeletions([ancient, newerAncient], { mode: 'tiered', now: NOW });
  assert.deepEqual(deletions, [ancient.path]);
  // A single remaining backup is never deleted, however old it is.
  assert.deepEqual(selectDeletions([ancient], { mode: 'tiered', now: NOW }), []);
});

test('files without a parsable timestamp are ignored', () => {
  const files = ['vault/custom-name.json', file(1)];
  assert.deepEqual(selectDeletions(files, { mode: 'keep-last-n', keep: 1, now: NOW }), []);
});

test('parseTimestamp extracts local time', () => {
  const date = parseTimestamp('vault/vault-20261127-030012.json');
  assert.equal(date.getFullYear(), 2026);
  assert.equal(date.getMonth(), 10);
  assert.equal(date.getDate(), 27);
  assert.equal(date.getHours(), 3);
  assert.equal(date.getSeconds(), 12);
  assert.equal(parseTimestamp('last-run.json'), null);
});

test('attachment archives are matched too', () => {
  assert.ok(parseTimestamp('vault/vault-attachments-20261127-030012.tar.gz.enc'));
});

test('applyRetention counts kept vault files separately from attachments', () => {
  // The old formula subtracted ALL deletions (vault + attachments) from the
  // vault count, which could undercount and even go negative.
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bwb-kept-data-'));
  const keyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bwb-kept-key-'));
  process.env.BWB_DATA_DIR = dataDir;
  process.env.BWB_KEY_DIR = keyDir;
  const { applyRetention } = require('../src/core/backup');

  const folder = path.join(dataDir, 'repo', 'vault');
  fs.mkdirSync(folder, { recursive: true });
  const stamp = (daysAgo) => {
    const d = new Date(NOW.getTime() - daysAgo * 86400000);
    return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}-030000`;
  };
  for (let i = 1; i <= 5; i += 1) {
    fs.writeFileSync(path.join(folder, `vault-${stamp(i)}.json`), '{}');
    fs.writeFileSync(path.join(folder, `vault-attachments-${stamp(i)}.tar.gz.enc`), 'x');
  }
  const result = applyRetention({
    repo: { folder: 'vault' },
    retention: { mode: 'keep-last-n', keep: 3 },
  });
  assert.equal(result.deleted, 4, '2 vault + 2 attachment files must be deleted');
  assert.equal(result.kept, 3, 'kept counts vault files only');
  assert.equal(result.keptAttachments, 3, 'keptAttachments counts attachment files only');
  assert.equal(fs.readdirSync(folder).filter((f) => f.endsWith('.json')).length, 3);
  assert.equal(fs.readdirSync(folder).filter((f) => f.endsWith('.tar.gz.enc')).length, 3);
});
