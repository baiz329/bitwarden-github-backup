'use strict';

const { sha256Hex } = require('../lib/crypto');

/**
 * Keys that change on every sync even when nothing the user cares about changed.
 * `revisionDate` in particular is bumped by the server on any touch.
 */
const VOLATILE_KEYS = new Set(['revisionDate', 'deletedDate', 'lastRevisionDate']);

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
}

function normalize(value) {
  if (Array.isArray(value)) return value.map(normalize);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      if (VOLATILE_KEYS.has(key)) continue;
      if (value[key] === undefined) continue;
      out[key] = normalize(value[key]);
    }
    return out;
  }
  return value;
}

function normalizeAttachments(attachments) {
  if (!Array.isArray(attachments)) return [];
  return attachments
    .map((att) => ({
      id: att.id || '',
      fileName: att.fileName || '',
      size: Number(att.size) || 0,
    }))
    .sort((a, b) => String(a.id).localeCompare(String(b.id)));
}

function byId(a, b) {
  return String(a.id || '').localeCompare(String(b.id || ''));
}

/**
 * Canonical fingerprint of a plaintext vault export.
 *
 * Rules that matter:
 *  - never fingerprint the encrypted export (random salt => always different);
 *  - strip volatile fields (revisionDate, signed attachment URLs);
 *  - sort everything so serialization order cannot cause false positives.
 */
function fingerprint(vault) {
  const items = (Array.isArray(vault?.items) ? vault.items : [])
    .map((item) => {
      const copy = { ...item };
      if (copy.attachments) copy.attachments = normalizeAttachments(copy.attachments);
      return normalize(copy);
    })
    .sort(byId);

  const folders = (Array.isArray(vault?.folders) ? vault.folders : [])
    .map((folder) => ({ id: folder.id || '', name: folder.name || '' }))
    .sort(byId);

  const collections = (Array.isArray(vault?.collections) ? vault.collections : [])
    .map((c) => ({ id: c.id || '', name: c.name || '', externalId: c.externalId || null }))
    .sort(byId);

  const attachmentCount = items.reduce((sum, item) => sum + (item.attachments?.length || 0), 0);
  const canonical = stableStringify({ folders, items, collections });

  return {
    hash: `sha256:${sha256Hex(canonical)}`,
    itemCount: items.length,
    folderCount: folders.length,
    attachmentCount,
    bytes: Buffer.byteLength(canonical, 'utf8'),
  };
}

/**
 * Merge several per-vault fingerprints into one run fingerprint. The combined
 * hash covers each part's hash, so a change in any vault (personal or org)
 * changes the run fingerprint; counts are summed for the overview.
 */
function combineFingerprints(parts) {
  const normalized = (Array.isArray(parts) ? parts : []).filter((p) => p && p.hash);
  const combined = `sha256:${sha256Hex(normalized.map((p) => `${p.scope || 'personal'}:${p.hash}`).join('\n'))}`;
  const sum = (key) => normalized.reduce((n, p) => n + (Number(p[key]) || 0), 0);
  return {
    hash: combined,
    itemCount: sum('itemCount'),
    folderCount: sum('folderCount'),
    attachmentCount: sum('attachmentCount'),
    organizations: normalized.filter((p) => p.scope !== 'personal').map((p) => ({
      id: p.orgId || null,
      name: p.orgName || null,
      itemCount: Number(p.itemCount) || 0,
      hash: p.hash,
    })),
  };
}

module.exports = { fingerprint, stableStringify, normalize, normalizeAttachments, combineFingerprints };
