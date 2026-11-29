'use strict';

/* global fetch */

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

const STEP_LABELS = {
  connect: '连接并登录密码库',
  unlock: '解锁密码库',
  sync: '同步最新数据',
  'export-plain': '内存导出（算指纹）',
  fingerprint: '计算指纹',
  'export-encrypted': '加密导出',
  attachments: '下载并加密附件',
  'repo-sync': '写入本地仓库',
  commit: 'git commit',
  push: '推送到 GitHub',
};

const STATUS_TEXT = {
  success: { text: '成功', cls: 'ok' },
  failed: { text: '失败', cls: 'err' },
  running: { text: '进行中', cls: 'warn' },
};

const ROUTES = {
  overview: { title: '概览', sub: '最近一次备份、仓库状态与看门狗' },
  settings: { title: '设置', sub: '仓库、计划、加密口令与通知' },
  history: { title: '运行记录', sub: '每一次备份的完整过程' },
  restore: { title: '版本与恢复', sub: '下载历史版本，演练恢复流程' },
  logs: { title: '日志', sub: '服务进程最近的输出，凭据已脱敏' },
};

const view = {
  status: null,
  settings: null,
  route: 'overview',
  pollTimer: null,
  selectedRun: null,
  dirty: false,
  skipHash: false,
  logTimer: null,
  logLines: [],
};

/* ---------------- utils ---------------- */

function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function fmtBytes(n) {
  const v = Number(n);
  if (!Number.isFinite(v) || v < 0) return '—';
  if (v < 1024) return `${v} B`;
  const units = ['KB', 'MB', 'GB'];
  let value = v / 1024;
  let i = 0;
  while (value >= 1024 && i < units.length - 1) { value /= 1024; i += 1; }
  return `${value.toFixed(value >= 10 ? 0 : 1)} ${units[i]}`;
}

function fmtDuration(ms) {
  const v = Number(ms);
  if (!Number.isFinite(v) || v < 0) return '—';
  if (v < 1000) return `${Math.round(v)} ms`;
  if (v < 60000) return `${(v / 1000).toFixed(1)} s`;
  return `${Math.floor(v / 60000)}m ${Math.round((v % 60000) / 1000)}s`;
}

function pad(n) { return String(n).padStart(2, '0'); }

function fmtTime(iso, withSeconds = true) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  const base = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return withSeconds ? `${base}:${pad(d.getSeconds())}` : base;
}

