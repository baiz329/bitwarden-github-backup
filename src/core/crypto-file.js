'use strict';

const fs = require('node:fs');
const crypto = require('node:crypto');
const { pipeline } = require('node:stream/promises');
const { deriveKey, FILE_SCRYPT } = require('../lib/crypto');
const { secureRemove } = require('../lib/securefs');
const { AppError } = require('../lib/errors');

const MAGIC = Buffer.from('BWBA1');
const VERSION = 1;
const SALT_LEN = 16;
const IV_LEN = 12;
const TAG_LEN = 16;
const HEADER_LEN = MAGIC.length + 1 + SALT_LEN + IV_LEN + TAG_LEN;

/**
 * Password based encryption for data the Bitwarden CLI cannot protect for us:
 * attachment archives and, in dry-run mode, fake exports.
 * Layout: magic(5) | version(1) | salt(16) | iv(12) | tag(16) | ciphertext
 */
async function encryptFile(inFile, outFile, password) {
  const salt = crypto.randomBytes(SALT_LEN);
  const iv = crypto.randomBytes(IV_LEN);
  const key = await deriveKey(password, salt, 32, FILE_SCRYPT);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);

  const tmp = `${outFile}.part`;
  fs.writeFileSync(tmp, Buffer.concat([MAGIC, Buffer.from([VERSION]), salt, iv, Buffer.alloc(TAG_LEN)]), {
    mode: 0o600,
  });

  await pipeline(
    fs.createReadStream(inFile),
    cipher,
    fs.createWriteStream(tmp, { flags: 'a', mode: 0o600 }),
  );

  const tag = cipher.getAuthTag();
  const fd = fs.openSync(tmp, 'r+');
  try {
    fs.writeSync(fd, tag, 0, tag.length, MAGIC.length + 1 + SALT_LEN + IV_LEN);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, outFile);
  try { fs.chmodSync(outFile, 0o600); } catch { /* Windows */ }
  return { bytes: fs.statSync(outFile).size };
}

async function decryptFile(inFile, outFile, password) {
  const fd = fs.openSync(inFile, 'r');
  const header = Buffer.alloc(HEADER_LEN);
  let read;
  try {
    read = fs.readSync(fd, header, 0, HEADER_LEN, 0);
  } finally {
    fs.closeSync(fd);
  }
  if (read !== HEADER_LEN || !header.subarray(0, MAGIC.length).equals(MAGIC)) {
    throw new AppError('E_FILE_FORMAT', '不是本程序生成的附件加密文件');
  }
  if (header[MAGIC.length] !== VERSION) {
    throw new AppError('E_FILE_FORMAT', `不支持的加密容器版本 ${header[MAGIC.length]}`);
  }

  const salt = header.subarray(6, 6 + SALT_LEN);
  const iv = header.subarray(6 + SALT_LEN, 6 + SALT_LEN + IV_LEN);
  const tag = header.subarray(6 + SALT_LEN + IV_LEN, HEADER_LEN);

  const key = await deriveKey(password, salt, 32, FILE_SCRYPT);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);

  const tmp = `${outFile}.part`;
  try {
    await pipeline(
      fs.createReadStream(inFile, { start: HEADER_LEN }),
      decipher,
      fs.createWriteStream(tmp, { mode: 0o600 }),
    );
  } catch (err) {
    secureRemove(tmp); // half-decrypted plaintext must not linger
    throw new AppError('E_DECRYPT', '解密失败：口令错误或文件损坏', { cause: err });
  }
  fs.renameSync(tmp, outFile);
  try { fs.chmodSync(outFile, 0o600); } catch { /* Windows */ }
  return { bytes: fs.statSync(outFile).size };
}

/** Cheap structural check: magic, version and a plausible header length. */
function verifyFileHeader(file) {
  try {
    const stat = fs.statSync(file);
    if (stat.size < HEADER_LEN + 1) return { ok: false, reason: '文件过小' };
    const fd = fs.openSync(file, 'r');
    const header = Buffer.alloc(HEADER_LEN);
    let read;
    try { read = fs.readSync(fd, header, 0, HEADER_LEN, 0); } finally { fs.closeSync(fd); }
    if (read !== HEADER_LEN || !header.subarray(0, MAGIC.length).equals(MAGIC)) {
      return { ok: false, reason: '不是本程序生成的附件加密文件' };
    }
    if (header[MAGIC.length] !== VERSION) return { ok: false, reason: `不支持的版本 ${header[MAGIC.length]}` };
    return { ok: true, reason: '加密容器结构完整', bytes: stat.size };
  } catch (err) {
    return { ok: false, reason: err.message };
  }
}

module.exports = { encryptFile, decryptFile, verifyFileHeader, MAGIC, HEADER_LEN, VERSION };
