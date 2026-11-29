#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { config, ensureDirs, banner } = require('./config');
const logger = require('./logger');

function usage() {
  const text = `
bitwarden-github-backup v${config.version}

用法: node src/cli.js <命令> [参数]

命令:
  backup                        立即执行一次备份（脚本 / cron 用这个）
  status                        输出当前状态 JSON
  list                          列出本地已下载的备份版本
  verify <文件>                 校验备份文件结构是否完整
  restore --list                列出仓库里的备份文件及其 git 版本
  restore [--file f] [--ref r] [--out dir] [--import]
                                拉取指定版本到本地（--import 导入独立的目标空账号）
  drill [--import]              恢复演练：拉取最新版本、校验结构，可选导入空账号
  decrypt-attachments <in> <out> 解密附件归档（口令取 EXPORT_PASSWORD 环境变量或 --stdin）
  password --stdin              从标准输入设置后台管理员密码
  serve                         启动 Web 后台（等同 npm start）

环境变量:
  BWB_DATA_DIR   数据目录（默认 /var/data，Windows 下 ./data）
  BWB_KEY_DIR    主密钥目录（默认 /var/key）
  BWB_DRY_RUN=1  演示模式，用内置假数据跑通链路
  BWB_ADMIN_PASSWORD 首次启动时初始化后台密码
`;
  process.stdout.write(`${text.trim()}\n`);
}

