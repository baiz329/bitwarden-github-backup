'use strict';

const path = require('node:path');

const FILE_RE = /-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})\.(?:json|enc|tar\.gz\.enc)$/;

/** Extract the backup timestamp from a file name (local time). */
function parseTimestamp(filePath) {
  const name = path.basename(String(filePath));
  const m = name.match(FILE_RE);
  if (!m) return null;
  const [, y, mo, d, h, mi, s] = m.map(Number);
  const date = new Date(y, mo - 1, d, h, mi, s);
  return Number.isNaN(date.getTime()) ? null : date;
}

function isoWeekKey(date) {
  const d = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
  const day = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((d - yearStart) / 86400000 + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
}

const DAY = 86400000;

/**
 * Decide which files to delete.
 *
 * keep-all     – never delete
 * keep-last-n  – keep the newest N
 * tiered       – keep every backup of the last 7 days, one per week up to
 *                8 weeks, one per month up to 14 months, drop the rest
 */
function selectDeletions(files, options = {}) {
  const mode = options.mode || 'keep-last-n';
  const keep = Math.max(1, Number(options.keep) || 30);
  const now = options.now ? new Date(options.now) : new Date();

  const entries = files
    .map((file) => {
      const filePath = typeof file === 'string' ? file : file.path;
      const date = (typeof file === 'object' && file.date) ? new Date(file.date) : parseTimestamp(filePath);
      return date && !Number.isNaN(date.getTime()) ? { path: filePath, date } : null;
    })
    .filter(Boolean)
    .sort((a, b) => b.date - a.date);

  if (!entries.length) return [];

  // Safety net: never delete the newest file, and never delete something that
  // was written in the last hour (guards against clock skew / a run that just
  // produced a file and is about to push it).
  const protectedPaths = new Set([entries[0].path]);
  for (const entry of entries) {
    if (now.getTime() - entry.date.getTime() < 60 * 60 * 1000) protectedPaths.add(entry.path);
  }
  const guard = (list) => list.filter((p) => !protectedPaths.has(p));

  if (mode === 'keep-all') return [];
  if (mode === 'keep-last-n') return guard(entries.slice(keep).map((e) => e.path));

  const weekSeen = new Set();
  const monthSeen = new Set();
  const deletions = [];

  for (const entry of entries) {
    const ageDays = (now.getTime() - entry.date.getTime()) / DAY;
    if (ageDays <= 7) continue; // recent: keep everything
    if (ageDays <= 56) {
      const key = isoWeekKey(entry.date);
      if (!weekSeen.has(key)) { weekSeen.add(key); continue; }
      deletions.push(entry.path);
      continue;
    }
    if (ageDays <= 420) {
      const key = `${entry.date.getFullYear()}-${String(entry.date.getMonth() + 1).padStart(2, '0')}`;
      if (!monthSeen.has(key)) { monthSeen.add(key); continue; }
      deletions.push(entry.path);
      continue;
    }
    deletions.push(entry.path);
  }
  return guard(deletions);
}

module.exports = { selectDeletions, parseTimestamp, isoWeekKey };
