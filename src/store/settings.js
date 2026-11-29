'use strict';

const { config } = require('../config');
const { readJson, writeJson } = require('../lib/jsonstore');
const { AppError } = require('../lib/errors');
const { isLoopbackHttpUrl, isSafeRemoteUrl } = require('../lib/urls');
const cron = require('../lib/cron');
const logger = require('../logger');

const DEFAULT_SETTINGS = {
  version: 1,
  schedule: {
    enabled: true,
    mode: 'cron', // 'cron' | 'interval'
    cron: '0 3 * * *',
    intervalMinutes: 1440,
    // Do not start a run inside this local-time window (e.g. the slot where an
    // existing backup briefly stops the vault service). "HH:MM", may cross
    // midnight; both empty = disabled.
    avoidStart: '',
    avoidEnd: '',
  },
  bw: {
    serverUrl: '',
    // NOTE: cliPath is deliberately NOT a stored setting (v1.0.3, F7).
    // It used to be a writable key, so anyone with an admin session could
    // point `bw` at an arbitrary program and get code execution. The only
    // source is the BW_CLI_PATH environment variable (see resolve()).
  },
  export: {
    filePrefix: 'vault',
    attachments: false,
    organizations: true,
  },
  repo: {
    url: '',
    owner: '',
    name: '',
    branch: 'main',
    folder: 'vault',
  },
  retention: {
    mode: 'keep-last-n', // 'keep-all' | 'keep-last-n' | 'tiered'
    keep: 30,
  },
  notify: {
    events: 'always', // 'always' | 'failure' | 'success' | 'never'
    bark: { enabled: false, server: 'https://api.day.app' },
    ntfy: { enabled: false, server: 'https://ntfy.sh' },
    gotify: { enabled: false, server: '' },
    telegram: { enabled: false, chatId: '' },
    webhook: { enabled: false },
  },
  watchdog: {
    heartbeatEnabled: false,
    reverseEnabled: false,
    staleHours: 48,
    cooldownHours: 12,
  },
};

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function mergeDeep(base, patch) {
  const out = clone(base);
  if (!isPlainObject(patch)) return out;
  for (const [key, value] of Object.entries(patch)) {
    if (!(key in out)) continue; // ignore unknown keys, keeps the file clean
    if (isPlainObject(out[key])) {
      // A null/array/string in place of an object must not break validation
      // later; keep the default shape instead.
      if (isPlainObject(value)) out[key] = mergeDeep(out[key], value);
    } else if (value !== undefined) {
      out[key] = value;
    }
  }
  return out;
}

/**
 * Accepts "owner/repo", "https://github.com/owner/repo.git",
 * "git@github.com:owner/repo.git" or any plain git URL / local path.
 */
function stripCredentials(url) {
  try {
    const parsed = new URL(url);
    if (!parsed.username && !parsed.password) return url;
    parsed.username = '';
    parsed.password = '';
    return parsed.toString();
  } catch {
    // Not a URL we understand (SCP-style / local path): scrub the common
    // "https://user:token@host" shape defensively.
    return url.replace(/^(https?:\/\/)[^/@\s]+@/i, '$1');
  }
}

function normalizeRepo(input) {
  const raw = String(input || '').trim();
  if (!raw) return { url: '', owner: '', name: '' };

  const scp = raw.match(/^git@([^:]+):(.+?)(?:\.git)?$/);
  if (scp) {
    const [, host, repoPath] = scp;
    return { url: `https://${host}/${repoPath}.git`, ...splitOwner(repoPath) };
  }

  if (/^(https?|ssh|file):\/\//i.test(raw) || /^[a-zA-Z]:[\\/]/.test(raw) || raw.startsWith('/')) {
    const isHttp = /^https?:\/\//i.test(raw);
    const clean = stripCredentials(raw);
    const url = isHttp && !clean.endsWith('.git') ? `${clean.replace(/\/$/, '')}.git` : clean;
    // Match against the stripped URL: a pasted `https://token@github.com/...`
    // must still be recognised as GitHub, with owner/name extracted.
    if (!/^https?:\/\/github\.com\//i.test(clean)) {
      // Non-GitHub remotes can be pushed to, but the reverse watchdog cannot
      // read last-run.json from them.
      return { url, owner: '', name: '' };
    }
    const m = clean.match(/[/:]([^/:]+)\/([^/:]+?)(?:\.git)?\/?$/);
    return { url, ...(m ? { owner: m[1], name: m[2] } : { owner: '', name: '' }) };
  }

  const m = raw.match(/^([\w.-]+)\/([\w.-]+?)(?:\.git)?$/);
  if (m) {
    return {
      url: `https://github.com/${m[1]}/${m[2]}.git`,
      owner: m[1],
      name: m[2],
    };
  }

  throw new AppError('E_REPO_FORMAT', '仓库格式无法识别，请填 owner/repo 或完整 git 地址');
}

