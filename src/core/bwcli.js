'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { run } = require('../lib/exec');
const { AppError } = require('../lib/errors');
const { config } = require('../config');
const { deriveKey } = require('../lib/crypto');
const { truncate } = require('../lib/format');
const logger = require('../logger');

const TIMEOUTS = { status: 30000, login: 60000, unlock: 60000, sync: 180000, export: 300000, attach: 120000 };

function normalizeServerUrl(url) {
  return String(url || '').trim().replace(/\/+$/, '').toLowerCase();
}


function mapBwError(err, stage) {
  if (err instanceof AppError && err.code !== 'E_EXIT' && err.code !== 'E_SPAWN') return err;
  const msg = `${err.message || ''} ${err.cause?.message || ''}`;
  if (/ENOENT|not found|E_SPAWN/i.test(msg)) {
    return new AppError('E_BW_MISSING', '找不到 bw 命令，请确认 Bitwarden CLI 已安装并在 PATH 中');
  }
  if (/username or password is incorrect|invalid_grant|invalid username or password/i.test(msg)) {
    return new AppError('E_BW_AUTH', 'Bitwarden 登录失败：主密码或 API Key（client_id / client_secret）不正确');
  }
  if (/two-step|two factor|2fa/i.test(msg)) {
    return new AppError('E_BW_2FA', '该账号启用了两步验证，请先用 API Key 关闭或使用应用密码');
  }
  if (/vault is locked/i.test(msg)) {
    return new AppError('E_BW_LOCKED', '密码库处于锁定状态，解锁失败，请检查主密码');
  }
  if (/failed to decrypt|mac check|corrupt|unsupported|requires.*version/i.test(msg)) {
    return new AppError(
      'E_BW_COMPAT',
      'bw CLI 与密码库服务版本不兼容（新版 CLI 需要 Vaultwarden 1.37.4+），请对齐版本后重试',
    );
  }
  return new AppError('E_BW', `bw ${stage} 失败：${truncate(msg.replace(/\s+/g, ' '), 300)}`);
}

class BwClient {
  constructor(options = {}) {
    this.cliPath = options.cliPath || 'bw';
    // Extra argv placed before the bw subcommand, e.g. [fake-bw.js] when the
    // CLI is node itself. Tests use it to run a fake bw as
    // `node fake-bw.js` (an extensionless shebang script cannot be spawned
    // directly on Windows). Production never sets this.
    this.cliArgs = Array.isArray(options.cliArgs) ? options.cliArgs : [];
    this.serverUrl = options.serverUrl || '';
    this.clientId = options.clientId || '';
    this.clientSecret = options.clientSecret || '';
    this.masterPassword = options.masterPassword || '';
    this.exportPassword = options.exportPassword || '';
    this.home = options.home || config.homeDir;
    this.session = null;
    this.version = null;
  }

  baseEnv() {
    return {
      HOME: this.home,
      USERPROFILE: this.home,
      XDG_CONFIG_HOME: path.join(this.home, '.config'),
      BITWARDENCLI_APPDATA_DIR: path.join(this.home, '.config', 'Bitwarden CLI'),
      NO_COLOR: '1',
      // bw is itself a Node app: forward a custom CA bundle so a
      // self-hosted Vaultwarden behind a private CA (or a test instance
      // with a self-signed cert) can be reached. Without this the bw
      // child rejects the server cert at the first network call (sync).
      // Found by the 2026-11-27 OCI2 end-to-end run.
      ...(process.env.NODE_EXTRA_CA_CERTS ? { NODE_EXTRA_CA_CERTS: process.env.NODE_EXTRA_CA_CERTS } : {}),
    };
  }

  /** The session key goes through BW_SESSION, never argv (/proc/<pid>/cmdline). */
  sessionEnv() {
    return this.session ? { BW_SESSION: this.session } : {};
  }

  /**
   * Pre-create the CLI's app-data directory with 0700 and tighten any session
   * file it already wrote, so the unlocked session is never world-readable
   * through the default umask. Called before any bw command that can write
   * under this home directory, and again after unlock (bw creates data.json
   * during unlock).
   */
  ensureAppDataDir() {
    const appData = path.join(this.home, '.config', 'Bitwarden CLI');
    try {
      fs.mkdirSync(appData, { recursive: true, mode: 0o700 });
      fs.chmodSync(path.join(this.home, '.config'), 0o700);
      fs.chmodSync(appData, 0o700);
      const dataFile = path.join(appData, 'data.json');
      if (fs.existsSync(dataFile)) fs.chmodSync(dataFile, 0o600);
    } catch { /* Windows / read-only home: best effort */ }
  }

