'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { verifyPassword, hashPassword, issueToken, verifyToken } = require('../lib/crypto');
const { store } = require('../store/secrets');
const { config } = require('../config');
const { AppError } = require('../lib/errors');
const { setCookie, clearCookie, getCookie } = require('./http');
const logger = require('../logger');

const COOKIE = 'bwb_session';
const MAX_FAILS = 5;
const WINDOW_MS = 10 * 60 * 1000;
const MAX_TRACKED_IPS = 5000;
const failures = new Map();

// scrypt at N=2^17 takes ~130 MiB per call. Serialising KDF work keeps a burst
// of login attempts from exhausting memory, and a global window rate limit
// stops distributed guessing (per-IP limits are spoofable via X-Forwarded-For).
let kdfChain = Promise.resolve();
function withKdfSlot(fn) {
  const next = kdfChain.then(fn, fn);
  kdfChain = next.then(() => undefined, () => undefined);
  return next;
}

// First-time setup must be atomic: two concurrent /api/setup requests must
// not both pass the isInitialized() check and race the scrypt hash. A
// process-wide promise chain serialises in-process calls; a 'wx' flag file in
// the data dir makes the claim survive restarts and multi-process runs.
const SETUP_FLAG = path.join(config.dataDir, '.setup-claimed');
let setupChain = Promise.resolve();
function setupOnce(fn) {
  const next = setupChain.then(fn, fn);
  setupChain = next.then(() => undefined, () => undefined);
  return next;
}

const GLOBAL_MAX = 60;
const GLOBAL_WINDOW_MS = 60 * 1000;
let globalWindow = { since: Date.now(), count: 0 };

function allowGlobalAttempt() {
  const now = Date.now();
  if (now - globalWindow.since > GLOBAL_WINDOW_MS) globalWindow = { since: now, count: 0 };
  globalWindow.count += 1;
  return globalWindow.count <= GLOBAL_MAX;
}

function isInitialized() {
  return Boolean(store.load().data.adminPasswordHash);
}

function validatePassword(password) {
  if (typeof password !== 'string' || password.length < config.minAdminPasswordLength) {
    throw new AppError('E_WEAK_PASSWORD', `管理员密码至少需要 ${config.minAdminPasswordLength} 个字符`);
  }
  if (password.length > 200) {
    throw new AppError('E_WEAK_PASSWORD', '管理员密码过长');
  }
  if (/^\s+$/.test(password)) {
    throw new AppError('E_WEAK_PASSWORD', '管理员密码不能全是空白字符');
  }
}

async function setup(password) {
  return setupOnce(async () => {
    if (isInitialized()) throw new AppError('E_ALREADY_INIT', '管理员密码已设置，请直接登录');
    // Claim first, hash second: a 'wx' flag file in the data dir makes the
    // claim atomic across processes and restarts (isInitialized() alone has a
    // TOCTOU window while scrypt hashes). A failed attempt removes the flag
    // so setup can be retried.
    let flag;
    try {
      flag = fs.openSync(SETUP_FLAG, 'wx');
    } catch (err) {
      if (err.code === 'EEXIST') throw new AppError('E_ALREADY_INIT', '管理员密码已设置，请直接登录');
      throw err;
    }
    try {
      validatePassword(password);
      store.setAdminPassword(await withKdfSlot(() => hashPassword(password)));
    } catch (err) {
      try { fs.closeSync(flag); } catch { /* ignore */ }
      try { fs.unlinkSync(SETUP_FLAG); } catch { /* ignore */ }
      throw err;
    }
    try { fs.closeSync(flag); } catch { /* ignore */ }
    logger.info('管理员密码已设置');
    return true;
  });
}

async function changePassword(current, next) {
  if (!isInitialized()) throw new AppError('E_NOT_INIT', '尚未设置管理员密码');
  const ok = await withKdfSlot(() => verifyPassword(String(current || ''), store.load().data.adminPasswordHash));
  if (!ok) throw new AppError('E_BAD_PASSWORD', '当前密码错误');
  validatePassword(next);
  if (next === current) throw new AppError('E_WEAK_PASSWORD', '新密码不能和当前密码相同');
  store.setAdminPassword(await withKdfSlot(() => hashPassword(next)));
  logger.info('管理员密码已更新，所有旧会话已失效');
  return true;
}

function pruneFailures(now) {
  if (failures.size <= MAX_TRACKED_IPS) return;
  for (const [ip, rec] of failures) {
    if (rec.lockedUntil < now && now - rec.since > WINDOW_MS) failures.delete(ip);
  }
  // Still too many (distributed attack): drop the oldest entries.
  if (failures.size > MAX_TRACKED_IPS) {
    const excess = failures.size - MAX_TRACKED_IPS;
    let i = 0;
    for (const key of failures.keys()) {
      failures.delete(key);
      if (++i >= excess) break;
    }
  }
}

