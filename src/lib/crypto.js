'use strict';

const crypto = require('node:crypto');
const { AppError } = require('./errors');

const GCM = 'aes-256-gcm';

function sha256Hex(input) {
  return crypto.createHash('sha256').update(input).digest('hex');
}

function randomBytes(n) {
  return crypto.randomBytes(n);
}

function b64(buf) {
  return Buffer.from(buf).toString('base64');
}

function unb64(str) {
  return Buffer.from(String(str), 'base64');
}

function b64url(buf) {
  return Buffer.from(buf).toString('base64url');
}

/**
 * AES-256-GCM envelope. AAD binds the ciphertext to its purpose, so a secrets
 * file cannot be silently swapped for another encrypted blob.
 */
function encryptGcm(key, plaintext, aad) {
  if (!Buffer.isBuffer(key) || key.length !== 32) {
    throw new AppError('E_CRYPTO_KEY', 'Encryption key must be 32 bytes');
  }
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(GCM, key, iv);
  if (aad) cipher.setAAD(Buffer.from(aad, 'utf8'));
  const body = Buffer.concat([cipher.update(Buffer.from(plaintext)), cipher.final()]);
  return {
    v: 1,
    alg: 'AES-256-GCM',
    iv: b64(iv),
    tag: b64(cipher.getAuthTag()),
    data: b64(body),
  };
}

function decryptGcm(key, envelope, aad) {
  if (!envelope || typeof envelope !== 'object' || !envelope.iv || !envelope.tag) {
    throw new AppError('E_CRYPTO_FORMAT', 'Encrypted payload is malformed');
  }
  try {
    const decipher = crypto.createDecipheriv(GCM, key, unb64(envelope.iv));
    decipher.setAuthTag(unb64(envelope.tag));
    if (aad) decipher.setAAD(Buffer.from(aad, 'utf8'));
    return Buffer.concat([decipher.update(unb64(envelope.data)), decipher.final()]);
  } catch (err) {
    throw new AppError(
      'E_CRYPTO_DECRYPT',
      'Cannot decrypt stored data — the master key does not match this data directory',
      { cause: err },
    );
  }
}

// OWASP-style scrypt parameters. N=2^17 with r=8 needs ~128 MiB of memory,
// which is exactly the point: it makes offline guessing of the admin password
// or the export password expensive. Verification reads the parameters from the
// stored string, so old hashes keep working after an upgrade.
const SCRYPT = { N: 131072, r: 8, p: 1, maxmem: 256 * 1024 * 1024 };
// File encryption is done once per backup; a slower KDF is acceptable there.
const FILE_SCRYPT = { N: 131072, r: 8, p: 1, maxmem: 256 * 1024 * 1024 };

function deriveKey(password, salt, length = 32, params = SCRYPT) {
  return new Promise((resolve, reject) => {
    crypto.scrypt(String(password), salt, length, { ...params, maxmem: params.maxmem || SCRYPT.maxmem }, (err, key) => {
      if (err) reject(err);
      else resolve(key);
    });
  });
}

/** Overwrite a Buffer with zeros. Best effort: the GC may have copied it. */
function wipe(buf) {
  if (Buffer.isBuffer(buf)) buf.fill(0);
  return buf;
}

async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const key = await deriveKey(password, salt, 32);
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${b64(salt)}$${b64(key)}`;
}

async function verifyPassword(password, stored) {
  if (typeof stored !== 'string') return false;
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [, N, r, p, saltB64, hashB64] = parts;
  try {
    const n = Number(N);
    const rr = Number(r);
    const pp = Number(p);
    // A tampered hash must not turn into a memory bomb on login.
    if (!Number.isInteger(n) || n < 16384 || n > 1048576) return false;
    if (!Number.isInteger(rr) || rr < 1 || rr > 32) return false;
    if (!Number.isInteger(pp) || pp < 1 || pp > 16) return false;
    const salt = unb64(saltB64);
    const expected = unb64(hashB64);
    if (!expected.length || expected.length > 64) return false;
    const key = await deriveKey(password, salt, expected.length, {
      N: n,
      r: rr,
      p: pp,
      maxmem: Math.max(SCRYPT.maxmem, 128 * n * rr * 2),
    });
    return crypto.timingSafeEqual(key, expected);
  } catch {
    return false;
  }
}

function sign(data, secret) {
  return crypto.createHmac('sha256', secret).update(data).digest();
}

/** Compact, stateless session token: base64url(payload).base64url(hmac). */
function issueToken(secret, payload, ttlSeconds) {
  const now = Math.floor(Date.now() / 1000);
  const body = { ...payload, iat: now, exp: now + ttlSeconds };
  const encoded = b64url(Buffer.from(JSON.stringify(body)));
  const mac = b64url(sign(encoded, secret));
  return `${encoded}.${mac}`;
}

function verifyToken(secret, token) {
  if (typeof token !== 'string' || !token.includes('.')) return null;
  const [encoded, mac] = token.split('.');
  if (!encoded || !mac) return null;
  const expected = sign(encoded, secret);
  const given = Buffer.from(mac, 'base64url');
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return null;
  let payload;
  try {
    payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!payload || typeof payload.exp !== 'number') return null;
  if (payload.sub !== 'admin') return null;
  if (payload.exp * 1000 < Date.now()) return null;
  return payload;
}

module.exports = {
  SCRYPT,
  FILE_SCRYPT,
  sha256Hex,
  randomBytes,
  wipe,
  encryptGcm,
  decryptGcm,
  deriveKey,
  hashPassword,
  verifyPassword,
  issueToken,
  verifyToken,
  b64,
};