  /** Strip anything that looks like one of our own secrets from a message. */
  scrub(text) {
    let out = String(text || '');
    for (const secret of [this.masterPassword, this.clientSecret, this.session, this.exportPassword]) {
      if (secret && secret.length >= 6) out = out.split(secret).join('***');
    }
    return out;
  }

  /** Error text for a failed bw call: stderr only, never stdout. The plaintext
   *  export body lives on stdout, so concatenating stdout here would leak
   *  vault content into logs, runs.json and the pushed last-run.json. */
  errorText(res) {
    const err = String(res.stderr || '').trim();
    return err || `bw 退出码 ${res.code}`;
  }

  async exec(args, { timeout = 60000, allowFailure = false, extraEnv = {} } = {}) {
    try {
      return await run(this.cliPath, [...this.cliArgs, ...args], {
        env: { ...this.baseEnv(), ...extraEnv },
        timeout,
        allowFailure,
        maxBuffer: 64 * 1024 * 1024,
      });
    } catch (err) {
      if (err && err.message) err.message = this.scrub(err.message);
      throw err;
    }
  }

  async cliVersion() {
    if (this.version) return this.version;
    const res = await this.exec(['--version'], { allowFailure: true, timeout: 20000 });
    this.version = res.code === 0 ? res.stdout.trim() : 'unknown';
    return this.version;
  }

  async status() {
    const res = await this.exec(['status'], { allowFailure: true, timeout: TIMEOUTS.status });
    let parsed = null;
    try { parsed = JSON.parse(res.stdout); } catch { /* older versions print text */ }
    const text = res.stdout.trim();
    if (!parsed) {
      const state = /unlocked/i.test(text) ? 'unlocked' : /locked/i.test(text) ? 'locked' : 'unauthenticated';
      return { status: state, userEmail: null, serverUrl: this.serverUrl || null, raw: text };
    }
    return {
      status: parsed.status || 'unauthenticated',
      userEmail: parsed.userEmail || null,
      userId: parsed.userId || null,
      serverUrl: parsed.serverUrl || null,
      lastSync: parsed.lastSync || null,
      raw: parsed,
    };
  }

  async ensureServer() {
    if (!this.serverUrl) return;
    // bw refuses `config server` while logged in ("Logout required before
    // server config update"), even when the URL is unchanged -- so skip the
    // call when the profile already points at the same server. Found by the
    // 2026-11-27 OCI2 end-to-end run (shared bw profile pre-logged-in).
    try {
      const current = await this.status();
      if (current.serverUrl && normalizeServerUrl(current.serverUrl) === normalizeServerUrl(this.serverUrl)) {
        return;
      }
    } catch { /* fall through and try config server */ }
    const res = await this.exec(['config', 'server', this.serverUrl], { allowFailure: true, timeout: 30000 });
    if (res.code !== 0) {
      throw mapBwError(
        new AppError('E_EXIT', this.errorText(res)),
        'config server',
      );
    }
  }

  async ensureLogin() {
    this.ensureAppDataDir();
    const current = await this.status();
    if (current.status !== 'unauthenticated') return current;

    if (!this.clientId || !this.clientSecret) {
      throw new AppError('E_BW_NO_KEY', '密码库未登录，且没有配置 API Key（client_id / client_secret）');
    }
    const res = await this.exec(['login', '--apikey'], {
      timeout: TIMEOUTS.login,
      allowFailure: true,
      extraEnv: { BW_CLIENTID: this.clientId, BW_CLIENTSECRET: this.clientSecret },
    });
    const output = `${res.stdout}${res.stderr}`;
    if (res.code !== 0 && !/already logged in/i.test(output)) {
      throw mapBwError(new AppError('E_EXIT', this.errorText(res)), 'login');
    }
    logger.info('已使用 API Key 登录密码库');
    return this.status();
  }

