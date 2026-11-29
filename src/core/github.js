'use strict';

const { AppError } = require('../lib/errors');
const { truncate } = require('../lib/format');

const BASE = 'https://api.github.com';

async function api({ token, path, method = 'GET', body, base = BASE, timeout = 20000 }) {
  const headers = {
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
    'user-agent': 'bitwarden-github-backup',
  };
  if (token) headers.authorization = `Bearer ${token}`;

  const res = await fetch(`${base}${path}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeout),
  });

  if (res.status === 401) {
    throw new AppError('E_GH_AUTH', 'GitHub token 无效或已过期');
  }
  if (res.status === 403) {
    const text = await res.text().catch(() => '');
    throw new AppError('E_GH_FORBIDDEN', `GitHub 拒绝访问（权限不足或触发限流）：${truncate(text, 160)}`);
  }
  if (res.status === 404) return { ok: false, status: 404, data: null };
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new AppError('E_GH', `GitHub API ${res.status}: ${truncate(text, 160)}`);
  }
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  return { ok: true, status: res.status, data };
}

async function getFile({ token, owner, name, filePath, ref }) {
  const query = ref ? `?ref=${encodeURIComponent(ref)}` : '';
  const res = await api({
    token,
    path: `/repos/${owner}/${name}/contents/${encodeURIComponent(filePath).replace(/%2F/g, '/')}${query}`,
  });
  if (!res.ok || !res.data) return null;
  if (Array.isArray(res.data)) return null;
  const content = res.data.content
    ? Buffer.from(res.data.content, res.data.encoding || 'base64').toString('utf8')
    : '';
  return { sha: res.data.sha, size: res.data.size, content };
}

module.exports = { api, getFile };
