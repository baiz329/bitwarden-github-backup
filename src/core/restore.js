'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { config } = require('../config');
const { AppError } = require('../lib/errors');
const { formatBytes, truncate, orgSlug, parseOrgFileName } = require('../lib/format');
const { sanitizedEnv } = require('../lib/exec');
const git = require('./git');
const { BwClient } = require('./bwcli');
const settingsStore = require('../store/settings');
const { store: secretsStore } = require('../store/secrets');
const logger = require('../logger');

const SAFE_REF = /^[0-9A-Za-z._/-]{1,200}$/;

function assertSafeRef(ref) {
  if (!SAFE_REF.test(String(ref || '')) || String(ref).startsWith('-') || String(ref).includes('..')) {
    throw new AppError('E_REF', '非法的版本引用');
  }
  return ref;
}

/** Resolve the repository folder (e.g. "vault") inside the local clone. */
function repoFolder(settings) {
  return settingsStore.sanitizeFolder(settings.repo.folder);
}

function ensureClone(settings, secrets) {
  return git.ensureRepo({
    dir: config.repoDir,
    url: settings.repo.url,
    branch: settings.repo.branch,
    folder: repoFolder(settings),
    token: secrets.githubToken,
  });
}

/** Files in the repository at a given revision (no working-tree dependency). */
function listAtRef(settings, ref = `origin/${settings.repo.branch}`) {
  assertSafeRef(ref);
  const folder = repoFolder(settings);
  const res = spawnSync(
    'git',
    // -c core.quotepath=false on the command line: non-ASCII filenames (e.g.
    // an org name in Chinese) must come back as UTF-8, not octal escapes.
    // The clone config sets the same key, but parsing must not depend on a
    // config file that something else may rewrite.
    ['-C', config.repoDir, '-c', 'core.quotepath=false', 'ls-tree', '-r', '-l', ref, '--', folder],
    { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, env: sanitizedEnv() },
  );
  if (res.status !== 0) {
    throw new AppError('E_GIT_TREE', truncate(String(res.stderr || '').trim(), 300) || '读取仓库文件列表失败');
  }
  return String(res.stdout || '')
    .split('\n')
    .filter((line) => line.includes('\t'))
    .map((line) => {
      const [meta, file] = line.split('\t');
      const parts = meta.trim().split(/\s+/);
      const size = Number(parts[3]) || 0;
      return {
        path: file,
        name: path.basename(file),
        bytes: size,
        type: file.endsWith('.tar.gz.enc') ? 'attachments' : 'vault',
      };
    });
}

/** Org exports are named `<prefix>-org-<slug>[-<idfrag>]-<stamp>.json` (the
 *  id fragment is new in v1.0.3); the personal vault is
 *  `<prefix>-<stamp>.json`. */
function isOrgFile(name) {
  return parseOrgFileName(name) !== null;
}

function latestFile(settings, ref = `origin/${settings.repo.branch}`) {
  const versions = listAtRef(settings, ref)
    .filter((v) => v.type === 'vault' && v.path.endsWith('.json') && !isOrgFile(v.name))
    .sort((a, b) => String(b.name).localeCompare(String(a.name)));
  if (!versions.length) throw new AppError('E_NO_BACKUP', '仓库里还没有任何密码库备份文件');
  return versions[0].path;
}

/** Newest file per vault: the personal vault plus the newest file of each org.
 *  One timestamp group is one complete backup. */
function latestFiles(settings, ref = `origin/${settings.repo.branch}`) {
  const versions = listAtRef(settings, ref)
    .filter((v) => v.type === 'vault' && v.path.endsWith('.json'))
    .sort((a, b) => String(b.name).localeCompare(String(a.name)));
  if (!versions.length) throw new AppError('E_NO_BACKUP', '仓库里还没有任何密码库备份文件');
  const byVault = new Map();
  for (const v of versions) {
    // Group by vault: personal, or one key per org (slug + id fragment
    // when present, so two orgs that slug alike stay separate).
    const parsed = parseOrgFileName(v.name);
    const key = parsed ? `org:${parsed.slug}${parsed.idfrag ? `:${parsed.idfrag}` : ''}` : 'personal';
    if (!byVault.has(key)) byVault.set(key, v.path);
  }
  return [...byVault.values()];
}

