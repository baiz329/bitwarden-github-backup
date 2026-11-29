'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const { config } = require('../config');
const { AppError } = require('../lib/errors');
const { formatBytes, formatDuration, orgSlug, orgIdFrag, orgExportFileName, parseOrgFileName } = require('../lib/format');
const { isLoopbackUrl } = require('../lib/urls');
const { fingerprint, combineFingerprints } = require('./fingerprint');
const git = require('./git');
const retention = require('./retention');
const { createBwClient } = require('./bwcli');
const { notify: sendNotification } = require('./notify');
const watchdog = require('./watchdog');
const { backupAttachments } = require('./attachments');
const { verifyFileHeader } = require('./crypto-file');
const settingsStore = require('../store/settings');
const { store: secretsStore } = require('../store/secrets');
const state = require('../store/state');
const runs = require('../store/runs');
const runlock = require('./runlock');
const logger = require('../logger');

const REPO_README = `# Bitwarden vault backup

This repository is maintained by bitwarden-github-backup.
(The public project URL is filled in when the project is published;
until then there is no repository link to put here — do not invent one.)

Every \`*.json\` file here is an **encrypted** Bitwarden export
(\`bw export --format encrypted_json\`). It can only be opened with the export
password, which is **not** stored in this repository.

- \`last-run.json\` – heartbeat written by every run (timestamp, status, item count)
- \`vault/*.json\` – encrypted vault exports
- \`vault/attachments/*.tar.gz.enc\` – encrypted attachment archives

Restore instructions live in the project documentation (\`docs/RESTORE.md\`).

> Do not commit decrypted exports here. Keep this repository private.
`;

const REPO_GITIGNORE = `# keep the backup repository clean
*.part
tmp/
`;

function pad(n, len = 2) {
  return String(n).padStart(len, '0');
}

