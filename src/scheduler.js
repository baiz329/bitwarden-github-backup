'use strict';

const { config } = require('./config');
const cron = require('./lib/cron');
const settingsStore = require('./store/settings');
const { store: secretsStore } = require('./store/secrets');
const state = require('./store/state');
const backup = require('./core/backup');
const watchdog = require('./core/watchdog');
const logger = require('./logger');

let timer = null;
let nextRunAt = null;
let ticking = false;
let lastWatchdogAt = 0;
const WATCHDOG_INTERVAL_MS = 60 * 60 * 1000;

/** A fresh install has neither a repository nor an export password: the timer
 * must stay idle instead of filling the history with predictable failures. */
function isConfigured(settings) {
  try {
    const secrets = secretsStore.load().raw();
    return Boolean(settings.repo.url && secrets.exportPassword);
  } catch {
    return false;
  }
}

function intervalMs(settings) {
  return Math.max(5, Number(settings.schedule.intervalMinutes) || 1440) * 60000;
}

function minutesOf(hhmm) {
  const [h, m] = String(hhmm || '').split(':').map(Number);
  return Number.isInteger(h) && Number.isInteger(m) ? h * 60 + m : null;
}

/** Is `date` inside the avoid window? Windows may cross midnight. */
function inAvoidWindow(date, start, end) {
  const a = minutesOf(start);
  const b = minutesOf(end);
  if (a === null || b === null || a === b) return false;
  const m = date.getHours() * 60 + date.getMinutes();
  return a < b ? (m >= a && m < b) : (m >= a || m < b);
}

/** Push `date` forward to the first minute after the avoid window. */
function shiftOutOfAvoid(date, start, end) {
  if (!inAvoidWindow(date, start, end)) return date;
  const b = minutesOf(end);
  let out = new Date(date.getTime());
  for (let i = 0; i < 4; i += 1) {
    out.setHours(Math.floor(b / 60), b % 60, 0, 0);
    if (out.getTime() <= date.getTime()) out.setDate(out.getDate() + 1);
    if (!inAvoidWindow(out, start, end)) return out;
    out.setDate(out.getDate() + 1);
  }
  return out;
}

/** Next scheduled time; for interval mode it is derived from the last attempt. */
function computeNext(settings, from = new Date()) {
  if (!settings.schedule.enabled) return null;
  const { avoidStart, avoidEnd } = settings.schedule;
  if (settings.schedule.mode === 'cron') {
    try {
      const next = cron.nextRun(settings.schedule.cron, from);
      return next ? shiftOutOfAvoid(next, avoidStart, avoidEnd) : null;
    } catch (err) {
      logger.error(`Cron 表达式无效: ${err.message}`);
      return null;
    }
  }
  const last = state.get().lastAttemptAt ? new Date(state.get().lastAttemptAt) : null;
  if (!last) return shiftOutOfAvoid(new Date(from.getTime() + intervalMs(settings)), avoidStart, avoidEnd);
  const next = new Date(last.getTime() + intervalMs(settings));
  const base = next.getTime() <= from.getTime() ? from : next;
  return shiftOutOfAvoid(base, avoidStart, avoidEnd);
}

function nextRunInfo() {
  const { settings } = settingsStore.resolve();
  return {
    at: nextRunAt ? nextRunAt.toISOString() : null,
    enabled: settings.schedule.enabled,
    mode: settings.schedule.mode,
    cron: settings.schedule.cron,
    intervalMinutes: settings.schedule.intervalMinutes,
    description: settings.schedule.mode === 'cron'
      ? safeDescribe(settings.schedule.cron)
      : `每 ${settings.schedule.intervalMinutes} 分钟`,
  };
}

function safeDescribe(expression) {
  try { return cron.describe(expression); } catch { return expression; }
}

async function trigger(triggerName) {
  if (backup.isRunning()) {
    logger.warn('已有备份在跑，跳过本次触发');
    return null;
  }
  try {
    return await backup.runBackup({ trigger: triggerName });
  } catch (err) {
    logger.error(`备份任务异常: ${err.message}`);
    return null;
  }
}

