'use strict';

/**
 * v1.0.3, F8: credential handling in the secrets store.
 *
 * - Only a value made ENTIRELY of bullets is an untouched masked echo;
 *   a real password that merely contains a bullet must be stored.
 * - Credential values are stored verbatim (no trim): leading/trailing
 *   spaces can be part of a password.
 * - __CLEAR__ still clears a field; empty string still means "keep".
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bwb-secrets-'));
const keyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bwb-secrets-key-'));
process.env.BWB_DATA_DIR = dataDir;
process.env.BWB_KEY_DIR = keyDir;

const { store } = require('../src/store/secrets');
const { isMasked } = require('../src/lib/format');

test('F8: isMasked only matches all-bullet values', () => {
  assert.equal(isMasked('••••••••'), true);
  assert.equal(isMasked('ab•cd'), false);
  assert.equal(isMasked('•abc'), false);
  assert.equal(isMasked(''), false);
  assert.equal(isMasked(null), false);
});

test('F8: passwords keep leading/trailing spaces, bullets inside are stored', () => {
  store.load();
  store.update({ bwPassword: '  spaced pass  ' });
  assert.equal(store.get('bwPassword'), '  spaced pass  ');

  store.update({ exportPassword: 'abc•def123456' });
  assert.equal(store.get('exportPassword'), 'abc•def123456');
});

test('F8: an all-bullet value means "untouched", empty means "keep", __CLEAR__ clears', () => {
  store.load();
  store.update({ bwPassword: 'initial-password-1' });
  assert.equal(store.get('bwPassword'), 'initial-password-1');

  store.update({ bwPassword: '••••••••' });
  assert.equal(store.get('bwPassword'), 'initial-password-1');

  store.update({ bwPassword: '' });
  assert.equal(store.get('bwPassword'), 'initial-password-1');

  store.update({ bwPassword: '__CLEAR__' });
  assert.equal(store.get('bwPassword'), '');
});
