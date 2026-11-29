'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { config } = require('./config');

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
const MAX_BUFFER = 400;
const MAX_FILE_BYTES = 2 * 1024 * 1024;

const buffer = [];
const secrets = new Set();
let listeners = [];
let fileReady = false;

function registerSecret(value) {
  const v = String(value || '');
  if (v.length >= 6) secrets.add(v);
}

const PATTERNS = [
  [/gh[pousr]_[A-Za-z0-9]{10,}/g, 'gh***'],
  [/github_pat_[A-Za-z0-9_]{20,}/g, 'github_pat_***'],
  [/(Bearer\s+)[A-Za-z0-9._\-+/=]{8,}/gi, '$1***'],
  [/([?&](?:token|key|password|apikey|secret)=)[^&\s"']+/gi, '$1***'],
  [/(https?:\/\/[^:@/\s]+:)[^@\s]+@/gi, '$1***@'],
  [/x-access-token:[^@\s"']+/gi, 'x-access-token:***'],
  [/("password"\s*:\s*")[^"]*"/gi, '$1***"'],
  [/(--password[\s=]+)[^\s"']+/gi, '$1***'],
];

function redact(text) {
  let out = String(text);
  for (const secret of secrets) {
    if (secret && out.includes(secret)) out = out.split(secret).join('***');
  }
  for (const [re, replacement] of PATTERNS) out = out.replace(re, replacement);
  return out;
}

function rotateIfNeeded() {
  try {
    const stat = fs.statSync(config.logFile);
    if (stat.size < MAX_FILE_BYTES) return;
    fs.renameSync(config.logFile, `${config.logFile}.1`);
  } catch {
    /* no file yet */
  }
}

function writeLine(line) {
  try {
    if (!fileReady) {
      fs.mkdirSync(path.dirname(config.logFile), { recursive: true, mode: 0o700 });
      fileReady = true;
    }
    rotateIfNeeded();
    fs.appendFileSync(config.logFile, `${line}\n`, { mode: 0o600 });
  } catch {
    /* logging must never break a backup run */
  }
}

function log(level, message, meta) {
  if (LEVELS[level] < LEVELS[config.logLevel || 'info']) return;
  const ts = new Date().toISOString();
  let text = redact(message);
  if (meta !== undefined) {
    try {
      text += ` ${redact(typeof meta === 'string' ? meta : JSON.stringify(meta))}`;
    } catch {
      text += ' [unserialisable meta]';
    }
  }
  const line = `${ts} ${level.toUpperCase().padEnd(5)} ${text}`;
  const entry = { ts, level, message: text };
  buffer.push(entry);
  if (buffer.length > MAX_BUFFER) buffer.splice(0, buffer.length - MAX_BUFFER);
  if (level !== 'debug' || config.logLevel === 'debug') {
    // eslint-disable-next-line no-console
    console[level === 'debug' ? 'log' : level === 'warn' ? 'warn' : level === 'error' ? 'error' : 'log'](line);
  }
  writeLine(line);
  for (const fn of listeners) {
    try { fn(entry); } catch { /* ignore */ }
  }
}

const logger = {
  debug: (msg, meta) => log('debug', msg, meta),
  info: (msg, meta) => log('info', msg, meta),
  warn: (msg, meta) => log('warn', msg, meta),
  error: (msg, meta) => log('error', msg, meta),
  registerSecret,
  redact,
  tail: (limit = 200) => buffer.slice(-limit),
  onLine: (fn) => {
    listeners.push(fn);
    return () => { listeners = listeners.filter((f) => f !== fn); };
  },
};

module.exports = logger;
