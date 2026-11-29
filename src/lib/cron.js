'use strict';

const { AppError } = require('./errors');

const ALIASES = {
  '@yearly': '0 0 1 1 *',
  '@annually': '0 0 1 1 *',
  '@monthly': '0 0 1 * *',
  '@weekly': '0 0 * * 0',
  '@daily': '0 0 * * *',
  '@midnight': '0 0 * * *',
  '@hourly': '0 * * * *',
};

const FIELDS = [
  { name: 'minute', min: 0, max: 59 },
  { name: 'hour', min: 0, max: 23 },
  { name: 'dayOfMonth', min: 1, max: 31 },
  { name: 'month', min: 1, max: 12 },
  { name: 'dayOfWeek', min: 0, max: 7 },
];

function parseValue(token, field) {
  const n = Number(token);
  if (!Number.isInteger(n) || n < field.min || n > field.max) {
    throw new AppError('E_CRON', `Cron ${field.name} value out of range: ${token}`);
  }
  // Do NOT map 7 → 0 here: `0-7` must expand to the whole week, and mapping
  // the range end first collapses it to Sunday only. The 7 → 0 mapping lives
  // in parseField's add loop, which runs after the range is computed.
  return n;
}

function parseField(expr, field) {
  const values = new Set();
  for (const part of expr.split(',')) {
    if (!part) throw new AppError('E_CRON', `Empty cron ${field.name} segment`);
    let range = part;
    let step = 1;
    const slash = part.split('/');
    if (slash.length === 2) {
      range = slash[0];
      step = Number(slash[1]);
      if (!Number.isInteger(step) || step <= 0) {
        throw new AppError('E_CRON', `Invalid cron step: ${part}`);
      }
    } else if (slash.length > 2) {
      throw new AppError('E_CRON', `Invalid cron segment: ${part}`);
    }

    let from;
    let to;
    if (range === '*') {
      from = field.min;
      to = field.max;
    } else if (range.includes('-')) {
      const [a, b] = range.split('-');
      from = parseValue(a, field);
      to = parseValue(b, field);
      if (from > to) throw new AppError('E_CRON', `Invalid cron range: ${range}`);
    } else {
      from = parseValue(range, field);
      to = slash.length === 2 ? field.max : from;
    }

    for (let v = from; v <= to; v += step) {
      values.add(v === 7 && field.name === 'dayOfWeek' ? 0 : v);
    }
  }
  return values;
}

function parse(expression) {
  const raw = String(expression || '').trim();
  const expr = ALIASES[raw.toLowerCase()] || raw;
  if (!expr) throw new AppError('E_CRON', 'Cron expression is empty');
  const parts = expr.split(/\s+/);
  if (parts.length !== 5) {
    throw new AppError('E_CRON', 'Cron expression must contain exactly 5 fields');
  }
  const sets = FIELDS.map((field, i) => parseField(parts[i], field));
  const [minutes, hours, doms, months, dows] = sets;
  return {
    expression: expr,
    minutes: [...minutes].sort((a, b) => a - b),
    hours: [...hours].sort((a, b) => a - b),
    doms,
    months,
    dows,
    domRestricted: parts[2] !== '*',
    dowRestricted: parts[4] !== '*',
  };
}

function dayMatches(parsed, date) {
  if (!parsed.months.has(date.getMonth() + 1)) return false;
  const domOk = parsed.doms.has(date.getDate());
  const dowOk = parsed.dows.has(date.getDay());
  if (parsed.domRestricted && parsed.dowRestricted) return domOk || dowOk;
  if (parsed.domRestricted) return domOk;
  if (parsed.dowRestricted) return dowOk;
  return true;
}

/** Next matching minute strictly after `from` (local time, honours TZ). */
function nextRun(expression, from = new Date()) {
  const parsed = typeof expression === 'string' ? parse(expression) : expression;
  const start = new Date(from.getTime());
  start.setSeconds(0, 0);
  start.setMinutes(start.getMinutes() + 1);

  // Search far enough to reach 29 Feb (up to ~4 years away); 800 days could
  // never find it and returned null for a valid schedule.
  for (let offset = 0; offset < 1500; offset += 1) {
    const day = new Date(start.getFullYear(), start.getMonth(), start.getDate() + offset);
    if (!dayMatches(parsed, day)) continue;
    for (const hour of parsed.hours) {
      for (const minute of parsed.minutes) {
        const candidate = new Date(
          day.getFullYear(), day.getMonth(), day.getDate(), hour, minute, 0, 0,
        );
        if (candidate.getTime() >= start.getTime()) return candidate;
      }
    }
  }
  return null;
}

/** Rough human readable hint used by the UI, e.g. "每天 03:00". */
function describe(expression) {
  const parsed = parse(expression);
  const m = parsed.minutes;
  const h = parsed.hours;
  if (parsed.expression === '0 * * * *') return '每小时整点';
  if (parsed.domRestricted && !parsed.dowRestricted && m.length === 1 && h.length === 1) {
    return `每月 ${[...parsed.doms].join(',')} 日 ${String(h[0]).padStart(2, '0')}:${String(m[0]).padStart(2, '0')}`;
  }
  if (!parsed.domRestricted && parsed.dowRestricted && m.length === 1 && h.length === 1) {
    return `每周 ${[...parsed.dows].join(',')} 的 ${String(h[0]).padStart(2, '0')}:${String(m[0]).padStart(2, '0')}`;
  }
  if (!parsed.domRestricted && !parsed.dowRestricted && m.length === 1 && h.length === 1) {
    return `每天 ${String(h[0]).padStart(2, '0')}:${String(m[0]).padStart(2, '0')}`;
  }
  if (m.length === 1 && h.length === 24) return `每小时的 ${String(m[0]).padStart(2, '0')} 分`;
  if (m.length === 1 && h.length > 1) {
    return `每天 ${h.join(',')} 点的 ${String(m[0]).padStart(2, '0')} 分`;
  }
  return parsed.expression;
}

module.exports = { parse, nextRun, describe, ALIASES };
