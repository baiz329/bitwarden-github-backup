'use strict';

const { AppError } = require('../lib/errors');
const { truncate } = require('../lib/format');
const logger = require('../logger');

const TIMEOUT = 12000;

function shouldSend(events, event) {
  if (!events || events === 'never') return false;
  // A watchdog alert means "your backups may not exist" — it must not be
  // filtered out by a success/failure preference.
  if (event === 'alert') return true;
  if (events === 'always') return true;
  if (events === 'failure') return event === 'failure';
  if (events === 'success') return event === 'success';
  return false;
}

async function postJson(url, body, headers = {}) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json; charset=utf-8', ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(TIMEOUT),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new AppError('E_NOTIFY', `HTTP ${res.status} ${truncate(text, 120)}`);
  }
  return res;
}

async function postText(url, text, headers = {}) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'text/plain; charset=utf-8', ...headers },
    body: text,
    signal: AbortSignal.timeout(TIMEOUT),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new AppError('E_NOTIFY', `HTTP ${res.status} ${truncate(body, 120)}`);
  }
  return res;
}

function buildProviders(settings, secrets) {
  const n = settings.notify;
  const list = [];

  if (n.bark?.enabled && secrets.barkKey) {
    list.push({
      name: 'bark',
      send: ({ title, message, level }) => postJson(
        `${(n.bark.server || 'https://api.day.app').replace(/\/$/, '')}/${secrets.barkKey}`,
        {
          title,
          body: message,
          group: 'bitwarden-github-backup',
          level: level === 'error' ? 'timeSensitive' : 'active',
          isArchive: 1,
        },
      ),
    });
  }

  if (n.ntfy?.enabled && secrets.ntfyTopic) {
    list.push({
      name: 'ntfy',
      send: ({ title, message, level }) => postText(
        `${(n.ntfy.server || 'https://ntfy.sh').replace(/\/$/, '')}/${encodeURIComponent(secrets.ntfyTopic)}`,
        `${title}\n\n${message}`,
        {
          // HTTP headers must stay ASCII: the Chinese title goes in the body.
          Title: level === 'error' ? 'Bitwarden backup FAILED' : 'Bitwarden backup OK',
          Priority: level === 'error' ? '4' : '3',
          Tags: level === 'error' ? 'warning' : 'floppy_disk',
          ...(secrets.ntfyToken ? { Authorization: `Bearer ${secrets.ntfyToken}` } : {}),
        },
      ),
    });
  }

  if (n.gotify?.enabled && n.gotify.server && secrets.gotifyToken) {
    list.push({
      name: 'gotify',
      send: ({ title, message, level }) => postJson(
        `${n.gotify.server.replace(/\/$/, '')}/message?token=${encodeURIComponent(secrets.gotifyToken)}`,
        { title, message, priority: level === 'error' ? 8 : 4 },
      ),
    });
  }

  if (n.telegram?.enabled && secrets.telegramToken && n.telegram.chatId) {
    list.push({
      name: 'telegram',
      send: ({ title, message }) => postJson(
        `https://api.telegram.org/bot${secrets.telegramToken}/sendMessage`,
        { chat_id: n.telegram.chatId, text: `${title}\n\n${message}`, disable_web_page_preview: true },
      ),
    });
  }

  if (n.webhook?.enabled && secrets.webhookUrl) {
    list.push({
      name: 'webhook',
      send: ({ title, message, event, meta }) => postJson(secrets.webhookUrl, {
        event,
        title,
        message,
        timestamp: new Date().toISOString(),
        meta: meta || {},
      }),
    });
  }

  return list;
}

/**
 * Fan-out notification. Individual provider failures are collected, never
 * thrown: a broken Bark key must not turn a successful backup into a failure.
 */
async function notify({ settings, secrets, event, title, message, meta }) {
  // Notification bodies leave the machine: scrub anything that looks like a
  // registered secret before it reaches a third-party push service.
  title = logger.redact(title);
  message = logger.redact(message);
  const events = settings.notify.events;
  if (event !== 'test' && !shouldSend(events, event)) {
    return { skipped: true, reason: `events=${events}` };
  }
  const providers = buildProviders(settings, secrets);
  if (!providers.length) return { skipped: true, reason: 'no provider enabled' };

  const results = [];
  for (const provider of providers) {
    const payload = { title, message, event, meta, level: event === 'failure' || event === 'alert' ? 'error' : 'info' };
    let ok = false;
    let error = null;
    for (let attempt = 1; attempt <= 2 && !ok; attempt += 1) {
      try {
        await provider.send(payload);
        ok = true;
      } catch (err) {
        error = err.message;
        if (attempt === 1) await new Promise((r) => setTimeout(r, 2000));
      }
    }
    results.push({ provider: provider.name, ok, error });
    if (!ok) logger.warn(`通知发送失败 (${provider.name}): ${error}`);
  }
  return { results };
}

module.exports = { notify, buildProviders, shouldSend };
