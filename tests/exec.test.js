'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { sanitizedEnv } = require('../src/lib/exec');
const { verifyFileHeader, encryptFile } = require('../src/core/crypto-file');

test('child processes do not inherit BWB/BW/EXPORT secrets', () => {
  const env = sanitizedEnv({
    PATH: '/usr/bin',
    HOME: '/home/x',
    BW_PASSWORD: 'master-secret',
    EXPORT_PASSWORD: 'export-secret',
    GITHUB_TOKEN: 'ghp_secret',
    BWB_MASTER_KEY: 'a2V5',
    BW_CLIENTSECRET: 'client-secret',
    HTTPS_PROXY: 'http://proxy:3128',
    LC_ALL: 'C.UTF-8',
  });
  assert.equal(env.PATH, '/usr/bin');
  assert.equal(env.HOME, '/home/x');
  assert.equal(env.HTTPS_PROXY, 'http://proxy:3128');
  assert.equal(env.LC_ALL, 'C.UTF-8');
  for (const forbidden of ['BW_PASSWORD', 'EXPORT_PASSWORD', 'GITHUB_TOKEN', 'BWB_MASTER_KEY', 'BW_CLIENTSECRET']) {
    assert.equal(env[forbidden], undefined, `${forbidden} must not leak to children`);
  }
});

test('attachment container header is checked, not assumed', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bwb-hdr-'));
  const plain = path.join(dir, 'a.bin');
  const enc = path.join(dir, 'a.bin.enc');
  fs.writeFileSync(plain, 'hello attachment');
  await encryptFile(plain, enc, 'a-strong-password-123');

  assert.equal(verifyFileHeader(enc).ok, true);

  const truncated = path.join(dir, 'short.enc');
  fs.writeFileSync(truncated, 'BWBA1');
  assert.equal(verifyFileHeader(truncated).ok, false);

  const garbage = path.join(dir, 'garbage.enc');
  fs.writeFileSync(garbage, Buffer.alloc(128, 0x41));
  assert.equal(verifyFileHeader(garbage).ok, false);
});
