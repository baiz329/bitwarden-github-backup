'use strict';

const { config } = require('../config');
const { readJson, writeJson } = require('../lib/jsonstore');

const MAX_RUNS = 200;
let cache = null;

function load() {
  if (cache) return cache;
  const raw = readJson(config.runsFile, { runs: [] });
  cache = Array.isArray(raw?.runs) ? raw.runs : [];
  return cache;
}

function list(limit = 50) {
  return load().slice(0, Math.max(1, Math.min(MAX_RUNS, limit)));
}

function get(id) {
  return load().find((run) => run.id === id) || null;
}

function add(run) {
  const runs = load();
  runs.unshift(run);
  if (runs.length > MAX_RUNS) runs.length = MAX_RUNS;
  writeJson(config.runsFile, { runs }, { mode: 0o600 });
  return run;
}

function latest() {
  return load()[0] || null;
}

function latestSuccess() {
  return load().find((run) => run.status === 'success') || null;
}

module.exports = { list, get, add, latest, latestSuccess };
