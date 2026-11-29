'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { config, ensureDirs, banner } = require('./config');
const { secureRemove } = require('./lib/securefs');
const logger = require('./logger');

/**
 * A crash during an attachment run could leave decrypted files behind. They
 * live under staging/attachments-*; remove them on boot, before anything else
 * reads the staging directory.
 */
function cleanStaleTemp() {
  try {
    for (const name of fs.readdirSync(config.stagingDir)) {
      if (name.startsWith('attachments-')) {
        secureRemove(path.join(config.stagingDir, name));
        logger.warn(`清理上次异常退出遗留的明文附件目录 ${name}`);
      }
      if (name.endsWith('.part')) {
        secureRemove(path.join(config.stagingDir, name));
      }
    }
    for (const name of fs.readdirSync(config.restoreDir)) {
      // A .part here is a half-decrypted (plaintext) attachment archive.
      if (name.endsWith('.part')) secureRemove(path.join(config.restoreDir, name));
    }
    // Quarantined exports (staging/rejected) are corrupt by definition and
    // never retried; prune anything older than 30 days so the directory
    // cannot grow without bound.
    const rejectedDir = path.join(config.stagingDir, 'rejected');
    if (fs.existsSync(rejectedDir)) {
      const cutoff = Date.now() - 30 * 24 * 3600 * 1000;
      for (const name of fs.readdirSync(rejectedDir)) {
        const full = path.join(rejectedDir, name);
        try {
          if (fs.statSync(full).mtimeMs < cutoff) secureRemove(full);
        } catch { /* ignore */ }
      }
    }
  } catch (err) {
    logger.warn(`清理临时文件失败: ${err.message}`);
  }
}

async function main() {
  ensureDirs();
  cleanStaleTemp();

  // Load the encrypted credential store first: a wrong master key must fail
  // loudly instead of silently overwriting anything.
  const { store } = require('./store/secrets');
  try {
    store.load();
  } catch (err) {
    logger.error(`无法加载加密凭据：${err.message}`);
    logger.error(`请检查主密钥文件 ${config.keyFile} 是否与数据目录匹配（密钥丢失则密码无法恢复）。`);
    process.exit(1);
  }

  for (const [key, value] of Object.entries(store.raw())) {
    if (value) logger.registerSecret(value);
  }
  store.logEnvWarning();

  const auth = require('./web/auth');
  await auth.seedFromEnv();

  const settingsStore = require('./store/settings');
  const scheduler = require('./scheduler');
  const { createServer } = require('./web/server');

  logger.info(banner());
  logger.info(`数据目录 ${config.dataDir}`);
  logger.info(`主密钥 ${config.keyFile}`);
  if (process.env.TZ) logger.info(`时区 ${process.env.TZ}`);

  const { settings } = settingsStore.resolve();
  if (!settings.repo.url) {
    logger.warn('尚未配置 GitHub 仓库，打开后台完成初始化设置');
  }

  const server = createServer();
  server.listen(config.port, config.host, () => {
    logger.info(`Web 后台监听 http://${config.host}:${config.port}`);
    if (config.host !== '127.0.0.1' && config.host !== '::1') {
      logger.warn('后台正在监听非本机地址，请务必用反向代理 + 访问控制保护它，不要直接暴露到公网');
    }
  });

  scheduler.start();

  const shutdown = (signal) => {
    logger.info(`收到 ${signal}，正在退出`);
    scheduler.stop();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  process.on('unhandledRejection', (reason) => {
    logger.error(`未处理的 Promise 拒绝: ${reason instanceof Error ? reason.message : String(reason)}`);
    // A process that swallowed this is in an unknown state (half-written
    // secrets, a stuck lock, a corrupted run record). Log, then die so the
    // supervisor restarts from a clean state instead of limping on.
    process.exit(1);
  });
  process.on('uncaughtException', (err) => {
    logger.error(`未捕获异常: ${err.message}`);
    process.exit(1);
  });
}

main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error(err);
  process.exit(1);
});