function relTime(iso) {
  if (!iso) return '—';
  const diff = Date.now() - new Date(iso).getTime();
  if (!Number.isFinite(diff)) return '—';
  if (diff < 0) return '刚刚';
  const min = Math.floor(diff / 60000);
  if (min < 1) return '刚刚';
  if (min < 60) return `${min} 分钟前`;
  const hours = Math.floor(min / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days} 天前`;
  return `${Math.floor(days / 30)} 个月前`;
}

function toast(message, type = 'ok') {
  const box = document.createElement('div');
  box.className = `toast ${type}`;
  box.textContent = message;
  $('#toasts').appendChild(box);
  setTimeout(() => box.remove(), 4200);
}

async function api(path, options = {}) {
  const init = { method: options.method || 'GET', headers: { 'x-requested-with': 'bwb' } };
  if (options.body !== undefined) {
    init.headers['content-type'] = 'application/json';
    init.body = JSON.stringify(options.body);
  }
  const res = await fetch(path, init);
  if (res.status === 401) {
    window.location.replace('/login');
    throw new Error('未登录');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `请求失败（${res.status}）`);
  return data;
}

function badge(status) {
  const info = STATUS_TEXT[status] || { text: status || '未知', cls: 'idle' };
  return `<span class="badge ${info.cls}"><span class="dot"></span>${esc(info.text)}</span>`;
}

/* ---------------- routing ---------------- */

function currentRoute() {
  const hash = window.location.hash.replace(/^#\/?/, '');
  return ROUTES[hash] ? hash : 'overview';
}

async function setRoute(route) {
  view.route = route;
  $$('.page').forEach((el) => { el.hidden = el.id !== `page-${route}`; });
  $$('.nav a').forEach((a) => a.classList.toggle('active', a.dataset.nav === route));
  const meta = ROUTES[route];
  $('#page-title').textContent = meta.title;
  $('#page-sub').textContent = meta.sub;

  const isSettings = route === 'settings';
  $('#btn-backup').hidden = isSettings;
  $('#btn-save-top').hidden = !isSettings;
  $('#btn-reload-settings').hidden = !isSettings;
  $('#chip-next').hidden = isSettings;

  const status = await refreshStatus();
  if (route === 'settings') await loadSettings();
  if (route === 'history') await loadHistory();
  if (route === 'restore') await loadVersions();
  if (route === 'logs') await loadLogs();
  syncLogTimer();
  return status;
}

/* ---------------- overview ---------------- */

function renderOverview(status) {
  const last = status.lastRun;
  const schedule = status.schedule;

  $('#s-last').textContent = last ? fmtTime(last.startedAt, false) : '从未运行';
  $('#s-last-hint').textContent = last
    ? `${STATUS_TEXT[last.status]?.text || last.status} · ${relTime(last.startedAt)}`
    : '点击右上角「立即备份」试跑一次';

  const items = last?.itemCount ?? status.vault.itemCount;
  $('#s-items').textContent = items === null || items === undefined ? '—' : Number(items).toLocaleString('zh-CN');
  $('#s-items-hint').textContent = status.vault.fingerprintAt
    ? `指纹更新于 ${relTime(status.vault.fingerprintAt)}`
    : '最近一次成功备份';

  $('#s-file').textContent = last?.fileSize ? fmtBytes(last.fileSize) : '—';
  $('#s-file-hint').textContent = last?.file ? last.file.split('/').pop() : '无变化时不生成新文件';

  const configured = Boolean(status.repo.url);
  $('#s-next').textContent = schedule.nextAt
    ? fmtTime(schedule.nextAt, false)
    : (!schedule.enabled ? '已停用' : (configured ? '计算中…' : '等待配置'));

  const orgs = last?.organizations ?? status.vault.organizations ?? [];
  $('#s-coverage').textContent = orgs.length ? `个人库 + ${orgs.length} 个组织` : '个人库';
  $('#s-coverage-hint').textContent = status.vault.exportOrganizations === false
    ? '组织库备份已关闭 · ' + (status.vault.exportAttachments ? '附件已备份' : '附件未备份')
    : `组织：${orgs.length ? orgs.map((o) => `${o.name || o.id} ${o.itemCount} 条`).join('、') : '无'} · 附件${status.vault.exportAttachments ? '已备份' : '未备份'}`;
  const avoidText = schedule.avoidStart && schedule.avoidEnd
    ? ` · 避开 ${schedule.avoidStart}–${schedule.avoidEnd}`
    : '';
  $('#s-next-hint').textContent = !schedule.enabled
    ? '定时备份已关闭'
    : (configured ? `${schedule.description}${avoidText}` : '填好仓库和导出密码后自动开始');
  $('#chip-next').textContent = schedule.nextAt
    ? `下次：${fmtTime(schedule.nextAt, false)}`
    : '定时未启动';

  const info = STATUS_TEXT[last?.status] || { text: '待运行', cls: 'idle' };
  $('#run-badge').className = `badge ${info.cls}`;
  $('#run-badge').innerHTML = `<span class="dot"></span>${esc(info.text)}`;
  $('#run-desc').textContent = last
    ? `${fmtTime(last.startedAt)} · ${last.trigger === 'manual' ? '手动' : last.trigger === 'schedule' ? '定时' : last.trigger} · ${fmtDuration(last.durationMs)}`
    : '还没有运行记录';

  const stepsBox = $('#run-steps');
  if (!last || !last.steps || !last.steps.length) {
    stepsBox.innerHTML = '<div class="empty">还没有运行记录</div>';
  } else {
    stepsBox.innerHTML = last.steps.map((step) => `
      <div class="tl-item ${step.status === 'ok' ? 'ok' : 'failed'}">
        <span class="tl-dot"></span>
        <div class="tl-body">
          <span class="tl-name">${esc(STEP_LABELS[step.name] || step.name)}</span>
          <span class="tl-ms">${fmtDuration(step.ms)}</span>
          ${step.detail ? `<span class="badge err">${esc(step.detail)}</span>` : ''}
        </div>
      </div>`).join('');
    if (last.error) {
      stepsBox.insertAdjacentHTML('beforeend', `
        <div class="notice" style="margin-top:12px">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="12" cy="12" r="9"/><path d="M12 8v5"/><path d="M12 16h.01"/></svg>
          <div><strong>${esc(last.error.code)}</strong><br>${esc(last.error.message)}</div>
        </div>`);
    }
  }

  const repo = status.repo;
  const retentionText = repo.retention.mode === 'keep-all'
    ? '保留全部'
    : repo.retention.mode === 'tiered' ? '分级保留（日/周/月）' : `最近 ${repo.retention.keep} 个`;

  $('#repo-kv').innerHTML = `
    <dt>仓库</dt><dd>${repo.owner ? `${esc(repo.owner)}/${esc(repo.name)}` : (repo.url ? esc(repo.url) : '<span style="color:var(--muted)">未配置</span>')}</dd>
    <dt>分支</dt><dd><code>${esc(repo.branch)}</code></dd>
    <dt>本地版本</dt><dd>${repo.versionCount} 个 · 共 ${fmtBytes(repo.totalBytes)}</dd>
    <dt>待推送提交</dt><dd>${repo.pendingCommits ? `<span class="badge warn">${repo.pendingCommits} 个未推送</span>` : '无'}</dd>
    <dt>暂存文件</dt><dd>${repo.stagingFiles ? `${repo.stagingFiles} 个（${fmtBytes(repo.stagingBytes)}），下次运行补推` : '无'}</dd>
    <dt>保留策略</dt><dd>${esc(retentionText)}</dd>
    <dt>最后提交</dt><dd>${last?.commit ? `<code>${esc(last.commit)}</code>` : '—'}</dd>`;

  const wd = status.watchdog;
  const hb = wd.heartbeat;
  const hbText = !hb.enabled
    ? '<span style="color:var(--muted)">未启用</span>'
    : !hb.configured ? '<span class="badge warn">缺少心跳地址</span>'
      : hb.ok === null ? '<span class="badge idle">尚未 ping</span>'
        : hb.ok ? `<span class="badge ok">正常</span> <span class="hint" style="color:var(--muted)">${relTime(hb.at)}</span>`
          : `<span class="badge err">上次 ping 失败</span> <span class="hint" style="color:var(--muted)">${relTime(hb.at)}</span>`;

  const rv = wd.reverse;
  const healthMap = { ok: ['ok', '正常'], stale: ['err', '超时未更新'], failed: ['warn', '最近一次失败'], missing: ['err', '远端没有记录'], unknown: ['idle', '未知'] };
  const rvInfo = healthMap[rv.health] || ['idle', rv.enabled ? '尚未检查' : '未启用'];
  const rvText = !rv.enabled
    ? '<span style="color:var(--muted)">未启用</span>'
    : `<span class="badge ${rvInfo[0]}">${esc(rvInfo[1])}</span>${rv.checkedAt ? ` <span class="hint" style="color:var(--muted)">${relTime(rv.checkedAt)}</span>` : ''}`;

  $('#watchdog-kv').innerHTML = `
    <dt>心跳</dt><dd>${hbText}</dd>
    <dt>最近 ping</dt><dd>${hb.at ? fmtTime(hb.at) : '—'}</dd>`;
  $('#watchdog-kv2').innerHTML = `
    <dt>反查</dt><dd>${rvText}</dd>
    <dt>远端记录</dt><dd>${rv.remoteTimestamp ? `${fmtTime(rv.remoteTimestamp)}${rv.ageHours !== null ? `（${Number(rv.ageHours).toFixed(1)} 小时前）` : ''}` : '—'}</dd>
    <dt>阈值</dt><dd>${rv.thresholdHours ? `${rv.thresholdHours} 小时` : '—'}</dd>`;

  const body = $('#recent-body');
  if (!status.recent?.length) {
    body.innerHTML = '<tr><td colspan="6" class="empty">还没有运行记录</td></tr>';
  } else {
    body.innerHTML = status.recent.map((run) => `
      <tr>
        <td>${fmtTime(run.startedAt)}</td>
        <td>${esc(run.trigger === 'manual' ? '手动' : run.trigger === 'schedule' ? '定时' : run.trigger)}</td>
        <td>${badge(run.status)}</td>
        <td>${run.changed ? '<span class="badge brand">有变化</span>' : '<span class="badge idle">无变化</span>'}</td>
        <td class="num">${run.itemCount ?? '—'}</td>
        <td class="num">${fmtDuration(run.durationMs)}</td>
      </tr>`).join('');
  }

  renderBanner(status);
  renderSideStatus(status);
}

function renderSideStatus(status) {
  const el = $('#side-status');
  if (status.running) {
    el.innerHTML = '<span class="dot pulse" style="color:var(--warn)"></span> 备份执行中';
    return;
  }
  const last = status.lastRun;
  if (!last) {
    el.innerHTML = '<span class="dot" style="color:var(--muted)"></span> 待运行';
    return;
  }
  const color = last.status === 'success' ? 'var(--ok)' : 'var(--danger)';
  el.innerHTML = `<span class="dot" style="color:${color}"></span> ${last.status === 'success' ? '运行正常' : '上次失败'}`;
}

function renderBanner(status) {
  const banner = $('#banner');
  const messages = [];

  if (status.app.dryRun) {
    messages.push(['warn', '当前是演示模式（BWB_DRY_RUN=1）：使用内置假数据跑通全链路，不会真的连接密码库。']);
  }
  if (!status.repo.url) {
    messages.push(['warn', '还没有配置 GitHub 仓库。请到「设置」里填写 owner/repo 和 token，否则备份无法推送。']);
  }
  const err = status.vault.lastError;
  if (err) {
    messages.push(['err', `上次失败在「${STEP_LABELS[err.stage] || err.stage || '未知阶段'}」：${err.message}`]);
  } else if (status.bw && status.bw.state === 'error') {
    messages.push(['err', `bw CLI 状态检查失败：${status.bw.error}`]);
  }
  if (!status.schedule.enabled) {
    messages.push(['warn', '定时备份已停用，只有手动点击「立即备份」才会运行。']);
  }

  if (!messages.length) {
    banner.hidden = true;
    return;
  }
  banner.hidden = false;
  banner.className = `banner ${messages.some((m) => m[0] === 'err') ? 'err' : ''}`;
  banner.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="12" cy="12" r="9"/><path d="M12 8v5"/><path d="M12 16h.01"/></svg><div>${messages.map((m) => esc(m[1])).join('<br>')}</div>`;
}

