'use strict';

const state = require('../store/state');
const cron = require('../lib/cron');
const github = require('./github');
const notify = require('./notify');
const logger = require('../logger');

const HEARTBEAT_TIMEOUT = 12000;

/** Forward heartbeat: a plain GET, exactly what healthchecks / uptime-kuma expect. */
async function pingHeartbeat(url, ok) {
  if (!url) {
    state.patch({ heartbeat: { at: new Date().toISOString(), ok: null, skipped: true } });
    return { skipped: true };
  }
  const target = ok ? url : `${url.replace(/\/$/, '')}/fail`;
  try {
    const res = await fetch(target, { method: 'GET', signal: AbortSignal.timeout(HEARTBEAT_TIMEOUT) });
    const okPing = res.ok;
    state.patch({ heartbeat: { at: new Date().toISOString(), ok: okPing, skipped: false } });
    if (!okPing) logger.warn(`心跳 ping 返回 HTTP ${res.status}`);
    return { ok: okPing, status: res.status };
  } catch (err) {
    state.patch({ heartbeat: { at: new Date().toISOString(), ok: false, skipped: false, error: err.message } });
    logger.warn(`心跳 ping 失败: ${err.message}`);
    return { ok: false, error: err.message };
  }
}

function scheduleIntervalHours(settings) {
  if (settings.schedule.mode === 'interval') return settings.schedule.intervalMinutes / 60;
  try {
    const first = cron.nextRun(settings.schedule.cron, new Date());
    const second = cron.nextRun(settings.schedule.cron, first);
    if (!first || !second) return 24;
    return Math.max(0.25, (second.getTime() - first.getTime()) / 3600000);
  } catch {
    return 24;
  }
}

/**
 * Reverse watchdog: read last-run.json straight from GitHub.
 *   - stale timestamp  -> "never ran" (the local scheduler is dead)
 *   - fresh + failed   -> "ran but failed" (alert immediately)
 */
async function reverseCheck({ settings, secrets, force = false }) {
  const w = settings.watchdog;
  if (!w.reverseEnabled) return { skipped: true, reason: 'disabled' };
  if (!settings.repo.owner || !settings.repo.name) {
    return { skipped: true, reason: 'only supported for github.com repositories' };
  }
  if (!/^https:\/\/github\.com\//i.test(settings.repo.url || '')) {
    return { skipped: true, reason: 'reverse watchdog only supports github.com remotes' };
  }
  if (!secrets.githubToken) return { skipped: true, reason: 'missing github token' };

  const checkedAt = new Date().toISOString();
  const intervalHours = scheduleIntervalHours(settings);
  const thresholdHours = Math.max(Number(w.staleHours) || 48, intervalHours * 2 + 2);

  let remote = null;
  try {
    remote = await github.getFile({
      token: secrets.githubToken,
      owner: settings.repo.owner,
      name: settings.repo.name,
      filePath: 'last-run.json',
      ref: settings.repo.branch,
    });
  } catch (err) {
    logger.warn(`反向看门狗读取 GitHub 失败: ${err.message}`);
    state.patch({ reverse: { checkedAt, error: err.message } });
    return { ok: false, error: err.message, checkedAt, thresholdHours, intervalHours };
  }

  let health = 'unknown';
  let ageHours = null;
  let record = null;

  if (!remote) {
    health = 'missing';
  } else {
    try { record = JSON.parse(remote.content); } catch { record = null; }
    const ts = record?.timestamp ? new Date(record.timestamp).getTime() : NaN;
    ageHours = Number.isFinite(ts) ? (Date.now() - ts) / 3600000 : Infinity;
    if (!Number.isFinite(ageHours) || ageHours > thresholdHours) health = 'stale';
    else if (record?.status !== 'success') health = 'failed';
    else health = 'ok';
  }

  let alerted = false;
  const lastAlert = state.get().reverse?.alertedAt ? new Date(state.get().reverse.alertedAt).getTime() : 0;
  const cooldownMs = (Number(w.cooldownHours) || 12) * 3600000;
  const canAlert = force || Date.now() - lastAlert > cooldownMs;

  if (health !== 'ok' && canAlert) {
    const lines = [];
    if (health === 'missing') {
      lines.push('GitHub 仓库里找不到 last-run.json —— 备份可能从未成功推送过。');
    } else if (health === 'stale') {
      lines.push(`GitHub 上的 last-run.json 已有 ${ageHours.toFixed(1)} 小时没有更新（阈值 ${thresholdHours.toFixed(0)} 小时）。`);
      lines.push('说明备份任务很可能根本没有在跑，而不只是失败。');
    } else {
      lines.push('最近一次记录显示备份失败。');
    }
    if (record?.timestamp) lines.push(`远端记录时间：${record.timestamp}`);
    if (record?.status) lines.push(`远端状态：${record.status}`);
    lines.push(`仓库：${settings.repo.owner}/${settings.repo.name} @ ${settings.repo.branch}`);

    const result = await notify.notify({
      settings,
      secrets,
      event: 'alert',
      title: '⚠️ 备份看门狗告警',
      message: lines.join('\n'),
      meta: { health, ageHours, thresholdHours },
    });
    alerted = result && !result.skipped;
  }

  state.patch({
    reverse: {
      checkedAt,
      health,
      ageHours,
      thresholdHours,
      remoteTimestamp: record?.timestamp || null,
      remoteStatus: record?.status || null,
      alertedAt: alerted ? checkedAt : state.get().reverse?.alertedAt || null,
    },
  });

  logger.info(`反向看门狗：${health}${ageHours !== null ? `（${ageHours.toFixed(1)}h）` : ''}`);
  return { ok: health === 'ok', health, ageHours, thresholdHours, checkedAt, remote: record, alerted };
}

module.exports = { pingHeartbeat, reverseCheck, scheduleIntervalHours };
