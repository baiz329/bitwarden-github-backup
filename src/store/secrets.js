'use strict';

const fs = require('node:fs');
const { config } = require('../config');
const { AppError } = require('../lib/errors');
const { encryptGcm, decryptGcm, randomBytes } = require('../lib/crypto');
const { writeJson } = require('../lib/jsonstore');
const { maskSecret } = require('../lib/format');
const { isSafeRemoteUrl } = require('../lib/urls');
const { loadMasterKey } = require('./keyring');
const logger = require('../logger');

const AAD = 'bwb-secrets-v1';

/** Fields the user fills in from the web UI (or env). Never stored in plaintext. */
const USER_FIELDS = [
  'bwClientId',
  'bwClientSecret',
  'bwPassword',
  'exportPassword',
  'githubToken',
  'barkKey',
  'ntfyTopic',
  'ntfyToken',
  'gotifyToken',
  'telegramToken',
  'webhookUrl',
  'healthcheckUrl',
];

const INTERNAL_FIELDS = ['adminPasswordHash', 'sessionSecret'];

/** Env variables win over whatever is stored, matching the docker-compose usage. */
const ENV_FIELDS = {
  bwClientId: 'BW_CLIENTID',
  bwClientSecret: 'BW_CLIENTSECRET',
  bwPassword: 'BW_PASSWORD',
  exportPassword: 'EXPORT_PASSWORD',
  githubToken: 'GITHUB_TOKEN',
};

class SecretStore {
  constructor() {
    this.data = {};
    this.loaded = false;
  }

  load(force = false) {
    if (this.loaded && !force) return this;
    const key = loadMasterKey();

    // A corrupt credential file must never be treated as "first run": doing so
    // would re-open /setup, let a visitor claim the instance and quietly
    // overwrite the encrypted store.
    if (!fs.existsSync(config.secretsFile)) {
      this.data = {};
      this._ensureInternal();
      this.save();
      logger.info('初始化加密凭据文件 secrets.enc');
      return this;
    }

    let raw;
    try {
      raw = JSON.parse(fs.readFileSync(config.secretsFile, 'utf8'));
    } catch (err) {
      throw new AppError(
        'E_SECRETS_CORRUPT',
        `加密凭据文件损坏（${config.secretsFile}），已保留原文件。请从备份恢复它，或确认后手动删除并重新填写凭据。`,
        { cause: err },
      );
    }
    if (!raw || typeof raw !== 'object' || !raw.data || !raw.iv || !raw.tag) {
      throw new AppError('E_SECRETS_FORMAT', `加密凭据文件格式不正确（${config.secretsFile}），已停止启动以免覆盖`);
    }

    const plaintext = decryptGcm(key, raw, AAD);
    let parsed;
    try {
      parsed = JSON.parse(plaintext.toString('utf8'));
    } catch (err) {
      throw new AppError('E_SECRETS_CORRUPT', 'secrets.enc 内容损坏，无法解析', { cause: err });
    }
    this.data = parsed && typeof parsed === 'object' ? parsed : {};
    this.loaded = true;
    this._ensureInternal();
    this._registerForRedaction();
    return this;
  }

  _ensureInternal() {
    let dirty = false;
    if (!this.data.sessionSecret) {
      this.data.sessionSecret = randomBytes(32).toString('base64');
      dirty = true;
    }
    if (dirty && this.loaded) this.save();
    return dirty;
  }

  _registerForRedaction() {
    for (const field of USER_FIELDS) {
      const value = this.data[field];
      if (value) logger.registerSecret(value);
    }
    for (const envName of Object.values(ENV_FIELDS)) {
      if (process.env[envName]) logger.registerSecret(process.env[envName]);
    }
  }

  save() {
    const key = loadMasterKey();
    const payload = Buffer.from(JSON.stringify(this.data), 'utf8');
    const envelope = encryptGcm(key, payload, AAD);
    writeJson(config.secretsFile, envelope, { mode: 0o600 });
    this.loaded = true;
    this._registerForRedaction();
    return this;
  }

  sourceOf(field) {
    const envName = ENV_FIELDS[field];
    if (envName && process.env[envName]) return 'env';
    return this.data[field] ? 'store' : 'none';
  }

  /** Names of secret fields currently supplied by environment variables. */
  envProvidedFields() {
    return Object.keys(ENV_FIELDS).filter((field) => Boolean(process.env[ENV_FIELDS[field]]));
  }

  /**
   * Warn once at startup when secrets come from the environment: unlike the
   * encrypted store they are visible via `docker inspect` and to any
   * same-uid process reading /proc/<pid>/environ. Field names only, never
   * values.
   */
  logEnvWarning() {
    const fields = this.envProvidedFields();
    if (fields.length) {
      logger.warn(
        `以下凭据由环境变量提供（可见于 docker inspect / 进程环境，不走 secrets.enc 加密存储）：${fields.join('、')}。建议改在后台填写，见 docs/SECURITY.md。`,
      );
    }
  }

