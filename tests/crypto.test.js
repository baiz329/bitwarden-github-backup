'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const {
  encryptGcm, decryptGcm, hashPassword, verifyPassword, issueToken, verifyToken, sha256Hex,
} = require('../src/lib/crypto');
const { fingerprint } = require('../src/core/fingerprint');

test('AES-GCM roundtrip keeps the payload intact', () => {
  const key = crypto.randomBytes(32);
  const payload = JSON.stringify({ hello: '世界', items: [1, 2, 3] });
  const envelope = encryptGcm(key, payload, 'aad');
  assert.notEqual(envelope.data, payload);
  const plain = decryptGcm(key, envelope, 'aad').toString('utf8');
  assert.equal(plain, payload);
});

test('AES-GCM rejects a different key', () => {
  const envelope = encryptGcm(crypto.randomBytes(32), 'secret', 'aad');
  assert.throws(() => decryptGcm(crypto.randomBytes(32), envelope, 'aad'), /Cannot decrypt/);
});

test('AES-GCM rejects tampered ciphertext (auth tag)', () => {
  const key = crypto.randomBytes(32);
  const envelope = encryptGcm(key, 'secret', 'aad');
  const tampered = { ...envelope, data: Buffer.from('aaaaaaaaaaaa', 'utf8').toString('base64') };
  assert.throws(() => decryptGcm(key, tampered, 'aad'));
});

test('password hashing verifies only the right password', async () => {
  const hash = await hashPassword('correct horse battery staple');
  assert.equal(await verifyPassword('correct horse battery staple', hash), true);
  assert.equal(await verifyPassword('correct horse battery stapl', hash), false);
  assert.equal(await verifyPassword('', hash), false);
});

test('session tokens verify, expire and resist tampering', () => {
  const secret = crypto.randomBytes(32).toString('base64');
  const token = issueToken(secret, { sub: 'admin' }, 60);
  assert.equal(verifyToken(secret, token).sub, 'admin');
  assert.equal(verifyToken(crypto.randomBytes(32).toString('base64'), token), null);
  assert.equal(verifyToken(secret, `${token}x`), null);

  const expired = issueToken(secret, { sub: 'admin' }, -10);
  assert.equal(verifyToken(secret, expired), null);
});

test('sha256Hex is stable', () => {
  assert.equal(sha256Hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});

const vault = {
  encrypted: false,
  folders: [{ id: 'f1', name: 'Work' }, { id: 'f0', name: 'Personal' }],
  items: [
    {
      id: 'i1',
      type: 1,
      name: 'GitHub',
      revisionDate: '2026-01-01T00:00:00.000Z',
      login: { username: 'me', password: 'p1', uris: [{ match: null, uri: 'https://github.com' }] },
      attachments: [{ id: 'a1', fileName: 'x.txt', size: 10, url: 'https://vault/att/1?sig=aaa' }],
    },
    { id: 'i0', type: 2, name: 'Note', notes: 'hello', revisionDate: '2026-01-01T00:00:00.000Z' },
  ],
};

test('fingerprint ignores revisionDate and signed attachment URLs', () => {
  const base = fingerprint(vault);
  const touched = JSON.parse(JSON.stringify(vault));
  touched.items[0].revisionDate = '2026-11-27T00:00:00.000Z';
  touched.items[0].attachments[0].url = 'https://vault/att/1?sig=bbb';
  const after = fingerprint(touched);
  assert.equal(base.hash, after.hash);
});

test('fingerprint ignores item order', () => {
  const base = fingerprint(vault);
  const reordered = JSON.parse(JSON.stringify(vault));
  reordered.items.reverse();
  reordered.folders.reverse();
  assert.equal(base.hash, fingerprint(reordered).hash);
});

test('fingerprint changes when real content changes', () => {
  const base = fingerprint(vault);
  const changed = JSON.parse(JSON.stringify(vault));
  changed.items[0].login.password = 'p2';
  assert.notEqual(base.hash, fingerprint(changed).hash);

  const added = JSON.parse(JSON.stringify(vault));
  added.items.push({ id: 'i2', type: 1, name: 'New' });
  const after = fingerprint(added);
  assert.notEqual(base.hash, after.hash);
  assert.equal(after.itemCount, 3);
});

test('fingerprint counts folders and attachments', () => {
  const result = fingerprint(vault);
  assert.equal(result.itemCount, 2);
  assert.equal(result.folderCount, 2);
  assert.equal(result.attachmentCount, 1);
  assert.match(result.hash, /^sha256:[0-9a-f]{64}$/);
});