/**
 * The reverse watchdog must run on its own schedule, not only when someone
 * opens the web UI: its whole job is to notice that backups stopped happening.
 */
async function maybeRunWatchdog(settings) {
  if (!settings.watchdog.reverseEnabled) return;
  if (Date.now() - lastWatchdogAt < WATCHDOG_INTERVAL_MS) return;
  lastWatchdogAt = Date.now();
  try {
    await watchdog.reverseCheck({ settings, secrets: secretsStore.raw() });
  } catch (err) {
    logger.warn(`反向看门狗检查失败: ${err.message}`);
  }
}

async function tick() {
  if (ticking) return;
  ticking = true;
  try {
    const { settings } = settingsStore.resolve();
    await maybeRunWatchdog(settings);
    if (!settings.schedule.enabled || !isConfigured(settings)) {
      nextRunAt = null;
      return;
    }
    const now = new Date();
    if (!nextRunAt) {
      nextRunAt = computeNext(settings, now);
      state.patch({ nextRunAt: nextRunAt?.toISOString() || null });
      return;
    }
    if (now.getTime() < nextRunAt.getTime()) return;

    if (inAvoidWindow(now, settings.schedule.avoidStart, settings.schedule.avoidEnd)) {
      nextRunAt = shiftOutOfAvoid(now, settings.schedule.avoidStart, settings.schedule.avoidEnd);
      state.patch({ nextRunAt: nextRunAt.toISOString() });
      logger.info(`当前处于避开时段，顺延到 ${nextRunAt.toLocaleString()}`);
      return;
    }

    logger.info(`定时任务触发（原定 ${nextRunAt.toISOString()}）`);
    nextRunAt = computeNext(settings, new Date());
    state.patch({ nextRunAt: nextRunAt?.toISOString() || null });
    await trigger('schedule');
    nextRunAt = computeNext(settingsStore.resolve().settings, new Date());
    state.patch({ nextRunAt: nextRunAt?.toISOString() || null });
  } catch (err) {
    logger.error(`调度器异常: ${err.message}`);
  } finally {
    ticking = false;
  }
}

function start() {
  if (timer) return;
  const { settings } = settingsStore.resolve();

  if (!isConfigured(settings)) {
    nextRunAt = null;
    state.patch({ nextRunAt: null });
    timer = setInterval(tick, config.tickMs);
    if (timer.unref) timer.unref();
    logger.info('尚未完成配置（仓库 / 导出密码），定时任务保持待命');
    return;
  }

  nextRunAt = computeNext(settings, new Date());

  // Catch up when the container was down across one or more windows.
  const lastAttempt = state.get().lastAttemptAt ? new Date(state.get().lastAttemptAt).getTime() : 0;
  const staleAfter = (settings.schedule.mode === 'interval' ? intervalMs(settings) : 24 * 3600000) * 1.5;
  if (settings.schedule.enabled && (!lastAttempt || Date.now() - lastAttempt > staleAfter)) {
    nextRunAt = new Date(Date.now() + 20000);
    logger.info('距上次备份已超过一个周期，20 秒后执行补跑');
  }
  state.patch({ nextRunAt: nextRunAt?.toISOString() || null });

  timer = setInterval(tick, config.tickMs);
  if (timer.unref) timer.unref();
  logger.info(`调度器已启动：${nextRunAt ? nextRunAt.toLocaleString() : '未启用'}`);
}

function stop() {
  if (timer) clearInterval(timer);
  timer = null;
}

/** Recompute after the user changes settings. */
function refresh() {
  const { settings } = settingsStore.resolve();
  nextRunAt = isConfigured(settings) ? computeNext(settings, new Date()) : null;
  state.patch({ nextRunAt: nextRunAt?.toISOString() || null });
  return nextRunInfo();
}

module.exports = {
  start, stop, tick, trigger, nextRunInfo, refresh, computeNext,
  inAvoidWindow, shiftOutOfAvoid, minutesOf, maybeRunWatchdog,
};
