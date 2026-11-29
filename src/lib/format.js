'use strict';

const crypto = require('node:crypto');
const path = require('node:path');

function formatBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n < 0) return '—';
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = n / 1024;
  let i = 0;
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024;
    i += 1;
  }
  return `${value.toFixed(value >= 10 ? 0 : 1)} ${units[i]}`;
}

function formatDuration(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n < 0) return '—';
  if (n < 1000) return `${Math.round(n)} ms`;
  if (n < 60000) return `${(n / 1000).toFixed(1)} s`;
  const m = Math.floor(n / 60000);
  const s = Math.round((n % 60000) / 1000);
  return `${m}m ${s}s`;
}

/**
 * Secrets are never echoed back, not even partially. Knowing the first/last
 * characters of a master password or token measurably shrinks the search space,
 * and the UI only needs to say "configured / not configured".
 */
function maskSecret(value) {
  const v = String(value ?? '');
  if (!v) return '';
  // Deliberately no length, no first/last characters: any of that narrows a
  // brute-force search for the master or export password.
  return '••••••••';
}

function isMasked(value) {
  // Only a value made ENTIRELY of bullets is an untouched masked echo.
  // The old `includes('•')` test silently discarded any real password that
  // merely contained a bullet (v1.0.3, F8).
  return typeof value === 'string' && value.length > 0 && /^•+$/.test(value);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function truncate(text, max = 400) {
  const s = String(text ?? '');
  return s.length <= max ? s : `${s.slice(0, max)}…`;
}

/** File-safe slug for an org name, used in per-org export filenames and to
 *  match a backup file back to its org (name is the stable key across accounts). */
function orgSlug(name) {
  const slug = String(name || 'org')
    .normalize('NFKD')
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return slug || 'org';
}

/**
 * Short disambiguator for an org id, used in export filenames (v1.0.3, F2).
 * Real Bitwarden org ids are UUIDs, so the first 8 hex chars are used
 * (human-readable, matches what `bw list organizations` shows). Anything
 * else falls back to the first 8 hex chars of sha256(id) so the fragment is
 * always 8 lowercase hex chars and always stable for the same id.
 */
function orgIdFrag(id) {
  const hex = String(id || '').replace(/-/g, '').toLowerCase();
  if (/^[0-9a-f]{8}/.test(hex)) return hex.slice(0, 8);
  if (!id) return '00000000';
  return crypto.createHash('sha256').update(String(id)).digest('hex').slice(0, 8);
}

/** Org export filename: `<prefix>-org-<slug>-<idfrag>-<stamp>.json`.
 *  The id fragment is what keeps two orgs whose names slug to the same
 *  string (e.g. "A&B" and "A B" both slug to "A-B", and Bitwarden even
 *  allows two orgs with the same name) from overwriting each other. */
function orgExportFileName(prefix, org, stampText) {
  return `${prefix}-org-${orgSlug(org.name)}-${orgIdFrag(org.id)}-${stampText}.json`;
}

const ORG_FILE_RE = /-org-(.+)-([0-9a-f]{8})-(\d{8}-\d{6})\.json$/;
const ORG_FILE_RE_LEGACY = /-org-(.+)-(\d{8}-\d{6})\.json$/;

/**
 * Parse an org export filename. New (v1.0.3) names carry the org-id
 * fragment; legacy (v1.0.2) names carry the slug only. Returns null for
 * personal-vault files. The new pattern is tried first: the legacy pattern
 * would also match a new name (with the fragment glued onto the slug).
 */
function parseOrgFileName(name) {
  const base = path.basename(String(name || ''));
  let m = base.match(ORG_FILE_RE);
  if (m) return { slug: m[1], idfrag: m[2], stamp: m[3] };
  m = base.match(ORG_FILE_RE_LEGACY);
  if (m) return { slug: m[1], idfrag: null, stamp: m[2] };
  return null;
}

module.exports = { formatBytes, formatDuration, maskSecret, isMasked, sleep, truncate, orgSlug, orgIdFrag, orgExportFileName, parseOrgFileName };
