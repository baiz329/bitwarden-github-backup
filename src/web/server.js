'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const { config } = require('../config');
const logger = require('../logger');
const {
  json, html, redirect, readJson, clientIp, serveFile, securityHeaders,
} = require('./http');
const auth = require('./auth');
const statusBuilder = require('./status');
const settingsStore = require('../store/settings');
const { store: secretsStore } = require('../store/secrets');
const runs = require('../store/runs');
const scheduler = require('../scheduler');
const backup = require('../core/backup');
const watchdog = require('../core/watchdog');
const notify = require('../core/notify');
const { AppError } = require('../lib/errors');

const PUBLIC_DIR = path.join(__dirname, 'public');
const PAGES = new Set(['/', '/settings', '/history', '/restore']);

function readPublic(name) {
  return fs.readFileSync(path.join(PUBLIC_DIR, name), 'utf8');
}

function settingsPayload() {
  const { settings, locked } = settingsStore.resolve();
  return {
    settings,
    locked,
    secrets: secretsStore.maskedView(),
    env: {
      cron: Boolean(locked.scheduleCron),
      repo: Boolean(locked.repo),
      serverUrl: Boolean(locked.serverUrl),
    },
  };
}

function requireAuth(req, res) {
  const session = auth.session(req);
  if (!session) {
    json(res, 401, { error: '未登录', code: 'E_UNAUTHORIZED' });
    return null;
  }
  return session;
}

function safeRepoPath(relative) {
  const target = path.resolve(config.repoDir, relative || '');
  const root = path.resolve(config.repoDir);
  if (target !== root && !target.startsWith(root + path.sep)) {
    throw new AppError('E_PATH', '非法路径');
  }
  const rel = path.relative(root, target).split(path.sep).join('/');
  // Only backup artefacts and the heartbeat file may be downloaded. This keeps
  // .git/ internals and anything else in the clone out of reach. Checked
  // before existence so an illegal path is always a 400, never a 404.
  const { settings } = settingsStore.resolve();
  const folder = settingsStore.sanitizeFolder(settings.repo.folder);
  if (rel !== 'last-run.json' && rel !== `${folder}` && !rel.startsWith(`${folder}/`)) {
    throw new AppError('E_PATH', '只允许下载备份目录内的文件');
  }
  // A symlink committed to the repository must not become a local file read.
  let real;
  try { real = fs.realpathSync(target); } catch {
    // Missing file (404), not an illegal path (400): the distinction matters
    // for the UI and for the audit trail.
    throw new AppError('E_NOT_FOUND', '文件不存在', { statusCode: 404 });
  }
  const realRoot = fs.realpathSync(root);
  if (real !== realRoot && !real.startsWith(realRoot + path.sep)) {
    throw new AppError('E_PATH', '非法路径');
  }
  return target;
}

const setupHits = new Map();
function allowSetup(ip) {
  const now = Date.now();
  const rec = setupHits.get(ip) || { count: 0, since: now };
  if (now - rec.since > 60000) { rec.count = 0; rec.since = now; }
  rec.count += 1;
  setupHits.set(ip, rec);
  if (setupHits.size > 2000) setupHits.clear();
  return rec.count <= 5;
}