async function refreshStatus() {
  try {
    const status = await api('/api/status');
    view.status = status;
    renderOverview(status);
    schedulePoll(status.running);
    return status;
  } catch (err) {
    toast(err.message, 'err');
    return null;
  }
}

function schedulePoll(running) {
  clearTimeout(view.pollTimer);
  const delay = running ? 2000 : 8000;
  view.pollTimer = setTimeout(async () => {
    if (view.route !== 'overview') return;
    const status = await refreshStatus();
    if (status?.running) schedulePoll(true);
  }, delay);
}

/* ---------------- settings ---------------- */

function setByPath(obj, path, value) {
  const parts = path.split('.');
  let cursor = obj;
  for (let i = 0; i < parts.length - 1; i += 1) {
    if (typeof cursor[parts[i]] !== 'object' || cursor[parts[i]] === null) cursor[parts[i]] = {};
    cursor = cursor[parts[i]];
  }
  cursor[parts[parts.length - 1]] = value;
}

function getByPath(obj, path) {
  return path.split('.').reduce((acc, key) => (acc == null ? undefined : acc[key]), obj);
}

async function loadSettings() {
  try {
    const data = await api('/api/settings');
    view.settings = data;
    fillSettings(data);
  } catch (err) {
    toast(err.message, 'err');
  }
}