function splitOwner(repoPath) {
  const parts = String(repoPath).replace(/\.git$/, '').split('/').filter(Boolean);
  if (parts.length < 2) return { owner: '', name: '' };
  return { owner: parts[parts.length - 2], name: parts[parts.length - 1] };
}

function sanitizeFolder(value) {
  const folder = String(value || 'vault').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!folder || folder.includes('..')) return 'vault';
  return folder;
}

function sanitizePrefix(value) {
  const prefix = String(value || 'vault').replace(/[^\w.-]/g, '');
  return prefix || 'vault';
}

function validate(settings) {
  const s = settings;
  if (!['cron', 'interval'].includes(s.schedule.mode)) {
    throw new AppError('E_SETTINGS', '备份模式必须是 cron 或 interval');
  }
  if (s.schedule.mode === 'cron') {
    cron.parse(s.schedule.cron); // throws with a useful message
  }
  s.schedule.intervalMinutes = Math.min(43200, Math.max(5, Number(s.schedule.intervalMinutes) || 1440));
  if (!['keep-all', 'keep-last-n', 'tiered'].includes(s.retention.mode)) {
    throw new AppError('E_SETTINGS', '保留策略无效');
  }
  s.retention.keep = Math.min(3650, Math.max(1, Number(s.retention.keep) || 30));
  if (!['always', 'failure', 'success', 'never'].includes(s.notify.events)) {
    throw new AppError('E_SETTINGS', '通知触发条件无效');
  }
  s.watchdog.staleHours = Math.min(8760, Math.max(1, Number(s.watchdog.staleHours) || 48));
  s.watchdog.cooldownHours = Math.min(720, Math.max(1, Number(s.watchdog.cooldownHours) || 12));
  if (!/^[\w./-]+$/.test(s.repo.branch || '') || (s.repo.branch || '').startsWith('-') || (s.repo.branch || '').includes('..')) {
    throw new AppError('E_SETTINGS', '分支名包含非法字符');
  }
  const hhmm = /^([01]\d|2[0-3]):[0-5]\d$/;
  for (const key of ['avoidStart', 'avoidEnd']) {
    const value = String(s.schedule[key] || '').trim();
    if (value && !hhmm.test(value)) {
      throw new AppError('E_SETTINGS', `避开时段的 ${key} 必须是 HH:MM（24 小时制）`);
    }
    s.schedule[key] = value;
  }
  if (Boolean(s.schedule.avoidStart) !== Boolean(s.schedule.avoidEnd)) {
    throw new AppError('E_SETTINGS', '避开时段必须同时填写开始和结束时间');
  }
  // Plain HTTP remotes: exact hostname match after URL parsing (v1.0.3,
  // F5). The old prefix regex also accepted http://localhost.evil.example/
  // and http://127.0.0.1.nip.io/, which would send the GitHub token over
  // plaintext HTTP to an attacker host.
  if (/^http:\/\//i.test(s.repo.url || '') && !isLoopbackHttpUrl(s.repo.url)) {
    throw new AppError('E_INSECURE_REMOTE', '仓库地址必须是 https://（明文 HTTP 会把 token 和备份暴露在传输链路上）');
  }
  const httpUrl = (value) => !value || /^https?:\/\//i.test(String(value));
  if (!httpUrl(s.bw.serverUrl)) throw new AppError('E_SETTINGS', '密码库地址必须以 http:// 或 https:// 开头');
  // Notification servers carry tokens/keys in the URL or headers, so plain
  // HTTP is only acceptable on loopback (v1.0.3, F5).
  for (const [name, value] of [
    ['Bark', s.notify.bark.server], ['ntfy', s.notify.ntfy.server], ['Gotify', s.notify.gotify.server],
  ]) {
    if (value && !isSafeRemoteUrl(value)) {
      throw new AppError('E_SETTINGS', `${name} 服务器地址必须是 https://（明文 HTTP 会泄露通知凭据；本机测试可用 http://localhost）`);
    }
  }
  s.repo.folder = sanitizeFolder(s.repo.folder);
  s.export.filePrefix = sanitizePrefix(s.export.filePrefix);
  return s;
}

