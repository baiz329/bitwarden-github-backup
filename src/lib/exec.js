'use strict';

const { spawn } = require('node:child_process');
const { AppError } = require('./errors');
const { truncate } = require('./format');

/**
 * Child processes inherit only what they actually need. Without this, the
 * master key, export password and GitHub token would show up in
 * /proc/<pid>/environ of every `bw` and `git` child.
 */
const ENV_ALLOW = new Set([
  'PATH', 'Path', 'HOME', 'USERPROFILE', 'TMPDIR', 'TEMP', 'TMP', 'TZ', 'LANG',
  'SystemRoot', 'windir', 'ComSpec', 'PATHEXT', 'APPDATA', 'LOCALAPPDATA',
  'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'OS',
  'SSH_AUTH_SOCK', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'no_proxy',
]);

function sanitizedEnv(source = process.env) {
  const out = {};
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    if (ENV_ALLOW.has(key) || key.startsWith('LC_') || key.startsWith('GIT_')) out[key] = value;
  }
  return out;
}

/**
 * Spawn a process and collect its output. Never uses a shell, so the bitwarden
 * master password / tokens can never be interpreted as shell syntax.
 */
function run(command, args = [], options = {}) {
  const {
    env,
    input,
    timeout = 120000,
    maxBuffer = 32 * 1024 * 1024,
    cwd,
    allowFailure = false,
  } = options;

  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(command, args, {
        cwd,
        env: { ...sanitizedEnv(), ...(env || {}) },
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (err) {
      reject(new AppError('E_SPAWN', `Cannot start ${command}: ${err.message}`, { cause: err }));
      return;
    }

    const out = [];
    const errOut = [];
    let outLen = 0;
    let errLen = 0;
    let settled = false;
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
    }, timeout);

    child.stdout.on('data', (chunk) => {
      outLen += chunk.length;
      if (outLen <= maxBuffer) out.push(chunk);
    });
    child.stderr.on('data', (chunk) => {
      errLen += chunk.length;
      if (errLen <= maxBuffer) errOut.push(chunk);
    });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new AppError('E_SPAWN', `Cannot start ${command}: ${err.message}`, { cause: err }));
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const result = {
        code: code === null ? -1 : code,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(errOut).toString('utf8'),
        timedOut,
      };
      if (timedOut && !allowFailure) {
        reject(new AppError('E_TIMEOUT', `${command} timed out after ${timeout} ms`));
        return;
      }
      if (result.code !== 0 && !allowFailure) {
        const detail = truncate((result.stderr || result.stdout || '').trim(), 600);
        reject(new AppError('E_EXIT', `${command} exited with code ${result.code}: ${detail}`));
        return;
      }
      resolve(result);
    });

    if (input !== undefined && input !== null) {
      child.stdin.on('error', () => { /* process may exit early */ });
      child.stdin.end(input);
    } else {
      child.stdin.end();
    }
  });
}

module.exports = { run, sanitizedEnv };
