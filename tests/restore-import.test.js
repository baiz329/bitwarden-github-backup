'use strict';

/**
 * v1.0.2 restore-import fixes (found by the 2026-11-27 OCI2 end-to-end run
 * against real bw 2026.11.1 + real Vaultwarden 1.37.5):
 *
 * 1. The non-empty guard counted ALL items for a personal file, so a
 *    whole-set restore always refused the personal file once the org file
 *    had landed (the target then "already had 2 items" -- the org ones).
 *    Personal imports must only count personal items.
 * 2. importVault locked the target vault after EVERY file. `bw lock`
 *    invalidates the session key, so in a whole-set restore the second
 *    file's `bw import` prompted for the master password on stderr and --
 *    with stdin closed -- exited 0 having imported nothing: a silent
 *    failure that looked like success. The lock must happen once, after
 *    all files, and a dead session must fail loudly (E_IMPORT_SESSION)
 *    instead of letting the import silently no-op.
 *
 * The fake bw below is an executable node script (shebang); these tests
 * therefore run on Linux/macOS only and skip on Windows, like the
 * end-to-end tests that need a Linux git.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');

const ROOT = path.resolve(__dirname, '..');
const CLI = path.join(ROOT, 'src', 'cli.js');
const SKIP_WIN = process.platform === 'win32';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bwb-restore-data-'));
const keyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bwb-restore-key-'));
process.env.BWB_DATA_DIR = dataDir;
process.env.BWB_KEY_DIR = keyDir;

const ORG_SRC_ID = 'org-src-11111111-1111-1111-1111-111111111111';
const ORG_TGT_ID = 'org-tgt-22222222-2222-2222-2222-222222222222';
const PERSONAL_FILE = 'vault/vault-20261127-150000.json';
const ORG_FILE = 'vault/vault-org-E2E组织-20261127-150000.json';

function tmp(name) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `bwb-restore-${name}-`));
}

function writeFakeBw(dir, stateDir) {
  const fake = path.join(dir, 'fake-bw');
  // The state dir is baked into the script: the app spawns bw with a
  // sanitized environment, so a FAKE_BW_STATE env var would never arrive.
  fs.writeFileSync(fake, `#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const state = ${JSON.stringify(stateDir)};
const args = process.argv.slice(2);
const log = (line) => fs.appendFileSync(path.join(state, 'calls.log'), line + '\\n');
const readJson = (name) => JSON.parse(fs.readFileSync(path.join(state, name), 'utf8'));
if (args[0] === 'list' && args[1] === 'items') {
  log('list items');
  if (fs.existsSync(path.join(state, 'locked'))) {
    process.stderr.write('? Master password: [input is hidden] ');
    process.exit(1);
  }
  process.stdout.write(JSON.stringify(readJson('items.json')));
} else if (args[0] === 'list' && args[1] === 'organizations') {
  log('list organizations');
  process.stdout.write(JSON.stringify(readJson('orgs.json')));
} else if (args[0] === 'import') {
  const orgIdx = args.indexOf('--organizationid');
  const file = args[args.length - 1];
  log('import ' + file + (orgIdx >= 0 ? ' --organizationid ' + args[orgIdx + 1] : ''));
  process.stdout.write('Imported ' + file);
} else if (args[0] === 'lock') {
  log('lock');
} else if (args[0] === '--version') {
  process.stdout.write('2026.11.1');
} else if (args[0] === 'status') {
  process.stdout.write(JSON.stringify({ status: 'unlocked' }));
}
`);
  fs.chmodSync(fake, 0o755);
  return fake;
}

function writeSettings(dir, repoUrl) {
  fs.mkdirSync(dir, { recursive: true });
  const settings = {
    version: 1,
    schedule: { enabled: false, mode: 'cron', cron: '0 3 * * *', intervalMinutes: 1440 },
    // NOTE (v1.0.3, F7): bw.cliPath is no longer a stored setting — the
    // fake bw is pointed at via the BW_CLI_PATH environment variable in
    // runRestore() below, the same way production does it.
    bw: { serverUrl: 'https://127.0.0.1:18080' },
    repo: { url: repoUrl, branch: 'main', folder: 'vault' },
    retention: { mode: 'keep-last-n', keep: 5 },
  };
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify(settings, null, 2));
}

function makeRepo() {
  const work = tmp('work');
  const remote = path.join(tmp('remote'), 'repo.git');
  execFileSync('git', ['init', '--bare', '-b', 'main', remote], { stdio: 'ignore' });
  execFileSync('git', ['clone', '-q', remote, work], { stdio: 'ignore' });
  const payload = JSON.stringify({ encrypted: true, data: 'x'.repeat(128) });
  fs.mkdirSync(path.join(work, 'vault'), { recursive: true });
  fs.writeFileSync(path.join(work, PERSONAL_FILE), payload);
  fs.writeFileSync(path.join(work, ORG_FILE), payload);
  fs.writeFileSync(path.join(work, 'last-run.json'), JSON.stringify({
    files: [
      { file: PERSONAL_FILE, organizationId: null },
      { file: ORG_FILE, organizationId: ORG_SRC_ID },
    ],
    organizations: [{ id: ORG_SRC_ID, name: 'E2E组织', itemCount: 2 }],
  }, null, 2));
  execFileSync('git', ['-C', work, 'add', '-A'], { stdio: 'ignore' });
  execFileSync('git', ['-C', work, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'seed'], { stdio: 'ignore' });
  execFileSync('git', ['-C', work, 'push', '-q', 'origin', 'main'], { stdio: 'ignore' });
  return pathToFileURL(remote).href;
}

function makeState(items, { locked = false } = {}) {
  const state = tmp('state');
  fs.writeFileSync(path.join(state, 'items.json'), JSON.stringify(items));
  fs.writeFileSync(path.join(state, 'orgs.json'), JSON.stringify([{ id: ORG_TGT_ID, name: 'E2E组织' }]));
  fs.writeFileSync(path.join(state, 'calls.log'), '');
  if (locked) fs.writeFileSync(path.join(state, 'locked'), '');
  return state;
}

function runRestore(args, state) {
  return spawnSync(process.execPath, [CLI, 'restore', ...args], {
    cwd: ROOT,
    env: {
      ...process.env,
      BWB_DATA_DIR: dataDir,
      BWB_KEY_DIR: keyDir,
      BWB_LOG_LEVEL: 'error',
      // The fake bw for this test (a shebang script, Linux-only).
      BW_CLI_PATH: currentFake,
      EXPORT_PASSWORD: 'export-password-for-tests-123',
      BWB_IMPORT_HOME: tmp('import-home'),
      BWB_IMPORT_SESSION: 'test-session',
    },
    encoding: 'utf8',
  });
}

function calls(state) {
  return fs.readFileSync(path.join(state, 'calls.log'), 'utf8').split('\n').filter(Boolean);
}

const orgItems = [
  { id: 'o1', name: '组织共享 1', organizationId: ORG_TGT_ID },
  { id: 'o2', name: '组织共享 2', organizationId: ORG_TGT_ID },
];

// One shared repo for the whole file; each test gets its own fake bw (with
// its own state dir baked in) and rewrites settings.json to point at it.
const repoUrl = makeRepo();

// The fake bw of the currently running test (tests in one file run in
// order); runRestore() hands it to the CLI via BW_CLI_PATH.
let currentFake = '';

function setup(items, opts) {
  const state = makeState(items, opts);
  const fake = writeFakeBw(tmp('bin'), state);
  currentFake = fake;
  writeSettings(dataDir, repoUrl);
  return state;
}

test('personal import is not blocked by org items already in the target', { skip: SKIP_WIN }, () => {
  const state = setup(orgItems);
  const res = runRestore(['--file', PERSONAL_FILE, '--import'], state);
  assert.equal(res.status, 0, res.stderr);
  assert.ok(calls(state).some((c) => c.startsWith(`import `) && c.includes('vault-20261127-150000.json')), `no personal import in: ${calls(state).join(' | ')}`);
  assert.doesNotMatch(res.stderr, /已有 .* 条条目/);
});

test('org import is blocked when the target org already has items', { skip: SKIP_WIN }, () => {
  const state = setup(orgItems);
  const res = runRestore(['--file', ORG_FILE, '--import'], state);
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /组织里已有 2 条/);
  assert.ok(!calls(state).some((c) => c.startsWith('import ')), `org import should not have run: ${calls(state).join(' | ')}`);
});

test('a dead import session fails loudly instead of silently importing nothing', { skip: SKIP_WIN }, () => {
  const state = setup([], { locked: true });
  const res = runRestore(['--file', PERSONAL_FILE, '--import'], state);
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /无法读取目标账号的条目列表/);
  assert.ok(!calls(state).some((c) => c.startsWith('import ')), `import should not have run: ${calls(state).join(' | ')}`);
});

test('whole-set restore imports both files and locks exactly once, last', { skip: SKIP_WIN }, () => {
  const state = setup([]);
  const res = runRestore(['--import'], state);
  assert.equal(res.status, 0, res.stderr);
  const log = calls(state);
  const imports = log.filter((c) => c.startsWith('import '));
  assert.equal(imports.length, 2, `expected 2 imports: ${log.join(' | ')}`);
  assert.ok(imports.some((c) => c.includes('vault-20261127-150000.json')), 'personal import missing');
  assert.ok(imports.some((c) => c.includes('vault-org-E2E组织-20261127-150000.json')), 'org import missing');
  assert.ok(imports.some((c) => c.includes(`--organizationid ${ORG_TGT_ID}`)), 'org import must carry the target org id');
  const locks = log.map((c, i) => (c === 'lock' ? i : -1)).filter((i) => i >= 0);
  assert.equal(locks.length, 1, `expected exactly one lock: ${log.join(' | ')}`);
  assert.ok(locks[0] > Math.max(...imports.map((c) => log.indexOf(c))), 'lock must come after both imports');
});
