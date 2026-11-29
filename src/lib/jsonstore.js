'use strict';

const fs = require('node:fs');
const path = require('node:path');

function readJson(file, fallback = null) {
  try {
    const raw = fs.readFileSync(file, 'utf8');
    if (!raw.trim()) return fallback;
    return JSON.parse(raw);
  } catch (err) {
    if (err.code === 'ENOENT') return fallback;
    if (err instanceof SyntaxError) {
      // A truncated write should never take the whole app down.
      const broken = `${file}.broken-${Date.now()}`;
      try { fs.renameSync(file, broken); } catch { /* ignore */ }
      return fallback;
    }
    throw err;
  }
}

function writeJson(file, value, options = {}) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.tmp`);
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: options.mode ?? 0o600 });
  try { fs.chmodSync(tmp, options.mode ?? 0o600); } catch { /* Windows */ }
  fs.renameSync(tmp, file);
  return value;
}

function exists(file) {
  try { fs.accessSync(file); return true; } catch { return false; }
}

module.exports = { readJson, writeJson, exists };