function fillSettings(data) {
  const { settings, locked, secrets } = data;
  setDirty(false);

  $$('[data-path]').forEach((el) => {
    const value = getByPath(settings, el.dataset.path);
    if (el.type === 'checkbox') el.checked = Boolean(value);
    else el.value = value === null || value === undefined ? '' : value;
  });

  $$('[data-secret]').forEach((el) => {
    const info = secrets[el.dataset.secret] || { configured: false, preview: '', source: 'none' };
    if (!el.dataset.origPlaceholder) el.dataset.origPlaceholder = el.placeholder || '留空保持不变';
    el.value = '';
    if (info.source === 'env') {
      el.placeholder = '由环境变量提供（此处修改无效）';
      el.disabled = true;
    } else if (info.configured) {
      el.placeholder = `已保存 ${info.preview} · 留空保持不变`;
      el.disabled = false;
    } else {
      el.placeholder = el.dataset.origPlaceholder;
      el.disabled = false;
    }
  });

  $$('[data-provider]').forEach((box) => {
    const toggle = $('[data-toggle]', box);
    if (toggle) box.classList.toggle('off', !toggle.checked);
  });

  // env lock: cron / repo / server url
  const cronInput = $('#cron');
  const repoInput = $('#repo-url');
  const serverInput = $('#server-url');
  cronInput.disabled = Boolean(locked.scheduleCron);
  repoInput.disabled = Boolean(locked.repo);
  serverInput.disabled = Boolean(locked.serverUrl);
  $('#cron-hint').textContent = locked.scheduleCron
    ? `由环境变量 CRON 提供：${settings.schedule.cron}`
    : `按服务器时区解释（当前 ${Intl.DateTimeFormat().resolvedOptions().timeZone}）`;
  if (locked.repo) repoInput.title = '由环境变量 GITHUB_REPO 提供';

  setMode(settings.schedule.mode);
  renderAbout(data);
  renderBwBadge();
}

function setMode(mode) {
  $('#schedule-mode').value = mode;
  $$('#mode-seg button').forEach((btn) => btn.classList.toggle('active', btn.dataset.mode === mode));
  $('#field-cron').style.display = mode === 'cron' ? '' : 'none';
  $('#field-interval').style.display = mode === 'interval' ? '' : 'none';
}