/** Local-time stamp used in file names, e.g. 20261127-030012. */
function stamp(date = new Date()) {
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

function humanTime(date = new Date()) {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function newRunId() {
  return `run_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
}

function validatePrereqs(settings, secrets) {
  if (!settings.repo.url) {
    throw new AppError('E_NO_REPO', '未配置 GitHub 仓库，请先在「设置」里填写 owner/repo');
  }
  if (!secrets.exportPassword) {
    throw new AppError('E_EXPORT_PASSWORD', '未配置导出加密口令（EXPORT_PASSWORD），没有它备份文件无法解密');
  }
  if (secrets.bwPassword && secrets.exportPassword === secrets.bwPassword) {
    throw new AppError(
      'E_SAME_PASSWORD',
      '导出密码不能和主密码相同：保险库丢失时，同一把密码会让备份也一起打不开',
    );
  }
  if (secrets.exportPassword.length < config.minExportPasswordLength) {
    throw new AppError(
      'E_WEAK_EXPORT_PASSWORD',
      `导出密码至少 ${config.minExportPasswordLength} 位，它是 GitHub 上密文的最后一道防线`,
    );
  }
  const isHttps = /^https?:\/\//i.test(settings.repo.url);
  // Exact hostname match after URL parsing (v1.0.3, F5): the old prefix
  // regex also accepted http://localhost.evil.example/ and
  // http://127.0.0.1.nip.io/, which would have skipped the token check
  // and let the token travel over plaintext HTTP.
  if (isHttps && !isLoopbackUrl(settings.repo.url) && !secrets.githubToken) {
    throw new AppError('E_NO_TOKEN', '未配置 GitHub token，无法推送到远端仓库');
  }
  if (!config.dryRun && !secrets.bwPassword) {
    throw new AppError('E_NO_MASTER', '未配置密码库主密码');
  }
}

function listStagingFiles() {
  try {
    return fs.readdirSync(config.stagingDir)
      .filter((name) => !name.startsWith('.') && !name.endsWith('.part'))
      .map((name) => path.join(config.stagingDir, name))
      .filter((file) => {
        try { return fs.statSync(file).isFile(); } catch { return false; }
      });
  } catch {
    return [];
  }
}

function stagingBytes() {
  return listStagingFiles().reduce((sum, file) => {
    try { return sum + fs.statSync(file).size; } catch { return sum; }
  }, 0);
}

/**
 * A corrupted staged file must never be pushed: that would replace a good
 * remote backup with garbage. Unusable files are moved aside and reported.
 */
function quarantineUnusable(file) {
  if (file.endsWith('.json')) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      // Real password-protected exports carry the ciphertext in `ct`, not
      // `data` (older account-encrypted exports use `data`); accept either.
      if (parsed.encrypted !== true || !(parsed.ct || parsed.data)) {
        throw new Error('缺少加密数据字段（ct/data）');
      }
    } catch (err) {
      const dir = path.join(config.stagingDir, 'rejected');
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const dest = path.join(dir, `${Date.now()}-${path.basename(file)}`);
      try { fs.renameSync(file, dest); } catch { /* ignore */ }
      logger.error(`暂存文件校验失败，已隔离 ${path.basename(file)}: ${err.message}`);
      return false;
    }
    return true;
  }
  if (file.endsWith('.tar.gz.enc')) return verifyFileHeader(file).ok;
  return true;
}

/** Copy every staged artefact into the local clone (copy, so a failed push keeps the source). */
function copyStagingToRepo(settings) {
  const targetDir = path.join(config.repoDir, settings.repo.folder);
  fs.mkdirSync(targetDir, { recursive: true, mode: 0o700 });
  const files = listStagingFiles();
  let copied = 0;
  for (const file of files) {
    if (!quarantineUnusable(file)) continue;
    const dest = path.join(targetDir, path.basename(file));
    fs.copyFileSync(file, dest);
    try { fs.chmodSync(dest, 0o600); } catch { /* Windows */ }
    copied += 1;
  }
  return copied;
}

function writeRepoDocs() {
  const readme = path.join(config.repoDir, 'README.md');
  const gitignore = path.join(config.repoDir, '.gitignore');
  const ensure = (file, content) => {
    const existing = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
    if (existing !== content) fs.writeFileSync(file, content, { mode: 0o644 });
  };
  ensure(readme, REPO_README);
  ensure(gitignore, REPO_GITIGNORE);
}

function writeLastRun(record) {
  const file = path.join(config.repoDir, 'last-run.json');
  fs.writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
}

/**
 * Best-effort: publish a failed last-run.json so the reverse watchdog can tell
 * "the job ran and failed" apart from "the job never ran". A failure here (for
 * example an invalid token) is expected and must not mask the original error.
 */
async function publishFailureHeartbeat({ settings, secrets, record }) {
  if (!settings.repo.url) return false;
  try {
    await git.ensureRepo({
      dir: config.repoDir,
      url: settings.repo.url,
      branch: settings.repo.branch,
      folder: settings.repo.folder,
      token: secrets.githubToken,
    });
    writeLastRun(record);
    await git.addAll(config.repoDir);
    if (await git.hasStagedChanges(config.repoDir)) {
      await git.commit(config.repoDir, `heartbeat: ${record.timestamp} · FAILED (${record.error})`);
      await git.pushWithRetry(config.repoDir, {
        url: settings.repo.url,
        branch: settings.repo.branch,
        token: secrets.githubToken,
        attempts: 1,
      });
    }
    logger.info('已把失败状态写入远端 last-run.json（反向看门狗可见）');
    return true;
  } catch (err) {
    logger.warn(`失败状态无法推送到远端（不影响本地记录）: ${err.message}`);
    return false;
  }
}

function walkFiles(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full));
    else out.push(full);
  }
  return out;
}

/** Retention group of a vault file: the personal vault, or one org vault.
 *  Files are grouped by the org segment of their name (slug + id fragment
 *  for v1.0.3 names, slug only for legacy v1.0.2 names) so two orgs that
 *  slug alike never share a quota. */
function vaultGroupKey(fileName) {
  const parsed = parseOrgFileName(fileName);
  if (!parsed) return 'personal';
  return `org:${parsed.slug}${parsed.idfrag ? `:${parsed.idfrag}` : ''}`;
}

/**
 * Apply retention to both vault exports and attachment archives.
 *
 * Vault files are grouped per vault first (v1.0.3, F1): the old code fed
 * every vault file into one pool, so with keep-last-n=30 a personal vault
 * plus one org only kept 15 runs, and with keep=1 a no-change heartbeat
 * run deleted the previous run's org file. Each vault now gets its own
 * quota, and `keptByVault` reports the kept count per vault.
 */
function applyRetention(settings) {
  const folder = path.join(config.repoDir, settings.repo.folder);
  const all = walkFiles(folder);
  const vaultFiles = all.filter((f) => f.endsWith('.json') && !f.includes(`${path.sep}attachments${path.sep}`));
  const attachmentFiles = all.filter((f) => f.endsWith('.tar.gz.enc'));

  const opts = { mode: settings.retention.mode, keep: settings.retention.keep };
  const byVault = new Map();
  for (const file of vaultFiles) {
    const key = vaultGroupKey(path.basename(file));
    if (!byVault.has(key)) byVault.set(key, []);
    byVault.get(key).push(file);
  }
  const keptByVault = {};
  const vaultDeletions = [];
  for (const [key, files] of byVault) {
    const dels = retention.selectDeletions(files, opts);
    vaultDeletions.push(...dels);
    keptByVault[key] = files.length - dels.length;
  }
  const attachmentDeletions = retention.selectDeletions(attachmentFiles, opts);
  const deletions = [...vaultDeletions, ...attachmentDeletions];
  for (const file of deletions) {
    try {
      fs.unlinkSync(file);
      logger.info(`保留策略删除旧备份 ${path.relative(config.repoDir, file)}`);
    } catch (err) {
      logger.warn(`删除旧备份失败 ${file}: ${err.message}`);
    }
  }
  // Kept counts are per kind: attachment deletions must not shrink the vault
  // kept count (the old formula could even go negative).
  return {
    deleted: deletions.length,
    kept: vaultFiles.length - vaultDeletions.length,
    keptByVault,
    keptAttachments: attachmentFiles.length - attachmentDeletions.length,
  };
}

function listVersions(settings) {
  const folder = path.join(config.repoDir, settings.repo.folder);
  const files = walkFiles(folder);
  return files
    .map((file) => {
      try {
        const stat = fs.statSync(file);
        return {
          name: path.basename(file),
          path: path.relative(config.repoDir, file).split(path.sep).join('/'),
          bytes: stat.size,
          mtime: stat.mtime.toISOString(),
          date: retention.parseTimestamp(file)?.toISOString() || null,
          type: file.endsWith('.tar.gz.enc') ? 'attachments' : 'vault',
        };
      } catch {
        return null;
      }
    })
    .filter(Boolean)
    .sort((a, b) => String(b.name).localeCompare(String(a.name)));
}

/**
 * Full vault inventory for last-run.json: every vault file currently in the
 * repo, with the org id resolved from the filename (slug + id fragment)
 * against this run's orgs. Personal files carry organizationId null.
 * Legacy v1.0.2 filenames (slug only) match by slug; if two orgs share a
 * slug the id is left null and restore falls back to filename matching.
 */
function listVaultInventory(settings, organizations) {
  return listVersions(settings)
    .filter((v) => v.type === 'vault')
    .map((v) => {
      let organizationId = null;
      const parsed = parseOrgFileName(v.name);
      if (parsed && organizations) {
        const org = organizations.find((o) => orgSlug(o.name) === parsed.slug
          && (!parsed.idfrag || orgIdFrag(o.id) === parsed.idfrag));
        organizationId = org ? org.id : null;
      }
      return { file: v.path, bytes: v.bytes, organizationId };
    });
}

function verifyBackupFile(filePath) {
  if (!fs.existsSync(filePath)) return { ok: false, reason: '文件不存在' };
  const bytes = fs.statSync(filePath).size;
  if (bytes < 64) return { ok: false, reason: '文件过小，可能已损坏', bytes };
  if (filePath.endsWith('.enc')) {
    const header = verifyFileHeader(filePath);
    return { ok: header.ok, reason: header.reason, bytes };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (parsed.encrypted !== true) return { ok: false, reason: '不是加密导出（encrypted != true）', bytes };
    if (!(parsed.ct || parsed.data)) return { ok: false, reason: '缺少加密数据字段（ct/data）', bytes };
    return { ok: true, reason: '加密 JSON 结构完整', bytes };
  } catch (err) {
    return { ok: false, reason: `JSON 解析失败：${err.message}`, bytes };
  }
}

/** Stages that run before any repo artefact exists. Only a failure in one of
 *  these may be pushed to the remote as a heartbeat; once repo-sync started,
 *  the local copy may hold a partial backup and pushing could overwrite good
 *  remote state with it. */
const PRE_REPO_SYNC_STAGES = new Set([
  'init', 'connect', 'unlock', 'sync',
  'export-plain', 'list-organizations', 'export-plain-org',
  'fingerprint', 'export-encrypted', 'attachments',
]);

let inflight = null;

function isRunning() {
  return Boolean(inflight);
}

/**
 * Export filenames for one run (v1.0.3, F2): personal vault first, then one
 * per org. Org filenames carry the org-id fragment, so two orgs whose names
 * slug alike ("A&B" and "A B" both slug to "A-B", and Bitwarden even allows
 * two orgs with the same name) never overwrite each other. A filename
 * collision inside one run is a hard error, never a silent overwrite.
 */
function buildVaultFileNames(prefix, orgVaults, stampText) {
  const files = [{ fileName: `${prefix}-${stampText}.json`, organizationId: null }];
  for (const { org } of orgVaults) {
    files.push({
      fileName: orgExportFileName(prefix, org, stampText),
      organizationId: org.id,
    });
  }
  const seen = new Set();
  for (const f of files) {
    if (seen.has(f.fileName)) {
      throw new AppError(
        'E_EXPORT_NAME_COLLISION',
        `导出文件名冲突：${f.fileName} 在同一次运行里出现两次，拒绝继续以免覆盖备份`,
      );
    }
    seen.add(f.fileName);
  }
  return files;
}

/**
 * One backup run. Never throws for operational failures: the run record carries
 * the outcome so the UI, history and notifications all agree.
 */
async function runBackup(options = {}) {
  if (inflight) throw new AppError('E_BUSY', '已有备份任务正在执行，请稍候');
  // Cross-process lock (v1.0.3, F6): the in-process `inflight` flag alone
  // cannot stop a CLI process racing the built-in scheduler in the same
  // data directory.
  const lock = runlock.acquireLock(config.dataDir);
  inflight = execute(options).finally(() => { lock.release(); inflight = null; });
  return inflight;
}

async function execute({ trigger = 'manual' } = {}) {
  const startedMs = Date.now();
  const run = {
    id: newRunId(),
    startedAt: new Date(startedMs).toISOString(),
    finishedAt: null,
    durationMs: null,
    trigger,
    status: 'running',
    changed: false,
    steps: [],
    itemCount: null,
    folderCount: null,
    attachmentCount: null,
    file: null,
    fileSize: null,
    files: [],
    organizations: [],
    commit: null,
    pushAttempts: 0,
    error: null,
    version: config.version,
  };

  let settings;
  let secrets;
  let bw = null;
  let stageName = 'init';

  const step = async (name, fn) => {
    stageName = name;
    const t = Date.now();
    try {
      const result = await fn();
      run.steps.push({ name, status: 'ok', ms: Date.now() - t });
      return result;
    } catch (err) {
      run.steps.push({ name, status: 'failed', ms: Date.now() - t, detail: logger.redact(err.message) });
      throw err;
    }
  };

  state.patch({ lastAttemptAt: run.startedAt, lastRunId: run.id });
  logger.info(`=== 开始备份 (${trigger}, ${run.id}) ===`);

  try {
    const resolved = settingsStore.resolve();
    settings = resolved.settings;
    secrets = secretsStore.raw();
    validatePrereqs(settings, secrets);

    bw = createBwClient(settings, secrets);
    const prefix = settings.export.filePrefix;
    const now = new Date();

    await step('connect', async () => {
      await bw.ensureServer();
      await bw.ensureLogin();
    });
    await step('unlock', async () => { await bw.unlock(); });
    await step('sync', async () => { await bw.sync(); });

    const plain = await step('export-plain', async () => bw.exportPlain());

    // Organization vaults: `bw export` without --organizationid only covers
    // the personal vault, so each org is exported separately (v1.0.1 silently
    // skipped them). Disable with export.organizations=false.
    let orgs = [];
    if (settings.export.organizations !== false) {
      orgs = await step('list-organizations', async () => bw.listOrganizations());
    }
    const orgVaults = [];
    for (const org of orgs) {
      const vault = await step('export-plain-org', async () => bw.exportPlain(org.id));
      orgVaults.push({ org, vault });
    }

    const parts = [
      { scope: 'personal', ...fingerprint(plain) },
      ...orgVaults.map(({ org, vault }) => ({
        scope: `org:${org.id}`, orgId: org.id, orgName: org.name, ...fingerprint(vault),
      })),
    ];
    const fp = await step('fingerprint', async () => combineFingerprints(parts));
    run.itemCount = fp.itemCount;
    run.folderCount = fp.folderCount;
    run.attachmentCount = fp.attachmentCount;
    run.organizations = fp.organizations;

    const previous = state.get().fingerprint;
    // A matching fingerprint is not enough: if the local clone lost its vault
    // files (repo reset, directory deleted, remote switched), the change-only
    // path would never push again. Force a full export in that case.
    const hasLocalVaultCopy = listVersions(settings).some((v) => v.type === 'vault');
    const repoSwitched = Boolean(state.get().repoUrl) && state.get().repoUrl !== settings.repo.url;
    const branchSwitched = Boolean(state.get().repoBranch) && state.get().repoBranch !== settings.repo.branch;
    const changed = !previous || previous.hash !== fp.hash || !hasLocalVaultCopy || repoSwitched || branchSwitched;
    run.changed = changed;
    if (changed && previous && previous.hash === fp.hash) {
      logger.warn(
        `内容未变化，但${repoSwitched ? '仓库地址已更换' : '本地仓库里没有可用的密码库文件'}，本次强制导出并推送`,
      );
    }
    logger.info(
      `指纹 ${fp.hash.slice(7, 23)}… 条目 ${fp.itemCount} / 目录 ${fp.folderCount} / 附件 ${fp.attachmentCount}${fp.organizations.length ? ` / 组织 ${fp.organizations.length} 个（${fp.organizations.map((o) => `${o.name || o.id}:${o.itemCount}`).join('、')}）` : ''} → ${changed ? '有变化，准备推送' : '无变化，只更新心跳'}`,
    );

    const stampNow = stamp(now);
    if (changed) {
      const vaultFiles = buildVaultFileNames(prefix, orgVaults, stampNow);
      const exported = [];
      for (const vf of vaultFiles) {
        const stagingPath = path.join(config.stagingDir, vf.fileName);
        const info = await step('export-encrypted', async () => bw.exportEncrypted(stagingPath, secrets.exportPassword, vf.organizationId));
        if (info.bytes > config.maxRepoFileBytes) {
          throw new AppError('E_TOO_LARGE', `备份文件 ${formatBytes(info.bytes)} 超过 GitHub 100 MiB 单文件限制`);
        }
        exported.push({
          file: `${settings.repo.folder}/${vf.fileName}`,
          bytes: info.bytes,
          organizationId: vf.organizationId,
        });
      }
      run.files = exported;
      run.file = exported[0].file;
      run.fileSize = exported[0].bytes;

      if (settings.export.attachments) {
        // Attachments live in the personal vault and in org vaults alike;
        // merge all items so one archive covers every vault.
        const allVaults = {
          items: [...(plain.items || []), ...orgVaults.flatMap(({ vault }) => vault.items || [])],
        };
        const att = await step('attachments', async () => backupAttachments({
          bw,
          vault: allVaults,
          workDir: config.stagingDir,
          prefix,
          ts: stampNow,
          exportPassword: secrets.exportPassword,
          maxBytes: config.maxRepoFileBytes,
        }));
        if (att) {
          run.attachmentFile = `${settings.repo.folder}/attachments/${path.basename(att.file)}`;
          run.attachmentBytes = att.bytes;
          run.attachmentDownloaded = att.count;
          // attachments live in their own sub-directory inside the repo
          const attDir = path.join(config.repoDir, settings.repo.folder, 'attachments');
          fs.mkdirSync(attDir, { recursive: true, mode: 0o700 });
          fs.copyFileSync(att.file, path.join(attDir, path.basename(att.file)));
          fs.unlinkSync(att.file);
        }
      }
    }

    await step('repo-sync', async () => {
      await git.ensureRepo({
        dir: config.repoDir,
        url: settings.repo.url,
        branch: settings.repo.branch,
        folder: settings.repo.folder,
        token: secrets.githubToken,
      });
      writeRepoDocs();
      const copied = copyStagingToRepo(settings);
      // Retention first, so the manifest describes what is actually left in
      // the repo — not files retention is about to delete.
      const retentionResult = applyRetention(settings);
      run.retentionDeleted = retentionResult.deleted;
      if (copied) logger.info(`已复制 ${copied} 个待推送文件到本地仓库`);
      const lastRunRecord = {
        schema: 1,
        timestamp: new Date().toISOString(),
        status: 'success',
        trigger,
        runId: run.id,
        itemCount: fp.itemCount,
        folderCount: fp.folderCount,
        attachmentCount: fp.attachmentCount,
        changed,
        file: run.file,
        fileSize: run.fileSize,
        // Full vault inventory (v1.0.3, F4): every vault file in the repo,
        // not just this run's exports. Heartbeat runs (changed=false) used
        // to write files: [], so restore.sh could not resolve org names
        // from the manifest at all.
        files: listVaultInventory(settings, fp.organizations),
        organizations: fp.organizations,
        // Honest coverage statement: what this backup does and does not contain.
        coverage: {
          personalVault: true,
          organizations: fp.organizations.map((o) => ({ id: o.id, name: o.name, itemCount: o.itemCount })),
          attachments: settings.export.attachments ? 'included' : 'not-backed-up',
        },
        fingerprint: fp.hash.slice(0, 19),
        retriedFiles: Math.max(0, copied - (changed ? run.files.length : 0)),
        version: config.version,
      };
      writeLastRun(lastRunRecord);
    });

    await step('commit', async () => {
      await git.addAll(config.repoDir);
      const hasChanges = await git.hasStagedChanges(config.repoDir);
      if (!hasChanges) {
        run.commit = (await git.lastCommit(config.repoDir))?.hash?.slice(0, 7) || null;
        logger.info('没有需要提交的变更');
        return;
      }
      const parts = [`${fp.itemCount} items`];
      if (fp.organizations.length) parts.push(`${fp.organizations.length} orgs`);
      if (run.attachmentDownloaded) parts.push(`${run.attachmentDownloaded} attachments`);
      const message = changed
        ? `backup: ${humanTime(now)} · ${parts.join(' + ')}`
        : `heartbeat: ${humanTime(now)} · no change`;
      await git.commit(config.repoDir, message);
      run.commit = (await git.lastCommit(config.repoDir))?.hash?.slice(0, 7) || null;
      logger.info(`已提交 ${run.commit}`);
    });

    await step('push', async () => {
      const result = await git.pushWithRetry(config.repoDir, {
        url: settings.repo.url,
        branch: settings.repo.branch,
        token: secrets.githubToken,
        attempts: 3,
      });
      run.pushAttempts = result.attempts;
      logger.info(`已推送到 ${settings.repo.owner}/${settings.repo.name}@${settings.repo.branch}（第 ${result.attempts} 次尝试）`);
    });

    // success bookkeeping
    for (const file of listStagingFiles()) {
      try { fs.unlinkSync(file); } catch { /* ignore */ }
    }
    state.patch({
      fingerprint: { ...fp, at: new Date().toISOString() },
      repoUrl: settings.repo.url,
      repoBranch: settings.repo.branch,
      lastSuccessAt: new Date().toISOString(),
      lastError: null,
    });

    run.status = 'success';
    run.finishedAt = new Date().toISOString();
    run.durationMs = Date.now() - startedMs;

    await sendNotification({
      settings,
      secrets,
      event: 'success',
      title: '✅ 密码库备份成功',
      message: [
        `时间：${humanTime(new Date())}`,
        `条目：${fp.itemCount} 条 / ${fp.folderCount} 个目录${fp.attachmentCount ? ` / ${fp.attachmentCount} 个附件` : ''}`,
        `覆盖：个人库 ✓${fp.organizations.length ? ` / 组织库 ${fp.organizations.length} 个（${fp.organizations.map((o) => `${o.name || o.id} ${o.itemCount} 条`).join('、')}）` : ' / 无组织库'} / 附件${settings.export.attachments ? '已备份' : '未备份'}`,
        `变化：${changed ? '有变化，已推送新版本' : '无变化，仅更新心跳'}`,
        run.file ? `文件：${path.basename(run.file)}（${formatBytes(run.fileSize)}）${run.files.length > 1 ? ` 等 ${run.files.length} 个` : ''}` : null,
        run.retentionDeleted ? `清理：删除 ${run.retentionDeleted} 个旧版本` : null,
        `用时：${formatDuration(run.durationMs)}`,
      ].filter(Boolean).join('\n'),
      meta: { runId: run.id, commit: run.commit, changed },
    }).catch((err) => logger.warn(`成功通知发送异常: ${err.message}`));

    if (settings.watchdog.heartbeatEnabled) {
      await watchdog.pingHeartbeat(secrets.healthcheckUrl, true);
    }
  } catch (err) {
    const code = err.code || 'E_UNKNOWN';
    run.status = 'failed';
    run.error = { code, message: logger.redact(err.message || String(err)), stage: stageName };
    run.finishedAt = new Date().toISOString();
    run.durationMs = Date.now() - startedMs;

    state.patch({
      lastError: { ...run.error, at: run.finishedAt },
      lastAttemptAt: run.startedAt,
    });

    logger.error(`备份失败 [${stageName}/${code}]: ${err.message}`);
    if (err.stack) logger.debug(err.stack);

    // Keep the encrypted files staged for the next attempt, and make the local
    // heartbeat record honest (it stays uncommitted until a push succeeds).
    if (settings) {
      const failedRecord = {
        schema: 1,
        timestamp: new Date().toISOString(),
        status: 'failed',
        trigger,
        runId: run.id,
        stage: stageName,
        error: code,
        // This file is committed and pushed: only a redacted, truncated
        // summary may ever leave the machine.
        errorMessage: logger.redact(String(err.message || '')).slice(0, 300),
        itemCount: run.itemCount,
        changed: run.changed,
        version: config.version,
      };
      try {
        writeLastRun(failedRecord);
      } catch { /* repo may not exist yet */ }

      if (secrets && PRE_REPO_SYNC_STAGES.has(stageName)) {
        // Only failures before any repo artefact exists may be pushed as a
        // heartbeat. Once repo-sync started, the local copy may hold a partial
        // backup; pushing then could overwrite good remote state.
        await publishFailureHeartbeat({ settings, secrets, record: failedRecord });
      }

      if (secrets) {
        await sendNotification({
          settings,
          secrets,
          event: 'failure',
          title: '❌ 密码库备份失败',
          message: [
            `时间：${humanTime(new Date())}`,
            `阶段：${stageName}`,
            `原因：${err.message}`,
            `错误码：${code}`,
            listStagingFiles().length ? `已保留 ${listStagingFiles().length} 个本地文件，下次运行会重试推送` : null,
          ].filter(Boolean).join('\n'),
          meta: { runId: run.id, stage: stageName, code },
        }).catch((e) => logger.warn(`失败通知发送异常: ${e.message}`));

        if (settings.watchdog.heartbeatEnabled) {
          await watchdog.pingHeartbeat(secrets.healthcheckUrl, false);
        }
      }
    }
  } finally {
    if (bw) {
      try { await bw.lock(); } catch { /* ignore */ }
    }
    run.finishedAt = run.finishedAt || new Date().toISOString();
    run.durationMs = run.durationMs || Date.now() - startedMs;
    runs.add(run);
    logger.info(`=== 备份结束 (${run.status}, ${formatDuration(run.durationMs)}) ===`);
  }

  return run;
}

module.exports = {
  runBackup,
  isRunning,
  listVersions,
  verifyBackupFile,
  listStagingFiles,
  stagingBytes,
  stamp,
  humanTime,
  applyRetention,
  vaultGroupKey,
  buildVaultFileNames,
  listVaultInventory,
};
