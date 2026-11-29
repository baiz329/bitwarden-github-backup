'use strict';

const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const pkg = require('../package.json');

const isWin = process.platform === 'win32';
const ROOT = path.resolve(__dirname, '..');

function resolvePath(name, fallback) {
  const v = process.env[name];
  return v ? path.resolve(v) : fallback;
}

const dataDir = resolvePath('BWB_DATA_DIR', isWin ? path.join(ROOT, 'data') : '/var/data');
const keyDir = resolvePath('BWB_KEY_DIR', isWin ? path.join(ROOT, 'secrets') : '/var/key');

function port() {
  const raw = Number(process.env.BWB_PORT || 8080);
  if (!Number.isInteger(raw) || raw < 1 || raw > 65535) {
    throw new Error(`BWB_PORT 不是合法端口: ${process.env.BWB_PORT}`);
  }
  return raw;
}

const config = {
  version: pkg.version,
  name: 'bitwarden-github-backup',
  root: ROOT,
  isWin,
  dataDir,
  keyDir,
  keyFile: resolvePath('BWB_KEY_FILE', path.join(keyDir, 'master.key')),

  repoDir: path.join(dataDir, 'repo'),
  stagingDir: path.join(dataDir, 'staging'),
  runtimeDir: path.join(dataDir, 'runtime'),
  stateDir: path.join(dataDir, 'state'),
  restoreDir: path.join(dataDir, 'restore'),
  logDir: path.join(dataDir, 'logs'),
  logFile: path.join(dataDir, 'logs', 'app.log'),
  homeDir: path.join(dataDir, 'home'),

  settingsFile: path.join(dataDir, 'settings.json'),
  secretsFile: path.join(dataDir, 'secrets.enc'),
  runsFile: path.join(dataDir, 'runs.json'),
  stateFile: path.join(dataDir, 'state', 'state.json'),

  host: process.env.BWB_HOST || '127.0.0.1',
  port: port(),
  sessionHours: Math.min(720, Math.max(1, Number(process.env.BWB_SESSION_HOURS) || 12)),
  trustProxy: process.env.BWB_TRUST_PROXY === '1',
  // How many trusted proxy hops sit in front of the app. clientIp() takes the
  // address that many hops from the right of X-Forwarded-For (default 1 =
  // the address the nearest trusted proxy saw). Only meaningful with
  // BWB_TRUST_PROXY=1; set to the number of proxies (e.g. 2 for CDN + Caddy).
  trustProxyHops: Math.max(1, Number(process.env.BWB_TRUST_PROXY_HOPS) || 1),
  // auto: mark the session cookie Secure whenever the request arrived over
  // HTTPS (directly or through a trusted reverse proxy).
  cookieSecure: process.env.BWB_COOKIE_SECURE || 'auto',

  dryRun: process.env.BWB_DRY_RUN === '1',
  logLevel: process.env.BWB_LOG_LEVEL || 'info',
  tickMs: Math.max(5000, Number(process.env.BWB_TICK_MS) || 20000),
  maxRepoFileBytes: 95 * 1024 * 1024,
  minAdminPasswordLength: 10,
  minExportPasswordLength: 12,
};

/**
 * Create the writable directory layout. Directories that may contain secrets
 * are created with 0700 so a leaked directory listing reveals nothing.
 */
function ensureDirs() {
  const dirs = [
    config.dataDir, config.stagingDir, config.runtimeDir, config.stateDir,
    config.logDir, config.restoreDir, config.homeDir, config.keyDir,
  ];
  for (const dir of dirs) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  try {
    fs.chmodSync(config.dataDir, 0o700);
    fs.chmodSync(config.keyDir, 0o700);
  } catch {
    /* best effort: Windows / mounted volumes may refuse */
  }
}

function banner() {
  return `${config.name} v${config.version} (node ${process.version}, ${os.platform()}/${os.arch()})`;
}

module.exports = { config, ensureDirs, banner };