function renderAbout(data) {
  const status = view.status;
  const app = status?.app || {};
  const kv = [
    ['版本', app.version ? `v${esc(app.version)}` : '—'],
    ['模式', app.dryRun ? '<span class="badge warn">演示模式</span>' : '正式运行'],
    ['数据目录', `<code>${esc(app.dataDir || '—')}</code>`],
    ['密钥文件', `<code>${esc(app.keyFile || '—')}</code>`],
    ['密钥指纹', app.keyFingerprint ? `<code>${esc(app.keyFingerprint)}</code>` : '—'],
    ['凭据文件', `<code>${esc(data?.securityFile || status?.security?.secretsFile || '—')}</code>`],
    ['Node', esc(app.node || '—')],
    ['运行时长', app.uptimeSeconds ? `${Math.floor(app.uptimeSeconds / 60)} 分钟` : '—'],
  ];
  $('#about-kv').innerHTML = kv.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('');
}

function collectSettings() {
  const out = {};
  for (const el of $$('[data-path]')) {
    const path = el.dataset.path;
    let value;
    if (el.type === 'checkbox') value = el.checked;
    else if (el.type === 'number') value = el.value === '' ? 0 : Number(el.value);
    else value = el.value.trim();
    setByPath(out, path, value);
  }
  return out;
}

function collectSecrets() {
  const out = {};
  for (const el of $$('[data-secret]')) {
    if (el.disabled) continue;
    const value = el.value.trim();
    if (value) out[el.dataset.secret] = value;
  }
  return out;
}

async function changePassword(event) {
  event.preventDefault();
  const current = $('#pw-current').value;
  const next = $('#pw-next').value;
  const confirm = $('#pw-confirm').value;
  if (!current || !next) { toast('请填写当前密码和新密码', 'err'); return; }
  if (next !== confirm) { toast('两次输入的新密码不一致', 'err'); return; }
  if (next.length < 10) { toast('新密码至少 10 位', 'err'); return; }
  try {
    await api('/api/password', { method: 'PUT', body: { current, next } });
    $('#password-form').reset();
    toast('密码已更新，正在重新登录…');
    setTimeout(() => window.location.replace('/login'), 800);
  } catch (err) {
    toast(err.message, 'err');
  }
}

async function saveSettings(event) {
  if (event) event.preventDefault();
  const btn = $('#btn-save-top');
  btn.disabled = true;
  btn.textContent = '保存中…';
  try {
    const secrets = collectSecrets();
    const confirm = $('#export-password-confirm');
    if (secrets.exportPassword || (confirm && confirm.value)) {
      if (!secrets.exportPassword || secrets.exportPassword !== confirm.value) {
        throw new Error('两次输入的导出密码不一致（改了导出密码就必须两栏都填）');
      }
    }
    if (secrets.exportPassword) secrets.exportPasswordConfirm = confirm.value;
    const payload = { settings: collectSettings(), secrets };
    const data = await api('/api/settings', { method: 'PUT', body: payload });
    view.settings = data;
    fillSettings(data);
    if (confirm) confirm.value = '';
    $('#page-sub').textContent = `已保存 · ${fmtTime(new Date().toISOString())}`;
    toast('设置已保存');
    await refreshStatus();
  } catch (err) {
    toast(err.message, 'err');
  } finally {
    btn.disabled = false;
    btn.textContent = '保存设置';
  }
}

function renderBwBadge() {
  const badgeEl = $('#bw-badge');
  if (!badgeEl) return;
  const bw = view.status?.bw || { state: 'unconfigured' };
  const map = {
    unlocked: ['ok', '已登录并解锁'],
    locked: ['warn', '已登录 · 锁定'],
    unauthenticated: ['idle', '未登录'],
    unconfigured: ['idle', '未配置'],
    error: ['err', '检查失败'],
  };
  const [cls, text] = map[bw.state] || ['idle', bw.state];
  badgeEl.className = `badge ${cls}`;
  badgeEl.textContent = text;
  badgeEl.title = bw.email ? `${bw.email}${bw.serverUrl ? ` @ ${bw.serverUrl}` : ''}` : (bw.error || '');
}

/* ---------------- history ---------------- */

async function loadHistory() {
  try {
    const data = await api('/api/runs?limit=100');
    const body = $('#history-body');
    $('#history-desc').textContent = `共 ${data.runs.length} 条记录（最多保留 200 条）`;
    if (!data.runs.length) {
      body.innerHTML = '<tr><td colspan="8" class="empty">还没有运行记录</td></tr>';
      return;
    }
    body.innerHTML = data.runs.map((run) => `
      <tr>
        <td>${fmtTime(run.startedAt)}</td>
        <td>${esc(run.trigger === 'manual' ? '手动' : run.trigger === 'schedule' ? '定时' : run.trigger)}</td>
        <td>${badge(run.status)}</td>
        <td>${run.changed ? '<span class="badge brand">有变化</span>' : '<span class="badge idle">无变化</span>'}</td>
        <td class="num">${run.itemCount ?? '—'}</td>
        <td class="num">${fmtDuration(run.durationMs)}</td>
        <td>${run.commit ? `<code>${esc(run.commit)}</code>` : '—'}</td>
        <td class="actions"><button class="btn btn-sm" data-run="${esc(run.id)}">详情</button></td>
      </tr>`).join('');
    $$('[data-run]', body).forEach((btn) => {
      btn.addEventListener('click', () => showRunDetail(btn.dataset.run));
    });
  } catch (err) {
    toast(err.message, 'err');
  }
}