  async unlock() {
    if (!this.masterPassword) throw new AppError('E_MISSING_SECRET', '未配置主密码');
    this.ensureAppDataDir();
    const res = await this.exec(['unlock', '--passwordenv', 'BW_PASSWORD', '--raw'], {
      timeout: TIMEOUTS.unlock,
      allowFailure: true,
      extraEnv: { BW_PASSWORD: this.masterPassword },
    });
    const session = res.stdout.trim();
    if (res.code !== 0 || !session || /\s/.test(session)) {
      throw mapBwError(new AppError('E_EXIT', this.errorText(res)), 'unlock');
    }
    this.session = session;
    this.ensureAppDataDir();
    logger.debug(`密码库已解锁（session 长度 ${session.length}）`);
    return session;
  }

  requireSession() {
    if (!this.session) throw new AppError('E_BW_LOCKED', '密码库尚未解锁');
    return this.session;
  }

  async sync() {
    const res = await this.exec(['sync'], {
      timeout: TIMEOUTS.sync,
      allowFailure: true,
      extraEnv: this.sessionEnv(),
    });
    if (res.code !== 0) throw mapBwError(new AppError('E_EXIT', this.errorText(res)), 'sync');
  }

  /** Organizations the logged-in account belongs to. `bw export` without
   *  --organizationid only exports the personal vault, so the backup loop
   *  must enumerate orgs explicitly or their items are silently lost. */
  async listOrganizations() {
    this.requireSession();
    const res = await this.exec(['list', 'organizations'], {
      timeout: TIMEOUTS.status,
      allowFailure: true,
      extraEnv: this.sessionEnv(),
    });
    if (res.code !== 0) {
      throw mapBwError(new AppError('E_EXIT', this.errorText(res)), 'list organizations');
    }
    try {
      const parsed = JSON.parse(res.stdout);
      if (!Array.isArray(parsed)) throw new Error('not an array');
      return parsed
        .map((o) => ({ id: String(o.id || ''), name: String(o.name || o.id || '') }))
        .filter((o) => o.id);
    } catch (err) {
      throw new AppError('E_BW_EXPORT', 'bw list organizations 返回的内容不是合法 JSON', { cause: err });
    }
  }

  /**
   * Plaintext export is read from stdout only (`--raw`): without it the CLI
   * writes `bitwarden_export_<timestamp>.json` into the process working
   * directory and stdout is just a "Saved ..." line — which both breaks the
   * fingerprint step (JSON.parse fails) and leaves a full plaintext vault on
   * disk. The JSON is parsed in memory and the reference dropped as soon as
   * the fingerprint is computed; it is never written to disk by us.
   */
  async exportPlain(organizationId) {
    this.requireSession();
    const args = ['export', '--format', 'json', '--raw'];
    if (organizationId) args.push('--organizationid', organizationId);
    const res = await this.exec(args, {
      timeout: TIMEOUTS.export,
      allowFailure: true,
      extraEnv: this.sessionEnv(),
    });
    if (res.code !== 0) throw mapBwError(new AppError('E_EXIT', this.errorText(res)), 'export');
    try {
      return JSON.parse(res.stdout);
    } catch (err) {
      throw new AppError('E_BW_EXPORT', 'bw export 返回的内容不是合法 JSON', { cause: err });
    }
  }

  async exportEncrypted(outputPath, exportPassword, organizationId) {
    if (!exportPassword) throw new AppError('E_MISSING_SECRET', '未配置导出加密口令');
    fs.mkdirSync(path.dirname(outputPath), { recursive: true, mode: 0o700 });
    this.requireSession();
    // Limitation of the official CLI: `bw export` only accepts the password as
    // an argument. It is never logged, never written by us, and the process
    // runs without a shell; see docs/SECURITY.md for the residual risk.
    // Verified 2026-11-27 against @bitwarden/cli 2026.11.1 (`bw export
    // --help`): there is no --passwordenv option for export.
    const args = ['export', '--format', 'encrypted_json', '--output', outputPath, '--password', exportPassword];
    if (organizationId) args.push('--organizationid', organizationId);
    const res = await this.exec(
      args,
      { timeout: TIMEOUTS.export, allowFailure: true, extraEnv: this.sessionEnv() },
    );
    if (res.code !== 0 || !fs.existsSync(outputPath)) {
      // A half-written export must never be mistaken for a usable backup.
      try { fs.rmSync(outputPath, { force: true }); } catch { /* ignore */ }
      throw mapBwError(new AppError('E_EXIT', this.scrub(this.errorText(res))), 'export');
    }
    try { fs.chmodSync(outputPath, 0o600); } catch { /* Windows */ }
    return { bytes: fs.statSync(outputPath).size };
  }