/** All git revisions that touched a file, newest first. */
function history(settings, file) {
  const res = spawnSync(
    'git',
    ['-C', config.repoDir, 'log', '--format=%H%x09%aI%x09%s', '--', file],
    { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, env: sanitizedEnv() },
  );
  if (res.status !== 0) {
    throw new AppError('E_GIT_LOG', truncate((res.stderr || '').trim(), 300) || 'git log 失败');
  }
  return String(res.stdout || '')
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [ref, date, message] = line.split('\t');
      return { ref, date, message };
    });
}

function readFileAtRef(file, ref) {
  assertSafeRef(ref);
  const rel = String(file || '').replace(/\\/g, '/');
  if (!rel || rel.includes('..') || path.isAbsolute(rel)) {
    throw new AppError('E_PATH', '非法的备份文件路径');
  }
  const res = spawnSync(
    'git',
    ['-C', config.repoDir, 'show', `${ref}:${rel}`],
    // Backup files are capped at 95 MiB (GitHub single-file limit); 128 MiB
    // leaves headroom without letting one huge object eat the process.
    { maxBuffer: 128 * 1024 * 1024, env: sanitizedEnv() },
  );
  if (res.status !== 0) {
    throw new AppError('E_GIT_SHOW', truncate(String(res.stderr || '').trim(), 300) || '读取版本失败');
  }
  return res.stdout;
}

function verifyPayload(buffer) {
  if (!buffer || buffer.length < 64) throw new AppError('E_VERIFY', '文件过小，可能已损坏');
  let parsed;
  try {
    parsed = JSON.parse(buffer.toString('utf8'));
  } catch (err) {
    throw new AppError('E_VERIFY', `不是合法 JSON：${err.message}`);
  }
  // Real password-protected exports carry the ciphertext in `ct`, not `data`.
  if (parsed.encrypted !== true || !(parsed.ct || parsed.data)) {
    throw new AppError('E_VERIFY', '不是加密导出（encrypted != true），拒绝写入');
  }
  return { bytes: buffer.length };
}

/**
 * Pull one version out of the repository. Only encrypted exports are written,
 * and only to the restore directory with 0600 permissions.
 */