  get(field) {
    const envName = ENV_FIELDS[field];
    if (envName && process.env[envName]) return process.env[envName];
    const v = this.data[field];
    return typeof v === 'string' && v.length > 0 ? v : '';
  }

  has(field) {
    return Boolean(this.get(field));
  }

  mustGet(field, label) {
    const value = this.get(field);
    if (!value) {
      throw new AppError('E_MISSING_SECRET', `未配置 ${label || field}，请在「设置」中填写`);
    }
    return value;
  }

  /**
   * Patch from the UI. Empty strings mean "keep the stored value" so a masked
   * form can be submitted without ever learning the secret.
   *
   * Validation happens here (not only in the UI) so an API call cannot store a
   * weak export password or reuse the master password for the export.
   */
  update(patch) {
    if (!patch || typeof patch !== 'object') return this;
    const next = { ...this.data };
    for (const field of USER_FIELDS) {
      if (!Object.prototype.hasOwnProperty.call(patch, field)) continue;
      const value = patch[field];
      if (typeof value !== 'string') continue;
      // Only a value made ENTIRELY of bullets is an untouched masked echo
      // (v1.0.3, F8): the old `includes('•')` test silently discarded any
      // real password that merely contained a bullet. And credential values
      // are stored verbatim — no trim: leading/trailing spaces can be part
      // of a password, and quietly stripping them locks the user out of
      // their own vault. Empty string still means "keep the stored value".
      if (value === '__CLEAR__') {
        delete next[field];
        continue;
      }
      if (/^•+$/.test(value)) continue; // untouched masked value echoed back
      if (!value) continue;
      next[field] = value;
    }

    if (next.exportPassword && next.exportPassword === next.bwPassword) {
      throw new AppError(
        'E_SAME_PASSWORD',
        '导出密码不能和主密码相同：保险库和备份必须由两把不同的密码保护',
      );
    }
    if (next.exportPassword && next.exportPassword.length < config.minExportPasswordLength) {
      throw new AppError(
        'E_WEAK_EXPORT_PASSWORD',
        `导出密码至少 ${config.minExportPasswordLength} 位——它是 GitHub 上密文的最后一道防线`,
      );
    }
    // Webhook / heartbeat URLs can carry secrets too (healthchecks-style
    // ping URLs, webhook tokens): plain HTTP only on loopback (v1.0.3, F5).
    for (const field of ['webhookUrl', 'healthcheckUrl']) {
      const value = next[field];
      if (value && !isSafeRemoteUrl(value)) {
        throw new AppError('E_BAD_URL', `${field === 'webhookUrl' ? 'Webhook' : '心跳'}地址必须是 https://（明文 HTTP 会泄露凭据；本机测试可用 http://localhost）`);
      }
    }
    if (next.githubToken && !/^(github_pat_|gh[pousr]_)/.test(next.githubToken) && next.githubToken.length < 20) {
      throw new AppError('E_BAD_TOKEN', 'GitHub token 格式看起来不对（fine-grained token 通常以 github_pat_ 开头）');
    }

    const previous = this.data;
    this.data = next;
    try {
      this.save();
    } catch (err) {
      this.data = previous;
      throw err;
    }
    return this;
  }

  /**
   * Replace the admin password hash and rotate the session signing secret in
   * the same atomic write, so every existing session is invalidated the moment
   * the password changes.
   */
  setAdminPassword(hash) {
    this.data.adminPasswordHash = hash;
    this.data.sessionSecret = randomBytes(32).toString('base64');
    this.save();
    return this;
  }

  setInternal(field, value) {
    if (!INTERNAL_FIELDS.includes(field)) throw new Error(`Unknown internal field ${field}`);
    this.data[field] = value;
    this.save();
    return this;
  }

  /** UI-safe view: never returns a raw secret. */
  maskedView() {
    const view = {};
    for (const field of USER_FIELDS) {
      const value = this.get(field);
      view[field] = {
        configured: Boolean(value),
        preview: value ? maskSecret(value) : '',
        source: this.sourceOf(field),
      };
    }
    view.adminPasswordSet = Boolean(this.data.adminPasswordHash);
    return view;
  }

  /** Plain object for internal consumers (notification config, bw client...). */
  raw() {
    const out = {};
    for (const field of USER_FIELDS) out[field] = this.get(field);
    return out;
  }
}

const store = new SecretStore();

module.exports = { store, USER_FIELDS, ENV_FIELDS, secretsFile: config.secretsFile };