  async getAttachment(itemId, attachmentId, outFile) {
    fs.mkdirSync(path.dirname(outFile), { recursive: true, mode: 0o700 });
    this.requireSession();
    const res = await this.exec(
      ['get', 'attachment', attachmentId, '--itemid', itemId, '--output', outFile],
      { timeout: TIMEOUTS.attach, allowFailure: true, extraEnv: this.sessionEnv() },
    );
    if (res.code !== 0 || !fs.existsSync(outFile)) {
      throw mapBwError(new AppError('E_EXIT', this.errorText(res)), 'get attachment');
    }
    // Attachments are plaintext on disk until the archive is encrypted.
    try { fs.chmodSync(outFile, 0o600); } catch { /* Windows */ }
    return outFile;
  }

  /**
   * Import a password-protected export. The account must already be logged in
   * and unlocked; importing into a non-empty vault creates duplicates.
   *
   * `bw import` accepts `--passwordenv`, so the export password travels in
   * the child environment and never appears in the process list — unlike
   * `bw export`, which has no such option (see docs/SECURITY.md).
   */
  async importPasswordProtected(filePath, exportPassword, organizationId) {
    this.requireSession();
    if (!fs.existsSync(filePath)) throw new AppError('E_NOT_FOUND', `文件不存在: ${filePath}`);
    const args = ['import', 'bitwardenpasswordprotected', '--passwordenv', 'BW_EXPORT_PASSWORD'];
    if (organizationId) args.push('--organizationid', organizationId);
    args.push(filePath);
    const res = await this.exec(
      args,
      {
        timeout: 30 * 60000,
        allowFailure: true,
        extraEnv: { ...this.sessionEnv(), BW_EXPORT_PASSWORD: exportPassword },
      },
    );
    if (res.code !== 0) {
      throw mapBwError(new AppError('E_EXIT', this.scrub(this.errorText(res))), 'import');
    }
    return res.stdout.trim();
  }

  async lock() {
    if (!this.session) return;
    await this.exec(['lock'], { allowFailure: true, timeout: 20000 });
    this.session = null;
  }
}

/** Local, offline stand-in used by tests, `--dry-run` and the restore drill. */
class DryRunBwClient extends BwClient {
  constructor(options = {}) {
    super(options);
    this.version = 'dry-run';
  }

  async status() {
    return { status: 'unlocked', userEmail: 'demo@example.com', serverUrl: this.serverUrl || 'https://vault.example.com', lastSync: new Date().toISOString() };
  }

  async ensureServer() { /* no-op */ }

  async ensureLogin() { return this.status(); }

  async unlock() {
    this.session = 'dry-run-session';
    return this.session;
  }

  async sync() { /* no-op */ }

  /** Dry-run org support is opt-in (BWB_DRY_RUN_ORG=1) so the default dry run
   *  stays exactly one vault file, matching the existing integration tests. */
  async listOrganizations() {
    if (process.env.BWB_DRY_RUN_ORG !== '1') return [];
    return [{ id: 'org-00000000-0000-0000-0000-000000000001', name: '测试组织' }];
  }