async function login(password, ip) {
  if (!isInitialized()) throw new AppError('E_NOT_INIT', '尚未设置管理员密码');
  const now = Date.now();
  const rec = failures.get(ip) || { count: 0, since: now, lockedUntil: 0 };
  pruneFailures(now);

  if (rec.lockedUntil > now) {
    const minutes = Math.ceil((rec.lockedUntil - now) / 60000);
    throw new AppError('E_LOCKED', `失败次数过多，请 ${minutes} 分钟后再试`);
  }
  if (now - rec.since > WINDOW_MS) {
    rec.count = 0;
    rec.since = now;
  }

  if (!allowGlobalAttempt()) {
    throw new AppError('E_RATE', '登录尝试过于频繁，请稍后再试');
  }
  const ok = await withKdfSlot(() => verifyPassword(String(password || ''), store.load().data.adminPasswordHash));
  if (!ok) {
    rec.count += 1;
    if (rec.count >= MAX_FAILS) {
      rec.lockedUntil = now + WINDOW_MS;
      rec.count = 0;
      logger.warn(`登录失败次数过多，已锁定来源 ${ip}`);
    }
    failures.set(ip, rec);
    // Slow down online guessing without blocking the event loop for long.
    await new Promise((resolve) => setTimeout(resolve, Math.min(400, 80 * rec.count)));
    throw new AppError('E_BAD_PASSWORD', '密码错误');
  }

  failures.delete(ip);
  return true;
}

function wantsSecureCookie(req) {
  if (config.cookieSecure === '1' || config.cookieSecure === 'true') return true;
  if (config.cookieSecure === '0' || config.cookieSecure === 'false') return false;
  if (req?.socket?.encrypted) return true;
  if (config.trustProxy) {
    const proto = req?.headers?.['x-forwarded-proto'];
    if (typeof proto === 'string' && proto.split(',')[0].trim() === 'https') return true;
  }
  return false;
}

function issueSession(req, res) {
  const secret = store.load().data.sessionSecret;
  const ttl = config.sessionHours * 3600;
  const token = issueToken(secret, { sub: 'admin' }, ttl);
  setCookie(res, COOKIE, token, { maxAge: ttl, secure: wantsSecureCookie(req) });
  return token;
}

function clearSession(res) {
  clearCookie(res, COOKIE);
}

function session(req) {
  const token = getCookie(req, COOKIE);
  if (!token) return null;
  try {
    return verifyToken(store.load().data.sessionSecret, token);
  } catch {
    return null;
  }
}

/**
 * First-boot convenience: BWB_ADMIN_PASSWORD initialises the admin password.
 * This must be awaited before the HTTP server starts, otherwise a visitor could
 * hit /setup during the hashing window and claim the instance.
 */
async function seedFromEnv() {
  if (isInitialized()) return false;
  // Docker-secret style file first (BWB_ADMIN_PASSWORD_FILE), then the plain
  // env var. Either way the value is registered for log redaction (v1.0.3,
  // F8): it used to reach the logs unredacted, because only secrets.enc
  // values were registered in index.js.
  let password = '';
  let source = '';
  const file = process.env.BWB_ADMIN_PASSWORD_FILE;
  if (file) {
    try {
      password = fs.readFileSync(file, 'utf8').replace(/\r?\n$/, '');
      source = 'BWB_ADMIN_PASSWORD_FILE';
    } catch (err) {
      logger.warn(`无法读取 BWB_ADMIN_PASSWORD_FILE（${file}）：${err.message}`);
      return false;
    }
  } else if (process.env.BWB_ADMIN_PASSWORD) {
    password = process.env.BWB_ADMIN_PASSWORD;
    source = 'BWB_ADMIN_PASSWORD';
  } else {
    return false;
  }
  if (password.length < config.minAdminPasswordLength) {
    logger.warn(`${source} 太短（<${config.minAdminPasswordLength} 位），已忽略`);
    return false;
  }
  logger.registerSecret(password);
  store.setAdminPassword(await withKdfSlot(() => hashPassword(password)));
  logger.info(`已使用 ${source} 初始化管理员密码`);
  return true;
}

module.exports = {
  isInitialized,
  setup,
  changePassword,
  login,
  issueSession,
  clearSession,
  session,
  seedFromEnv,
  wantsSecureCookie,
  COOKIE,
};