async function handleApi(req, res, urlpath, url) {
  const method = req.method.toUpperCase();

  if (urlpath === '/api/session' && method === 'GET') {
    return json(res, 200, {
      initialized: auth.isInitialized(),
      authenticated: Boolean(auth.session(req)),
      dryRun: config.dryRun,
      version: config.version,
    });
  }

  if (urlpath === '/api/login' && method === 'POST') {
    if (req.headers['x-requested-with'] !== 'bwb') {
      return json(res, 403, { error: '缺少请求标识（CSRF 保护）', code: 'E_CSRF' });
    }
    const body = await readJson(req, 64 * 1024);
    await auth.login(String(body.password || ''), clientIp(req, config.trustProxy, config.trustProxyHops));
    auth.issueSession(req, res);
    logger.info('管理员登录成功');
    return json(res, 200, { ok: true });
  }

  if (urlpath === '/api/setup' && method === 'POST') {
    if (req.headers['x-requested-with'] !== 'bwb') {
      return json(res, 403, { error: '缺少请求标识（CSRF 保护）', code: 'E_CSRF' });
    }
    if (!allowSetup(clientIp(req, config.trustProxy, config.trustProxyHops))) {
      return json(res, 429, { error: '请求过于频繁，请稍后再试', code: 'E_RATE' });
    }
    const body = await readJson(req, 64 * 1024);
    await auth.setup(String(body.password || ''));
    auth.issueSession(req, res);
    logger.info('管理员密码初始化完成');
    return json(res, 200, { ok: true });
  }

  if (urlpath === '/api/logout' && method === 'POST') {
    auth.clearSession(res);
    return json(res, 200, { ok: true });
  }

  // Everything below requires an authenticated admin session.
  if (!requireAuth(req, res)) return undefined;

  if (method !== 'GET' && req.headers['x-requested-with'] !== 'bwb') {
    return json(res, 403, { error: '缺少请求标识（CSRF 保护）', code: 'E_CSRF' });
  }

  if (urlpath === '/api/status' && method === 'GET') {
    return json(res, 200, await statusBuilder.build());
  }

  if (urlpath === '/api/password' && method === 'PUT') {
    const body = await readJson(req, 64 * 1024);
    await auth.changePassword(String(body.current || ''), String(body.next || ''));
    // The change rotated the session secret, so issue a fresh cookie.
    auth.issueSession(req, res);
    return json(res, 200, { ok: true });
  }

  if (urlpath === '/api/settings' && method === 'GET') {
    return json(res, 200, settingsPayload());
  }

  if (urlpath === '/api/settings' && method === 'PUT') {
    const body = await readJson(req, 256 * 1024);
    const patch = body.settings && typeof body.settings === 'object' ? JSON.parse(JSON.stringify(body.settings)) : {};
    const { locked } = settingsStore.resolve();
    if (locked.scheduleCron) { delete patch.schedule?.cron; delete patch.schedule?.mode; }
    if (locked.repo) delete patch.repo;
    if (locked.serverUrl) { if (patch.bw) delete patch.bw.serverUrl; }

    // Validate both halves before persisting either one, so a rejected secret
    // cannot leave the settings half-saved.
    if (Object.keys(patch).length) settingsStore.preview(patch);
    if (body.secrets && typeof body.secrets === 'object') {
      if (body.secrets.exportPassword
        && body.secrets.exportPassword !== body.secrets.exportPasswordConfirm) {
        return json(res, 400, {
          error: '两次输入的导出密码不一致',
          code: 'E_CONFIRM',
        });
      }
      secretsStore.update(body.secrets);
    }
    if (Object.keys(patch).length) settingsStore.save(patch);
    scheduler.refresh();
    logger.info('设置已通过后台更新');
    return json(res, 200, settingsPayload());
  }

  if (urlpath === '/api/backup' && method === 'POST') {
    if (backup.isRunning()) {
      return json(res, 409, { error: '已有备份任务正在执行', code: 'E_BUSY' });
    }
    scheduler.trigger('manual').catch((err) => logger.error(`手动备份异常: ${err.message}`));
    return json(res, 202, { started: true });
  }

  if (urlpath === '/api/notify/test' && method === 'POST') {
    const { settings } = settingsStore.resolve();
    const secrets = secretsStore.raw();
    const result = await notify.notify({
      settings,
      secrets,
      event: 'test',
      title: '🔔 测试通知',
      message: `这是一条来自 bitwarden-github-backup 的测试通知。\n时间：${new Date().toLocaleString()}`,
      meta: { test: true },
    });
    if (result.skipped) {
      return json(res, 400, { error: `没有可用的通知渠道（${result.reason}）`, code: 'E_NO_NOTIFY' });
    }
    return json(res, 200, result);
  }

  if (urlpath === '/api/watchdog/check' && method === 'POST') {
    const { settings } = settingsStore.resolve();
    const secrets = secretsStore.raw();
    const result = await watchdog.reverseCheck({ settings, secrets, force: true });
    return json(res, 200, result);
  }

  if (urlpath === '/api/heartbeat/test' && method === 'POST') {
    const secrets = secretsStore.raw();
    if (!secrets.healthcheckUrl) {
      return json(res, 400, { error: '未配置心跳地址', code: 'E_NO_HEARTBEAT' });
    }
    const result = await watchdog.pingHeartbeat(secrets.healthcheckUrl, true);
    return json(res, 200, result);
  }

  if (urlpath === '/api/runs' && method === 'GET') {
    const limit = Number(url.searchParams.get('limit') || 50);
    return json(res, 200, { runs: runs.list(limit).map(statusBuilder.summarizeRun) });
  }

  if (urlpath.startsWith('/api/runs/') && method === 'GET') {
    let id;
    try { id = decodeURIComponent(urlpath.slice('/api/runs/'.length)); } catch {
      return json(res, 400, { error: '非法的记录 ID', code: 'E_BAD_ID' });
    }
    const run = runs.get(id);
    if (!run) return json(res, 404, { error: '记录不存在' });
    return json(res, 200, run);
  }

  if (urlpath === '/api/logs' && method === 'GET') {
    const limit = Math.min(400, Number(url.searchParams.get('limit') || 200));
    return json(res, 200, { lines: logger.tail(limit) });
  }

  if (urlpath === '/api/versions' && method === 'GET') {
    const { settings } = settingsStore.resolve();
    return json(res, 200, {
      versions: backup.listVersions(settings),
      repo: { url: settings.repo.url, branch: settings.repo.branch, folder: settings.repo.folder },
    });
  }

  if (urlpath === '/api/versions/verify' && method === 'POST') {
    const body = await readJson(req, 64 * 1024);
    const target = safeRepoPath(String(body.path || ''));
    return json(res, 200, backup.verifyBackupFile(target));
  }

  if (urlpath === '/api/download' && method === 'GET') {
    const target = safeRepoPath(url.searchParams.get('path') || '');
    if (!fs.existsSync(target)) return json(res, 404, { error: '文件不存在' });
    return serveFile(res, target, { download: true });
  }

  return json(res, 404, { error: 'not found' });
}

