'use strict';

const { config } = require('../config');
const { readJson, writeJson } = require('../lib/jsonstore');

const EMPTY = {
  fingerprint: null,
  repoUrl: null,
  repoBranch: null,
  lastAttemptAt: null,
  lastSuccessAt: null,
  lastRunId: null,
  nextRunAt: null,
  heartbeat: { at: null, ok: null },
  reverse: { checkedAt: null, alertedAt: null, remoteTimestamp: null, remoteStatus: null },
  lastError: null,
};

let cache = null;

function get() {
  if (!cache) {
    const raw = readJson(config.stateFile, null);
    cache = { ...JSON.parse(JSON.stringify(EMPTY)), ...(raw || {}) };
  }
  return cache;
}

function patch(partial) {
  const next = { ...get(), ...(partial || {}) };
  cache = next;
  writeJson(config.stateFile, next, { mode: 0o600 });
  return next;
}

module.exports = { get, patch };