function parseArgs(argv) {
  const args = { _: [], flags: {} };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token.startsWith('--')) {
      const [key, inline] = token.slice(2).split('=');
      if (inline !== undefined) args.flags[key] = inline;
      else if (argv[i + 1] && !argv[i + 1].startsWith('--')) { args.flags[key] = argv[i + 1]; i += 1; }
      else args.flags[key] = true;
    } else {
      args._.push(token);
    }
  }
  return args;
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8').trim();
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const command = args._[0] || 'help';
  ensureDirs();

  if (command === 'help' || args.flags.help) {
    usage();
    return 0;
  }

  if (command === 'restore' || command === 'drill') {
    const restore = require('./core/restore');
    // Load the credential store before reading any secret from it.
    require('./store/secrets').store.load();
    const { settings, secrets } = restore.resolveContext();
    // Awaited: without this the ls-tree / pull below race the clone's
    // `git init` and fail with "not a git repository" or "invalid object
    // name origin/main" (found 2026-11-27: the call used to be fire-and-
    // forget, so restore --list/--import/drill failed nondeterministically
    // on a fresh data dir while backup -- which awaits -- always worked).
    await restore.ensureClone(settings, secrets);

    if (command === 'restore' && args.flags.list) {
      const versions = restore.listAtRef(settings).filter((v) => v.type === 'vault');
      if (!versions.length) {
        process.stdout.write('仓库里还没有备份文件\n');
        return 0;
      }
      const { parseTimestamp } = require('./core/retention');
      for (const v of versions) {
        const when = parseTimestamp(v.path);
        process.stdout.write(`${v.path}\t${v.bytes} bytes\t${when ? when.toISOString() : ''}\n`);
        for (const rev of restore.history(settings, v.path).slice(0, 5)) {
          process.stdout.write(`    ${String(rev.ref).slice(0, 12)}  ${rev.date}  ${rev.message}\n`);
        }
      }
      return 0;
    }

    const file = args.flags.file;
    const wantImport = Boolean(args.flags.import);
    // --import without --file means the whole newest backup set: the personal
    // vault plus the newest file of every org. A single --file imports just
    // that vault.
    const targets = wantImport && !file
      ? restore.latestFiles(settings, args.flags.ref || `origin/${settings.repo.branch}`)
      : null;
    // Pulls run sequentially: each one refreshes the same local clone, and
    // two concurrent `git fetch` runs on it can fight over the lock.
    const pulledList = [];
    if (targets) {
      for (const f of targets) {
        pulledList.push(await restore.pull({
          settings, secrets, file: f, ref: args.flags.ref, outDir: args.flags.out,
        }));
      }
    } else {
      pulledList.push(await restore.pull({
        settings,
        secrets,
        file,
        ref: args.flags.ref,
        outDir: args.flags.out,
      }));
    }
    for (const pulled of pulledList) {
      process.stdout.write(`已拉取 ${pulled.source} @ ${pulled.ref}\n→ ${pulled.file}（${pulled.bytes} 字节）\n`);
    }
    process.stdout.write('这是加密导出，只有导出密码能解开；导出口令不在仓库里。\n');

    if (wantImport) {
      if (!secrets.exportPassword) {
        process.stderr.write('未配置导出密码，无法自动导入\n');
        return 2;
      }
      process.stdout.write('正在导入独立的目标账号（BWB_IMPORT_HOME / BWB_IMPORT_SESSION）…\n');
      try {
        for (const pulled of pulledList) {
          const out = await restore.importVault({ settings, secrets, file: pulled.file });
          if (out) process.stdout.write(`${out}\n`);
        }
      } finally {
        // Lock once, after all files: locking per file invalidates the
        // session key, which silently broke every later file of a whole-set
        // restore (bw prompts for the master password, then exits 0 on EOF
        // having imported nothing). See restore.lockImportSession.
        await restore.lockImportSession({
          settings,
          home: process.env.BWB_IMPORT_HOME,
          session: process.env.BWB_IMPORT_SESSION,
        });
      }
      process.stdout.write('导入完成，请到密码库核对条目数量。\n');
    } else if (command === 'drill') {
      process.stdout.write([
        '演练清单：',
        '  [ ] 文件是最近一次备份吗？（对比 last-run.json）',
        '  [ ] 在空的测试账号里 bw import 后，条目数量和分类是否正确？',
        '  [ ] 组织库文件是否也拉取并导入到目标账号的同名组织？',
        '  [ ] 附件归档能否解密、解压、打开？',
        '  [ ] 导出密码保存在密码库之外，且与主密码不同？',
        '',
        '自动导入：加 --import，并先用独立 bw 配置登录一个空账号（见 docs/RESTORE.md）',
      ].join('\n'));
      process.stdout.write('\n');
    }
    return 0;
  }

  if (command === 'serve') {
    require('./index');
    return -1; // keep the process alive
  }

  const { store } = require('./store/secrets');
  // Only these commands need the encrypted credential store. verify/decrypt
  // must keep working on a machine that has no master key at all.
  if (command === 'backup' || command === 'password') store.load();

  if (command === 'backup') {
    store.logEnvWarning();
    const { runBackup } = require('./core/backup');
    logger.info(banner());
    const run = await runBackup({ trigger: 'cli' });
    const summary = {
      status: run.status,
      changed: run.changed,
      itemCount: run.itemCount,
      file: run.file,
      fileSize: run.fileSize,
      files: run.files,
      organizations: run.organizations,
      commit: run.commit,
      durationMs: run.durationMs,
      error: run.error,
    };
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    return run.status === 'success' ? 0 : 1;
  }

  if (command === 'status') {
    const settingsStore = require('./store/settings');
    const state = require('./store/state');
    const runs = require('./store/runs');
    const { listVersions } = require('./core/backup');
    const { settings } = settingsStore.resolve();
    const versions = listVersions(settings);
    process.stdout.write(`${JSON.stringify({
      version: config.version,
      dryRun: config.dryRun,
      dataDir: config.dataDir,
      settings,
      state: state.get(),
      lastRun: runs.latest(),
      versions: versions.slice(0, 10),
    }, null, 2)}\n`);
    return 0;
  }

  if (command === 'list') {
    const settingsStore = require('./store/settings');
    const { listVersions } = require('./core/backup');
    const { settings } = settingsStore.resolve();
    const versions = listVersions(settings);
    if (!versions.length) {
      process.stdout.write('还没有备份文件\n');
      return 0;
    }
    for (const v of versions) {
      process.stdout.write(`${v.path}\t${v.bytes} bytes\t${v.date || v.mtime}\n`);
    }
    return 0;
  }

  if (command === 'verify') {
    const file = args._[1];
    if (!file) {
      process.stderr.write('用法: verify <文件>\n');
      return 2;
    }
    const { verifyBackupFile } = require('./core/backup');
    const result = verifyBackupFile(path.resolve(file));
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return result.ok ? 0 : 1;
  }

  if (command === 'decrypt-attachments') {
    const [input, output] = [args._[1], args._[2]];
    if (!input || !output) {
      process.stderr.write('用法: decrypt-attachments <加密文件> <输出 tar.gz> [--stdin]\n');
      return 2;
    }
    // Deliberately no --password flag: a password on the command line shows
    // up in the process list. Use the environment or stdin instead.
    if (args.flags.password !== undefined) {
      process.stderr.write('已拒绝 --password：口令会进进程列表。请改用 EXPORT_PASSWORD 环境变量或 --stdin。\n');
      return 2;
    }
    const password = args.flags.stdin ? await readStdin() : (process.env.EXPORT_PASSWORD || '');
    if (!password) {
      process.stderr.write('缺少口令：请设置 EXPORT_PASSWORD，或用 --stdin 从标准输入读取\n');
      return 2;
    }
    const { decryptFile } = require('./core/crypto-file');
    const outPath = path.resolve(output);
    fs.mkdirSync(path.dirname(outPath), { recursive: true, mode: 0o700 });
    const result = await decryptFile(path.resolve(input), outPath, password);
    process.stdout.write(`已解密到 ${output}（${result.bytes} 字节），用 tar -xzf 解开即可\n`);
    return 0;
  }

  if (command === 'password') {
    if (!args.flags.stdin) {
      process.stderr.write('为避免密码进入 shell 历史，请使用: node src/cli.js password --stdin\n');
      return 2;
    }
    const password = await readStdin();
    const { hashPassword } = require('./lib/crypto');
    const { config } = require('./config');
    if (password.length < config.minAdminPasswordLength) {
      process.stderr.write(`密码至少 ${config.minAdminPasswordLength} 个字符\n`);
      return 2;
    }
    store.load();
    store.setAdminPassword(await hashPassword(password));
    process.stdout.write('管理员密码已更新（如果 Web 服务正在运行，请重启它以加载新密码）\n');
    return 0;
  }

  if (command === 'key') {
    const { loadMasterKey, keyFingerprint } = require('./store/keyring');
    loadMasterKey();
    process.stdout.write(`主密钥文件: ${config.keyFile}\n指纹: ${keyFingerprint()}\n`);
    return 0;
  }

  if (command === 'export-report') {
    const { listVersions } = require('./core/backup');
    const settingsStore = require('./store/settings');
    const { settings } = settingsStore.resolve();
    const out = args._[1] || path.join(config.dataDir, 'backup-report.json');
    fs.writeFileSync(out, JSON.stringify({ generatedAt: new Date().toISOString(), versions: listVersions(settings) }, null, 2));
    process.stdout.write(`已写入 ${out}\n`);
    return 0;
  }

  process.stderr.write(`未知命令: ${command}\n\n`);
  usage();
  return 2;
}

main()
  .then((code) => {
    if (code >= 0) process.exit(code);
  })
  .catch((err) => {
    process.stderr.write(`错误: ${err.message}\n`);
    if (process.env.BWB_DEBUG === '1' && err.stack) process.stderr.write(`${err.stack}\n`);
    process.exit(1);
  });