async function pull({ settings, secrets, file, ref, outDir }) {
  // Awaited: the clone setup (init/fetch/checkout) must finish before the
  // file is read out of it. This used to be fire-and-forget, so a pull on
  // a fresh data dir raced `git init` (see cli.js ensureClone note).
  await ensureClone(settings, secrets);
  const rev = ref || `origin/${settings.repo.branch}`;
  const target = file || latestFile(settings, rev);
  const buffer = readFileAtRef(target, rev);
  const { bytes } = verifyPayload(buffer);

  const dir = path.resolve(outDir || config.restoreDir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const dest = path.join(dir, `${stamp}-${path.basename(target)}`);
  fs.writeFileSync(dest, buffer, { mode: 0o600 });
  try { fs.chmodSync(dest, 0o600); } catch { /* Windows */ }
  logger.info(`已从 ${rev} 拉取 ${target} → ${dest}（${formatBytes(bytes)}）`);
  return { file: dest, bytes, ref: rev, source: target };
}

/** Strip the `pull()` timestamp prefix (`<14 digits>-`) from a filename.
 *  `pull()` writes pulled files as `<stamp>-<repo basename>` so two pulls
 *  never collide in the restore directory; every lookup below must compare
 *  against the repo name, not the prefixed local name. */
const PULL_STAMP_RE = /^\d{14}-/;

function stripPullPrefix(name) {
  return String(name || '').replace(PULL_STAMP_RE, '');
}

/** Map a backup file back to its org, from the last-run.json manifest in the
 *  local clone (falls back to the org slug + id fragment in the filename).
 *
 *  v1.0.4 fix: the old code compared the manifest entry's basename against
 *  the pulled file's basename, but `pull()` prefixes the local name with a
 *  timestamp, so the manifest lookup NEVER matched for pulled files; the
 *  fallback then dropped the id fragment and `resolveTargetOrgId` matched
 *  on the slug alone, so two orgs that slug alike (e.g. "A&B" and "A B")
 *  both resolved to the first one and the second import died with
 *  E_TARGET_NOT_EMPTY (observed 2026-11-28 on OCI2). The id fragment now
 *  travels the whole path, and the manifest is matched on the stripped
 *  repo name (or, failing that, on slug + id fragment). */
function orgForFile(file) {
  const base = stripPullPrefix(path.basename(file));
  try {
    const record = JSON.parse(fs.readFileSync(path.join(config.repoDir, 'last-run.json'), 'utf8'));
    const parsedFile = parseOrgFileName(base);
    const entry = (record.files || []).find((f) => {
      const entryBase = stripPullPrefix(path.basename(f.file || ''));
      if (entryBase === base) return true;
      if (!parsedFile) return false;
      const entryParsed = parseOrgFileName(entryBase);
      return !!entryParsed
        && entryParsed.slug === parsedFile.slug
        && entryParsed.idfrag === parsedFile.idfrag;
    });
    if (entry?.organizationId) {
      const org = (record.organizations || []).find((o) => o.id === entry.organizationId);
      const parsed = parseOrgFileName(base);
      return {
        id: entry.organizationId,
        name: org?.name || null,
        slug: org ? orgSlug(org.name) : (parsed ? parsed.slug : null),
        idfrag: parsed ? parsed.idfrag : null,
      };
    }
    // Manifest present but this file is not listed (e.g. an older backup
    // predating the manifest): fall through to the filename.
  } catch { /* manifest missing or unreadable: fall through to the filename */ }
  // Filename fallback: keep the id fragment — it is the only thing that
  // distinguishes two orgs whose names slug to the same string. The name
  // is unknown here, so resolveTargetOrgId must refuse rather than guess
  // when the slug matches more than one target org.
  const parsed = parseOrgFileName(base);
  return parsed ? { id: null, name: null, slug: parsed.slug, idfrag: parsed.idfrag } : null;
}

/** The target account has its own org ids; match by org name (or filename
 *  slug) and refuse with a clear message when it has no such org. When the
 *  name is unknown and the slug matches more than one target org (two orgs
 *  that slug alike), refuse loudly instead of silently importing into the
 *  first one — the wrong org is worse than no import. */
async function resolveTargetOrgId(bw, org) {
  const orgs = await bw.listOrganizations();
  if (org.name) {
    const byName = orgs.find((o) => o.name === org.name);
    if (byName) return byName.id;
  }
  const bySlug = org.slug ? orgs.filter((o) => orgSlug(o.name) === org.slug) : [];
  if (bySlug.length === 1) return bySlug[0].id;
  if (bySlug.length > 1) {
    throw new AppError(
      'E_IMPORT_ORG_AMBIGUOUS',
      `目标账号里有多个组织与「${org.slug}」同名（slug 冲突），无法仅凭文件名区分，`
      + '请确认 last-run.json 清单完整，或用 --file 指定单个文件导入',
    );
  }
  throw new AppError(
    'E_IMPORT_ORG',
    `目标账号里没有名为「${org.name || org.slug}」的组织，请先在目标账号创建同名组织再导入`,
  );
}

/**
 * Import into a SEPARATE, EMPTY account.
 *
 * Deliberately never reuses the backup account: importing a vault into the
 * account it was exported from creates thousands of duplicates. The caller
 * must unlock the target account in its own bw profile and hand us that
 * session. We also never ask for the target's master password.
 */
async function importVault({ settings, secrets, file }) {
  if (config.dryRun) {
    return `dry-run: 已模拟导入 ${path.basename(file)}（目标会话未校验）`;
  }
  const session = process.env.BWB_IMPORT_SESSION;
  const home = process.env.BWB_IMPORT_HOME;
  if (!session || !home) {
    throw new AppError(
      'E_IMPORT_TARGET',
      '为避免把备份导入到正在备份的账号（会产生重复条目），--import 需要一个独立的目标账号：'
      + '先 `HOME=<空目录> bw login && bw unlock`，再设置 BWB_IMPORT_HOME 与该账号的 BWB_IMPORT_SESSION。',
    );
  }
  const bw = new BwClient({
    cliPath: settings.bw.cliPath || 'bw',
    serverUrl: settings.bw.serverUrl,
    home,
  });
  bw.session = session;
  // An org file belongs to the target account's org of the same name, not
  // to the personal vault (org ids differ between accounts).
  const org = orgForFile(file);
  const organizationId = org ? await resolveTargetOrgId(bw, org) : null;
  // Importing into a non-empty vault creates duplicates; refuse unless the
  // operator explicitly says this is intentional.
  const list = await bw.exec(['list', 'items'], {
    allowFailure: true, extraEnv: bw.sessionEnv(), timeout: 120000,
  });
  if (list.code !== 0) {
    // A failed list means the target session is unusable (locked, expired,
    // or the profile was locked by an earlier step). Importing anyway would
    // be worse than refusing: `bw import` with a dead session prompts for
    // the master password on stderr and -- with stdin closed -- exits 0
    // having imported nothing (observed 2026-11-27 on bw 2026.11.1), so a
    // silent no-op would look like success. Fail loudly instead.
    throw new AppError(
      'E_IMPORT_SESSION',
      '无法读取目标账号的条目列表，目标会话可能已失效或被锁定：请重新 `bw unlock`，'
      + '把新的 BWB_IMPORT_SESSION 交给本次导入，再试一次。',
    );
  }
  if (process.env.BWB_IMPORT_ALLOW_NONEMPTY !== '1') {
    let items = null;
    try { items = JSON.parse(list.stdout); } catch { items = null; }
    if (Array.isArray(items)) {
      // A personal file only cares about personal items: org items already
      // in the target must not block it (and vice versa). Counting all
      // items here made a whole-set restore always refuse the personal
      // file once the org file had landed (observed 2026-11-27).
      const existing = organizationId
        ? items.filter((it) => it.organizationId === organizationId).length
        : items.filter((it) => !it.organizationId).length;
      if (existing > 0) {
        throw new AppError(
          'E_TARGET_NOT_EMPTY',
          organizationId
            ? `目标账号的组织里已有 ${existing} 条条目，导入会产生重复。确认无误后可设置 BWB_IMPORT_ALLOW_NONEMPTY=1 再试。`
            : `目标账号的个人库里已有 ${existing} 条条目，导入会产生重复。确认无误后可设置 BWB_IMPORT_ALLOW_NONEMPTY=1 再试。`,
        );
      }
    }
  }
  return bw.importPasswordProtected(file, secrets.exportPassword, organizationId);
}

/**
 * Lock the import target's vault once, after ALL files of one --import run
 * have been imported. Deliberately NOT called per file: `bw lock` invalidates
 * the session key, so locking after the first file of a whole-set restore
 * made every later file silently import nothing (bw 2026.11.1 prompts for
 * the master password, then exits 0 on EOF). The CLI calls this once in a
 * finally around the whole import loop.
 */
async function lockImportSession({ settings, home, session }) {
  if (!home || !session) return;
  const bw = new BwClient({
    cliPath: settings.bw.cliPath || 'bw',
    serverUrl: settings.bw.serverUrl,
    home,
  });
  bw.session = session;
  try { await bw.lock(); } catch { /* ignore */ }
}

function resolveContext() {
  const { settings } = settingsStore.resolve();
  const secrets = secretsStore.raw();
  if (!settings.repo.url) throw new AppError('E_NO_REPO', '未配置 GitHub 仓库');
  return { settings, secrets };
}

module.exports = {
  history,
  listAtRef,
  pull,
  importVault,
  lockImportSession,
  latestFile,
  latestFiles,
  orgForFile,
  resolveTargetOrgId,
  ensureClone,
  verifyPayload,
  resolveContext,
  assertSafeRef,
  repoFolder,
};