async function showRunDetail(id) {
  try {
    const run = await api(`/api/runs/${encodeURIComponent(id)}`);
    view.selectedRun = run;
    const panel = $('#run-detail');
    panel.hidden = false;
    $('#detail-desc').textContent = `${fmtTime(run.startedAt)} · ${run.id}`;
    $('#detail-steps').innerHTML = (run.steps || []).map((step) => `
      <div class="tl-item ${step.status === 'ok' ? 'ok' : 'failed'}">
        <span class="tl-dot"></span>
        <div class="tl-body">
          <span class="tl-name">${esc(STEP_LABELS[step.name] || step.name)}</span>
          <span class="tl-ms">${fmtDuration(step.ms)}</span>
          ${step.detail ? `<span class="badge err">${esc(step.detail)}</span>` : ''}
        </div>
      </div>`).join('') || '<div class="empty">没有步骤记录</div>';

    const rows = [
      ['结果', badge(run.status)],
      ['触发', esc(run.trigger)],
      ['是否变化', run.changed ? '有变化' : '无变化'],
      ['条目', run.itemCount ?? '—'],
      ['文件', run.file ? `<code>${esc(run.file)}</code>（${fmtBytes(run.fileSize)}）` : '—'],
      ['提交', run.commit ? `<code>${esc(run.commit)}</code>` : '—'],
      ['推送尝试', run.pushAttempts ?? '—'],
      ['耗时', fmtDuration(run.durationMs)],
      ['错误', run.error ? `${esc(run.error.code)}：${esc(run.error.message)}` : '无'],
    ];
    $('#detail-kv').innerHTML = rows.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('');
    panel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  } catch (err) {
    toast(err.message, 'err');
  }
}

/* ---------------- versions ---------------- */

async function loadVersions() {
  try {
    const data = await api('/api/versions');
    const body = $('#versions-body');
    if (data.repo.url) {
      $('#versions-desc').textContent = `仓库 ${data.repo.url} · 分支 ${data.repo.branch} · 目录 ${data.repo.folder}/`;
    }
    const cloneUrl = data.repo.url ? data.repo.url.replace(/\.git$/, '') : 'https://github.com/owner/repo.git';
    $('#restore-cmd').textContent = [
      `git clone ${cloneUrl}.git`,
      'cd ' + (cloneUrl.split('/').pop() || 'repo'),
      `# 1. 用本程序把指定版本拉回本地（自动校验结构）`,
      `node src/cli.js restore --list`,
      `node src/cli.js restore --file ${(data.repo.folder || 'vault')}/<文件>.json --out ./restore`,
      '',
      '# 2. 导入一个空的 Bitwarden 账号（口令填导出密码，不是主密码）',
      'bw login && bw unlock',
      `BW_EXPORT_PASSWORD='<导出口令>' bw import bitwardenpasswordprotected ./restore/<文件>.json --passwordenv BW_EXPORT_PASSWORD`,
    ].join('\n');

    if (!data.versions.length) {
      body.innerHTML = '<tr><td colspan="5" class="empty">还没有备份文件</td></tr>';
      return;
    }
    body.innerHTML = data.versions.map((v) => `
      <tr>
        <td><code>${esc(v.name)}</code></td>
        <td>${v.type === 'vault' ? '<span class="badge brand">密码库</span>' : '<span class="badge idle">附件</span>'}</td>
        <td class="num">${fmtBytes(v.bytes)}</td>
        <td>${v.date ? fmtTime(v.date) : fmtTime(v.mtime)}</td>
        <td class="actions">
          <button class="btn btn-sm" data-verify="${esc(v.path)}">校验</button>
          <a class="btn btn-sm" href="/api/download?path=${encodeURIComponent(v.path)}">下载</a>
        </td>
      </tr>`).join('');

    $$('[data-verify]', body).forEach((btn) => {
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        try {
          const result = await api('/api/versions/verify', { method: 'POST', body: { path: btn.dataset.verify } });
          toast(result.ok ? `校验通过：${result.reason}` : `校验失败：${result.reason}`, result.ok ? 'ok' : 'err');
        } catch (err) {
          toast(err.message, 'err');
        } finally {
          btn.disabled = false;
        }
      });
    });
  } catch (err) {
    toast(err.message, 'err');
  }
}

