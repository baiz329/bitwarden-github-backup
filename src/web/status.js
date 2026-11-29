'use strict';

const fs = require('node:fs');
const { config } = require('../config');
const settingsStore = require('../store/settings');
const { store: secretsStore } = require('../store/secrets');
const state = require('../store/state');
const runs = require('../store/runs');
const backup = require('../core/backup');
const scheduler = require('../scheduler');
const git = require('../core/git');
const { createBwClient } = require('../core/bwcli');
const { keyFingerprint } = require('../store/keyring');
const auth = require('./auth');

const STARTED_AT = Date.now();
let bwCache = { at: 0, value: null };

function summarizeRun(run) {
  if (!run) return null;
  return {
    id: run.id,
    startedAt: run.startedAt,
    finishedAt: run.finishedAt,
    durationMs: run.durationMs,
    trigger: run.trigger,
    status: run.status,
    changed: run.changed,
    itemCount: run.itemCount,
    file: run.file,
    fileSize: run.fileSize,
    files: run.files || [],
    organizations: run.organizations || [],
    commit: run.commit,
    pushAttempts: run.pushAttempts,
    error: run.error,
    steps: run.steps,
  };
}

async function bwStatus(settings, secrets) {
  const configured = Boolean(settings.bw.serverUrl || secrets.bwPassword || secrets.bwClientId || config.dryRun);
  if (!configured) return { state: 'unconfigured' };
  if (Date.now() - bwCache.at < 60000 && bwCache.value) return bwCache.value;

  let value;
  try {
    const client = createBwClient(settings, secrets);
    const status = await client.status();
    value = {
      state: status.status,
      email: status.userEmail,
      serverUrl: status.serverUrl,
      lastSync: status.lastSync,
      cliVersion: await client.cliVersion(),
      checkedAt: new Date().toISOString(),
    };
  } catch (err) {
    value = { state: 'error', error: err.message, checkedAt: new Date().toISOString() };
  }
  bwCache = { at: Date.now(), value };
  return value;
}

async function build() {
  const { settings, locked } = settingsStore.resolve();
  const secrets = secretsStore.raw();
  const st = state.get();
  const lastRun = runs.latest();
  const versions = backup.listVersions(settings);
  const totalBytes = versions.reduce((sum, v) => sum + v.bytes, 0);
  const vaultVersions = versions.filter((v) => v.type === 'vault');

  let pending = 0;
  if (settings.repo.url && fs.existsSync(config.repoDir)) {
    try {
      pending = await git.pendingCommits(config.repoDir, settings.repo.branch, {
        url: settings.repo.url,
        token: secrets.githubToken,
      });
    } catch { pending = 0; }
  }

  return {
    app: {
      version: config.version,
      dryRun: config.dryRun,
      uptimeSeconds: Math.floor((Date.now() - STARTED_AT) / 1000),
      now: new Date().toISOString(),
      node: process.version,
      dataDir: config.dataDir,
      keyFile: config.keyFile,
      keyFingerprint: (() => {
        try { return keyFingerprint(); } catch { return null; }
      })(),
    },
    schedule: {
      ...scheduler.nextRunInfo(),
      nextAt: st.nextRunAt,
      avoidStart: settings.schedule.avoidStart || null,
      avoidEnd: settings.schedule.avoidEnd || null,
    },
    running: backup.isRunning(),
    lastRun: summarizeRun(lastRun),
    recent: runs.list(10).map(summarizeRun),
    vault: {
      itemCount: st.fingerprint?.itemCount ?? null,
      folderCount: st.fingerprint?.folderCount ?? null,
      attachmentCount: st.fingerprint?.attachmentCount ?? null,
      organizations: st.fingerprint?.organizations ?? null,
      exportAttachments: settings.export.attachments,
      exportOrganizations: settings.export.organizations !== false,
      fingerprintAt: st.fingerprint?.at || null,
      lastSuccessAt: st.lastSuccessAt,
      lastAttemptAt: st.lastAttemptAt,
      lastError: st.lastError,
    },
    repo: {
      url: settings.repo.url,
      owner: settings.repo.owner,
      name: settings.repo.name,
      branch: settings.repo.branch,
      folder: settings.repo.folder,
      pendingCommits: pending,
      versionCount: vaultVersions.length,
      attachmentCount: versions.filter((v) => v.type === 'attachments').length,
      totalBytes,
      stagingFiles: backup.listStagingFiles().length,
      stagingBytes: backup.stagingBytes(),
      retention: settings.retention,
    },
    bw: await bwStatus(settings, secrets),
    watchdog: {
      heartbeat: {
        enabled: settings.watchdog.heartbeatEnabled,
        configured: Boolean(secrets.healthcheckUrl),
        at: st.heartbeat?.at || null,
        ok: st.heartbeat?.ok ?? null,
      },
      reverse: {
        enabled: settings.watchdog.reverseEnabled,
        checkedAt: st.reverse?.checkedAt || null,
        health: st.reverse?.health || null,
        ageHours: st.reverse?.ageHours ?? null,
        thresholdHours: st.reverse?.thresholdHours ?? null,
        remoteTimestamp: st.reverse?.remoteTimestamp || null,
        remoteStatus: st.reverse?.remoteStatus || null,
        errored: st.reverse?.error || null,
      },
    },
    security: {
      adminConfigured: auth.isInitialized(),
      secretsFile: config.secretsFile,
      exportPasswordConfigured: Boolean(secretsStore.get('exportPassword')),
      masterPasswordFromEnv: secretsStore.sourceOf('bwPassword') === 'env',
      tokenFromEnv: secretsStore.sourceOf('githubToken') === 'env',
    },
    locked,
  };
}

module.exports = { build, summarizeRun, bwStatus };
