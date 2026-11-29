'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { config } = require('../config');
const { AppError } = require('../lib/errors');
const logger = require('../logger');

let cached = null;

function decodeKey(raw, origin) {
  const text = String(raw).trim();
  let buf = null;
  if (/^[0-9a-fA-F]{64}$/.test(text)) buf = Buffer.from(text, 'hex');
  else {
    try { buf = Buffer.from(text, 'base64'); } catch { buf = null; }
  }
  if (!buf || buf.length !== 32) {
    throw new AppError('E_KEY_FORMAT', `Master key from ${origin} is not 32 bytes (base64 or hex)`);
  }
  return buf;
}

function warnIfTooOpen(file) {
  if (config.isWin) return;
  try {
    const mode = fs.statSync(file).mode & 0o777;
    if (mode & 0o077) {
      logger.warn(`密钥文件权限过宽 (${mode.toString(8)})，建议 chmod 600 ${file}`);
    }
  } catch { /* ignore */ }
}

/**
 * Master key resolution order:
 *   1. BWB_MASTER_KEY        (base64/hex, for Docker secrets / systemd LoadCredential)
 *   2. BWB_MASTER_KEY_FILE   (path to a mounted secret)
 *   3. <keyDir>/master.key   (auto-generated on first boot, 0600)
 */
function loadMasterKey() {
  if (cached) return cached;

  if (process.env.BWB_MASTER_KEY) {
    cached = decodeKey(process.env.BWB_MASTER_KEY, 'BWB_MASTER_KEY');
    logger.info('主密钥来源：环境变量 BWB_MASTER_KEY');
    return cached;
  }

  const keyFile = process.env.BWB_MASTER_KEY_FILE
    ? path.resolve(process.env.BWB_MASTER_KEY_FILE)
    : config.keyFile;

  if (fs.existsSync(keyFile)) {
    cached = decodeKey(fs.readFileSync(keyFile, 'utf8'), keyFile);
    warnIfTooOpen(keyFile);
    logger.info(`主密钥来源：${keyFile}`);
    return cached;
  }

  // There is already encrypted data but no key: generating a fresh key here
  // would overwrite the only chance of recovery and lock the user out for good.
  if (fs.existsSync(config.secretsFile)) {
    throw new AppError(
      'E_KEY_MISSING',
      `找不到主密钥（${keyFile}），但 ${config.secretsFile} 已存在。`
      + '请恢复原来的主密钥文件或 BWB_MASTER_KEY；不要新建密钥，否则已保存的密码将永久无法解密。',
    );
  }

  const key = crypto.randomBytes(32);
  fs.mkdirSync(path.dirname(keyFile), { recursive: true, mode: 0o700 });
  fs.writeFileSync(keyFile, `${key.toString('base64')}\n`, { mode: 0o600, flag: 'wx' });
  try { fs.chmodSync(keyFile, 0o600); } catch { /* Windows */ }
  cached = key;
  logger.warn(`已生成新的主密钥：${keyFile}（0600）。请务必备份它，密钥丢失则已保存的密码无法解密。`);
  return cached;
}

function keyFingerprint() {
  const key = loadMasterKey();
  return crypto.createHash('sha256').update(key).digest('hex').slice(0, 12);
}

module.exports = { loadMasterKey, keyFingerprint };
