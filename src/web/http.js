'use strict';

const fs = require('node:fs');
const path = require('node:path');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

function securityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  );
}

function json(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

function html(res, status, body) {
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

function redirect(res, location, status = 303) {
  res.writeHead(status, { location, 'cache-control': 'no-store' });
  res.end();
}

function readBody(req, limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let rejected = false;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        if (!rejected) {
          rejected = true;
          // Do NOT destroy the socket here: the handler still has to answer
          // 413, and a destroyed socket drops the response before the client
          // sees it. Just stop storing and let the rest of the body drain.
          reject(Object.assign(new Error('请求体过大'), { statusCode: 413, code: 'E_BODY_TOO_LARGE' }));
        }
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => { if (!rejected) resolve(Buffer.concat(chunks).toString('utf8')); });
    req.on('error', reject);
  });
}

async function readJson(req, limit) {
  const type = String(req.headers['content-type'] || '').toLowerCase();
  if (!type.startsWith('application/json')) {
    // A cross-site HTML form can only send urlencoded/plain/text bodies.
    throw Object.assign(new Error('请求必须是 application/json'), { statusCode: 415, code: 'E_WRONG_CONTENT_TYPE' });
  }
  const text = await readBody(req, limit);
  if (!text.trim()) return {};
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw Object.assign(new Error('请求体不是合法 JSON'), { statusCode: 400, code: 'E_BAD_JSON' });
  }
  // `null`, `[]` and scalars are valid JSON but not a request object; treat
  // them as an empty body instead of crashing on body.password (500).
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
}

function parseCookies(header) {
  const out = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const key = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (!key) continue;
    try { out[key] = decodeURIComponent(value); } catch { out[key] = value; }
  }
  return out;
}

function getCookie(req, name) {
  return parseCookies(req.headers.cookie)[name] || null;
}

function setCookie(res, name, value, options = {}) {
  const parts = [`${name}=${encodeURIComponent(value)}`];
  parts.push(`Path=${options.path || '/'}`);
  parts.push('HttpOnly');
  parts.push('SameSite=Strict');
  if (options.maxAge !== undefined) parts.push(`Max-Age=${Math.floor(options.maxAge)}`);
  if (options.secure) parts.push('Secure');
  const existing = res.getHeader('set-cookie');
  const list = existing ? (Array.isArray(existing) ? existing : [existing]) : [];
  res.setHeader('set-cookie', [...list, parts.join('; ')]);
}

function clearCookie(res, name) {
  res.setHeader('set-cookie', `${name}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`);
}

/**
 * Client IP for rate limiting. With a trusted proxy in front, X-Forwarded-For
 * is `client, proxy1, proxy2` — each hop appends its predecessor. The first
 * segment is whatever the client claims, so it must never be trusted: take the
 * hop `hops` positions from the right (default 1 = the address the trusted
 * proxy itself saw). A forged header can still only shift the counted IP
 * among the proxy chain, never to an arbitrary victim.
 */
function clientIp(req, trustProxy, hops = 1) {
  if (trustProxy) {
    const forwarded = req.headers['x-forwarded-for'];
    if (typeof forwarded === 'string' && forwarded) {
      const parts = forwarded.split(',').map((s) => s.trim()).filter(Boolean);
      if (parts.length) {
        const n = Math.max(1, Math.min(Number(hops) || 1, parts.length));
        return parts[parts.length - n];
      }
    }
  }
  return req.socket.remoteAddress || 'unknown';
}

function serveFile(res, filePath, options = {}) {
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    json(res, 404, { error: 'not found' });
    return;
  }
  if (!stat.isFile()) {
    json(res, 404, { error: 'not found' });
    return;
  }
  const ext = path.extname(filePath).toLowerCase();
  const type = MIME[ext] || 'application/octet-stream';
  const etag = `W/"${stat.size}-${Math.floor(stat.mtimeMs)}"`;
  if (options.cache && options.req?.headers['if-none-match'] === etag) {
    res.writeHead(304, { etag });
    res.end();
    return;
  }
  res.writeHead(200, {
    'content-type': type,
    'content-length': stat.size,
    'cache-control': options.cache ? 'public, max-age=300' : 'no-store',
    etag,
    ...(options.download ? {
      'content-disposition': `attachment; filename="${path.basename(filePath).replace(/[^\w.-]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(path.basename(filePath))}`,
    } : {}),
  });
  fs.createReadStream(filePath).pipe(res);
}

module.exports = {
  securityHeaders,
  json,
  html,
  redirect,
  readBody,
  readJson,
  parseCookies,
  getCookie,
  setCookie,
  clearCookie,
  clientIp,
  serveFile,
  MIME,
};