let cache = null;

function stored() {
  if (cache) return cache;
  const raw = readJson(config.settingsFile, null);
  cache = mergeDeep(DEFAULT_SETTINGS, raw || {});
  return cache;
}

/** Effective settings = stored + env overrides (docker-compose style). */
function resolve() {
  const settings = clone(stored());
  const locked = {};

  // Never let credentials embedded in a pasted URL reach the UI, logs or
  // .git/config; the token belongs in secrets.enc only.
  if (settings.repo.url) settings.repo.url = stripCredentials(settings.repo.url);

  if (process.env.CRON) {
    settings.schedule.cron = process.env.CRON.trim();
    settings.schedule.mode = 'cron';
    locked.scheduleCron = true;
  }
  if (process.env.BW_URL_SERVER) {
    settings.bw.serverUrl = process.env.BW_URL_SERVER.trim();
    locked.serverUrl = true;
  }
  if (process.env.GITHUB_REPO) {
    const repo = normalizeRepo(process.env.GITHUB_REPO);
    settings.repo = { ...settings.repo, ...repo };
    locked.repo = true;
  }
  // The bw binary path comes ONLY from the environment (v1.0.3, F7).
  // It is not a stored setting and PUT /api/settings cannot change it:
  // mergeDeep() only accepts keys present in DEFAULT_SETTINGS, and
  // bw.cliPath is no longer one of them. A stale cliPath in an old
  // settings.json is silently dropped.
  settings.bw.cliPath = process.env.BW_CLI_PATH || 'bw';
  if (process.env.BWB_SCHEDULE_ENABLED === '0') settings.schedule.enabled = false;

  // Keep owner/name in sync with whatever URL was stored.
  if (!settings.repo.owner && settings.repo.url) {
    try {
      const parsed = normalizeRepo(settings.repo.url);
      settings.repo.owner = parsed.owner;
      settings.repo.name = parsed.name;
    } catch { /* non-github remote: reverse watchdog will be skipped */ }
  }

  return { settings: validate(settings), locked };
}

/** Validate a patch without writing anything (used before saving secrets). */
function preview(patch) {
  const merged = mergeDeep(stored(), patch || {});
  if (patch && patch.repo && typeof patch.repo.url === 'string') {
    const parsed = normalizeRepo(patch.repo.url);
    merged.repo = { ...merged.repo, ...parsed };
  }
  return validate(merged);
}

function save(patch) {
  const merged = mergeDeep(stored(), patch || {});
  if (patch && patch.repo && typeof patch.repo.url === 'string') {
    const parsed = normalizeRepo(patch.repo.url);
    merged.repo = { ...merged.repo, ...parsed };
  }
  validate(merged);
  writeJson(config.settingsFile, merged, { mode: 0o600 });
  cache = merged;
  logger.info('设置已保存');
  return merged;
}

function reload() {
  cache = null;
  return stored();
}

module.exports = {
  DEFAULT_SETTINGS,
  resolve,
  save,
  preview,
  reload,
  normalizeRepo,
  validate,
  sanitizeFolder,
  sanitizePrefix,
  stored,
};