/* ---------------- actions ---------------- */

async function startBackup() {
  const btn = $('#btn-backup');
  btn.disabled = true;
  try {
    await api('/api/backup', { method: 'POST' });
    toast('备份已开始，完成前请勿关闭页面');
    setTimeout(() => refreshStatus(), 800);
  } catch (err) {
    toast(err.message, 'err');
  } finally {
    setTimeout(() => { btn.disabled = false; }, 2500);
  }
}

async function checkWatchdog() {
  try {
    const result = await api('/api/watchdog/check', { method: 'POST' });
    if (result.skipped) toast(`未执行：${result.reason}`, 'err');
    else if (result.error) toast(`检查失败：${result.error}`, 'err');
    else toast(result.ok ? '远端状态正常' : `发现异常：${result.health}`, result.ok ? 'ok' : 'err');
    refreshStatus();
  } catch (err) {
    toast(err.message, 'err');
  }
}

/* ---------------- logs ---------------- */

const LOG_RANK = { debug: 10, info: 20, warn: 30, error: 40 };

async function loadLogs() {
  try {
    const data = await api('/api/logs?limit=400');
    view.logLines = Array.isArray(data.lines) ? data.lines : [];
    renderLogs();
  } catch (err) {
    toast(err.message, 'err');
  }
}

function syncLogTimer() {
  clearInterval(view.logTimer);
  view.logTimer = null;
  if (view.route === 'logs' && $('#log-auto').checked && !document.hidden) {
    view.logTimer = setInterval(loadLogs, 3000);
  }
}

function filteredLogs() {
  const min = LOG_RANK[$('#log-level .active')?.dataset.level] || 0;
  const q = $('#log-filter').value.trim().toLowerCase();
  return view.logLines.filter((l) => (LOG_RANK[l.level] || 0) >= min
    && (!q || String(l.message ?? '').toLowerCase().includes(q)));
}

// 先切片再转义，关键字高亮不会破坏 HTML 实体。
function highlight(text, q) {
  const s = String(text ?? '');
  if (!q) return esc(s);
  const lower = s.toLowerCase();
  let out = '';
  let i = 0;
  let j = lower.indexOf(q);
  while (j !== -1) {
    out += `${esc(s.slice(i, j))}<mark>${esc(s.slice(j, j + q.length))}</mark>`;
    i = j + q.length;
    j = lower.indexOf(q, i);
  }
  return out + esc(s.slice(i));
}

function renderLogs() {
  const box = $('#log-view');
  const q = $('#log-filter').value.trim().toLowerCase();
  const lines = filteredLogs();
  const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
  $('#logs-desc').textContent = `共 ${view.logLines.length} 行，显示 ${lines.length} 行 · 进程内缓存，重启后清空`;
  box.innerHTML = lines.length
    ? lines.map((l) => `<div class="log-line lv-${esc(l.level)}"><time>${esc(fmtTime(l.ts))}</time>`
      + `<span class="lv">${esc(String(l.level || '').toUpperCase())}</span>`
      + `<span class="msg">${highlight(l.message, q)}</span></div>`).join('')
    : `<div class="empty">${view.logLines.length ? '没有匹配的日志' : '暂无日志'}</div>`;
  if (atBottom) box.scrollTop = box.scrollHeight;
}

async function copyLogs() {
  const lines = filteredLogs();
  const text = lines.map((l) => `${l.ts} ${String(l.level || '').toUpperCase().padEnd(5)} ${l.message}`).join('\n');
  try {
    await navigator.clipboard.writeText(text);
    toast(`已复制 ${lines.length} 行`);
  } catch {
    toast('浏览器不允许写剪贴板（需要 HTTPS 或 localhost）', 'err');
  }
}

/* ---------------- ui: dirty state, prefs, shortcuts ---------------- */

function setDirty(on) {
  view.dirty = on;
  $('#btn-save-top').classList.toggle('has-changes', on);
}

function openPrefs() {
  const dialog = $('#prefs-dialog');
  if (!dialog.open) dialog.showModal();
}

const ROUTE_KEYS = ['overview', 'settings', 'history', 'restore', 'logs'];