async function handle(req, res) {
  securityHeaders(res);
  if (auth.wantsSecureCookie(req)) {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const urlpath = url.pathname;
  const method = req.method.toUpperCase();

  try {
    if (method === 'GET' && urlpath === '/healthz') {
      return json(res, 200, {
        status: 'ok',
        version: config.version,
        uptime: Math.floor(process.uptime()),
        running: backup.isRunning(),
        dryRun: config.dryRun,
      });
    }

    if (method === 'GET' && urlpath === '/favicon.ico') {
      res.writeHead(204);
      return res.end();
    }

    if (method === 'GET' && urlpath.startsWith('/assets/')) {
      const rel = urlpath.replace('/assets/', '');
      if (rel.includes('..')) return json(res, 404, { error: 'not found' });
      return serveFile(res, path.join(PUBLIC_DIR, 'assets', rel), { cache: true, req });
    }

    if (method === 'GET' && (urlpath === '/login' || urlpath === '/setup')) {
      const initialized = auth.isInitialized();
      if (urlpath === '/setup' && initialized) return redirect(res, '/login');
      return html(res, 200, readPublic(initialized ? 'login.html' : 'setup.html'));
    }

    if (urlpath.startsWith('/api/')) return await handleApi(req, res, urlpath, url);

    if (method === 'GET' && PAGES.has(urlpath)) {
      if (!auth.session(req)) return redirect(res, '/login');
      return html(res, 200, readPublic('app.html'));
    }

    if (method === 'GET') return redirect(res, '/');
    return json(res, 405, { error: 'method not allowed' });
  } catch (err) {
    const statusCode = err.statusCode
      || (err.code === 'E_LOCKED' || err.code === 'E_RATE' ? 429 : 0)
      || (err instanceof AppError ? 400 : 500);
    if (statusCode >= 500) logger.error(`HTTP ${method} ${urlpath} 失败: ${err.message}`);
    return json(res, statusCode, {
      error: statusCode >= 500 ? '服务器内部错误' : (err.message || '请求失败'),
      code: err.code || 'E_INTERNAL',
    });
  }
}

function createServer() {
  const server = http.createServer((req, res) => {
    handle(req, res).catch((err) => {
      logger.error(`未捕获的请求错误: ${err.message}`);
      if (!res.headersSent) json(res, 500, { error: '服务器内部错误' });
      else res.end();
    });
  });
  server.headersTimeout = 20000;
  server.requestTimeout = 60000;
  return server;
}

module.exports = { createServer, handle };