  async exportPlain(organizationId) {
    if (organizationId) {
      return {
        encrypted: false,
        folders: [],
        collections: [{ id: 'coll-00000000-0000-0000-0000-000000000001', name: '共享', organizationId }],
        items: [
          {
            id: 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee',
            organizationId,
            collectionIds: ['coll-00000000-0000-0000-0000-000000000001'],
            type: 1,
            name: '组织共享账号',
            login: { username: 'org-user', password: 'org-secret' },
          },
          {
            id: 'ffffffff-ffff-ffff-ffff-ffffffffffff',
            organizationId,
            collectionIds: ['coll-00000000-0000-0000-0000-000000000001'],
            type: 1,
            name: '组织服务器',
            login: { username: 'org-admin', password: 'org-secret-2' },
          },
        ],
      };
    }
    const mutate = process.env.BWB_DRY_RUN_CHANGE === '1';
    const stamp = mutate ? new Date().toISOString() : 'stable';
    const now = new Date().toISOString();
    return {
      encrypted: false,
      folders: [
        { id: '11111111-1111-1111-1111-111111111111', name: '个人' },
        { id: '22222222-2222-2222-2222-222222222222', name: '工作' },
      ],
      items: [
        {
          id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
          organizationId: null,
          folderId: '22222222-2222-2222-2222-222222222222',
          type: 1,
          reprompt: 0,
          name: '示例站点 A',
          notes: `dry-run 演示条目 ${stamp}`,
          favorite: false,
          login: {
            uris: [{ match: null, uri: 'https://example.com' }],
            username: 'demo@example.com',
            password: 'correct-horse-battery-staple',
            totp: null,
          },
          collectionIds: null,
          revisionDate: now,
          creationDate: '2026-01-01T00:00:00.000Z',
        },
        {
          id: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
          organizationId: null,
          folderId: '11111111-1111-1111-1111-111111111111',
          type: 2,
          reprompt: 0,
          name: '安全笔记',
          notes: '用于测试指纹计算的固定内容',
          secureNote: { type: 0 },
          favorite: true,
          collectionIds: null,
          revisionDate: now,
          creationDate: '2026-01-02T00:00:00.000Z',
        },
        {
          id: 'cccccccc-cccc-cccc-cccc-cccccccccccc',
          organizationId: null,
          folderId: '22222222-2222-2222-2222-222222222222',
          type: 3,
          reprompt: 0,
          name: '测试卡',
          notes: '',
          card: {
            cardholderName: 'DEMO USER',
            brand: 'Visa',
            number: '4111111111111111',
            expMonth: '12',
            expYear: '2030',
            code: '123',
          },
          favorite: false,
          attachments: [
            { id: 'dddddddd-dddd-dddd-dddd-dddddddddddd', fileName: 'notes.txt', size: 42, sizeName: '42 B', url: `https://vault.example.com/attachments/${Date.now()}` },
          ],
          collectionIds: null,
          revisionDate: now,
          creationDate: '2026-01-03T00:00:00.000Z',
        },
      ],
    };
  }

  async exportEncrypted(outputPath, exportPassword, organizationId) {
    const payload = Buffer.from(JSON.stringify(await this.exportPlain(organizationId)), 'utf8');
    const salt = crypto.randomBytes(16);
    const iv = crypto.randomBytes(12);
    const key = await deriveKey(exportPassword, salt, 32);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const body = Buffer.concat([cipher.update(payload), cipher.final()]);
    const envelope = {
      encrypted: true,
      passwordProtected: true,
      encoding: 'bwb-dryrun/1',
      salt: salt.toString('base64'),
      iv: iv.toString('base64'),
      tag: cipher.getAuthTag().toString('base64'),
      data: body.toString('base64'),
    };
    fs.mkdirSync(path.dirname(outputPath), { recursive: true, mode: 0o700 });
    fs.writeFileSync(outputPath, JSON.stringify(envelope), { mode: 0o600 });
    return { bytes: fs.statSync(outputPath).size };
  }

  async getAttachment(itemId, attachmentId, outFile) {
    fs.mkdirSync(path.dirname(outFile), { recursive: true, mode: 0o700 });
    fs.writeFileSync(outFile, `dry-run attachment ${attachmentId}\n`, { mode: 0o600 });
    return outFile;
  }

  async importPasswordProtected(filePath, exportPassword, organizationId) {
    if (!fs.existsSync(filePath)) throw new AppError('E_NOT_FOUND', `文件不存在: ${filePath}`);
    const target = organizationId ? `（组织 ${organizationId}）` : '';
    return `dry-run: 已模拟导入 ${path.basename(filePath)}${target}`;
  }

  async lock() { this.session = null; }
}

function createBwClient(settings, secrets) {
  const options = {
    cliPath: settings.bw.cliPath || 'bw',
    serverUrl: settings.bw.serverUrl,
    clientId: secrets.bwClientId,
    clientSecret: secrets.bwClientSecret,
    masterPassword: secrets.bwPassword,
    exportPassword: secrets.exportPassword,
  };
  return config.dryRun ? new DryRunBwClient(options) : new BwClient(options);
}

module.exports = { BwClient, DryRunBwClient, createBwClient, mapBwError };