function onKey(e) {
  if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 's' && view.route === 'settings') {
    e.preventDefault();
    if (!$('#btn-save-top').disabled) $('#settings-form').requestSubmit();
    return;
  }
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  const target = e.target;
  if (target.closest && target.closest('input, textarea, select, [contenteditable]')) {
    if (e.key === 'Escape' && target.id === 'log-filter') {
      target.value = '';
      renderLogs();
      target.blur();
    }
    return;
  }
  if ($('#prefs-dialog').open) return;
  const k = e.key;
  if (k >= '1' && k <= '5') window.location.hash = `#/${ROUTE_KEYS[Number(k) - 1]}`;
  else if (k === 't' || k === 'T') window.BWBTheme?.cycle();
  else if (k === '[') window.BWBTheme?.toggleSidebar();
  else if (k === '?') openPrefs();
  else if (k === '/' && view.route === 'logs') {
    e.preventDefault();
    $('#log-filter').focus();
  }
}

/* ---------------- boot ---------------- */

function bindEvents() {
  window.addEventListener('hashchange', () => {
    if (view.skipHash) { view.skipHash = false; return; }
    const next = currentRoute();
    if (view.route === 'settings' && next !== 'settings' && view.dirty) {
      if (!window.confirm('设置有未保存的修改，确定离开吗？')) {
        view.skipHash = true;
        window.location.hash = '#/settings';
        return;
      }
      setDirty(false);
    }
    setRoute(next);
  });
  $('#btn-backup').addEventListener('click', startBackup);
  $('#btn-logout').addEventListener('click', async () => {
    await api('/api/logout', { method: 'POST' }).catch(() => {});
    window.location.replace('/login');
  });
  $('#settings-form').addEventListener('submit', saveSettings);
  $('#password-form').addEventListener('submit', changePassword);
  $('#btn-save-top').addEventListener('click', () => $('#settings-form').requestSubmit());
  $('#btn-reload-settings').addEventListener('click', loadSettings);
  $('#btn-test-notify').addEventListener('click', async () => {
    try {
      const result = await api('/api/notify/test', { method: 'POST' });
      const failed = (result.results || []).filter((r) => !r.ok);
      if (failed.length) toast(`部分渠道失败：${failed.map((f) => f.provider).join(', ')}`, 'err');
      else toast('测试通知已发送');
    } catch (err) {
      toast(err.message, 'err');
    }
  });
  $('#btn-test-heartbeat').addEventListener('click', async () => {
    try {
      const result = await api('/api/heartbeat/test', { method: 'POST' });
      toast(result.ok ? '心跳 ping 成功' : `心跳 ping 失败（HTTP ${result.status || '?'}）`, result.ok ? 'ok' : 'err');
    } catch (err) {
      toast(err.message, 'err');
    }
  });
  $('#btn-check-watchdog').addEventListener('click', checkWatchdog);
  $('#btn-check-watchdog2').addEventListener('click', checkWatchdog);
  $('#btn-refresh-history').addEventListener('click', loadHistory);
  $('#btn-refresh-versions').addEventListener('click', loadVersions);
  $('#btn-close-detail').addEventListener('click', () => { $('#run-detail').hidden = true; });

  $$('[data-toggle]').forEach((cb) => {
    cb.addEventListener('change', () => {
      const box = cb.closest('[data-provider]');
      if (box) box.classList.toggle('off', !cb.checked);
    });
  });
  $$('#mode-seg button').forEach((btn) => {
    btn.addEventListener('click', () => { setMode(btn.dataset.mode); setDirty(true); });
  });
  $$('[data-cron]').forEach((btn) => {
    btn.addEventListener('click', () => {
      $('#cron').value = btn.dataset.cron;
      setMode('cron');
      setDirty(true);
    });
  });

  // 未保存修改提示
  $('#settings-form').addEventListener('input', () => setDirty(true));
  $('#settings-form').addEventListener('change', () => setDirty(true));
  window.addEventListener('beforeunload', (e) => {
    if (!view.dirty) return;
    e.preventDefault();
    e.returnValue = '';
  });

  // 日志页
  $('#btn-refresh-logs').addEventListener('click', loadLogs);
  $('#btn-copy-logs').addEventListener('click', copyLogs);
  $('#log-filter').addEventListener('input', renderLogs);
  $$('#log-level button').forEach((btn) => {
    btn.addEventListener('click', () => {
      $$('#log-level button').forEach((b) => b.classList.toggle('active', b === btn));
      renderLogs();
    });
  });
  $('#log-auto').addEventListener('change', syncLogTimer);
  document.addEventListener('visibilitychange', syncLogTimer);

  // 外观面板与快捷键
  $('#btn-prefs').addEventListener('click', openPrefs);
  $('#prefs-dialog').addEventListener('click', (e) => {
    if (e.target === e.currentTarget || e.target.closest('[data-close]')) e.currentTarget.close();
  });
  document.addEventListener('keydown', onKey);
}

async function boot() {
  bindEvents();
  const status = await setRoute(currentRoute());
  if (status?.security && !status.security.adminConfigured) {
    window.location.replace('/setup');
  }
}

document.addEventListener('DOMContentLoaded', boot);
