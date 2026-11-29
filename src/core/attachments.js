'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { run } = require('../lib/exec');
const { AppError } = require('../lib/errors');
const { encryptFile } = require('./crypto-file');
const { secureRemove } = require('../lib/securefs');
const logger = require('../logger');

function safeName(name, fallback = 'attachment.bin') {
  const cleaned = String(name || '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
    .replace(/^\.+/, '')
    .trim();
  const base = cleaned || fallback;
  return base.length > 80 ? `${base.slice(0, 60)}…${base.slice(-16)}` : base;
}

async function ensureTar() {
  const res = await run('tar', ['--version'], { allowFailure: true, timeout: 15000 });
  if (res.code !== 0) {
    throw new AppError('E_TAR', '系统缺少 tar，无法打包附件（可关闭附件备份）');
  }
}

/**
 * Bitwarden exports never contain attachments, so they are downloaded with the
 * CLI, packed into one tar.gz and encrypted with the export password.
 *
 * A partial archive is worse than no archive: it silently omits data and looks
 * like a complete backup. Any download failure therefore fails the whole run.
 */
async function backupAttachments({ bw, vault, workDir, prefix, ts, exportPassword, maxBytes }) {
  const items = (Array.isArray(vault?.items) ? vault.items : [])
    .filter((item) => Array.isArray(item.attachments) && item.attachments.length > 0);
  if (!items.length) return null;

  await ensureTar();
  const tmpName = `attachments-${ts}`;
  const tmpDir = path.join(workDir, tmpName);
  secureRemove(tmpDir); // a crashed earlier run may have left plaintext here
  fs.mkdirSync(tmpDir, { recursive: true, mode: 0o700 });

  const archiveName = `${tmpName}.tar.gz`;
  const archive = path.join(workDir, archiveName);
  const failures = [];
  let count = 0;
  let seq = 0;

  try {
    for (const item of items) {
      for (const att of item.attachments) {
        seq += 1;
        const target = path.join(tmpDir, `${String(seq).padStart(3, '0')}-${safeName(att.fileName)}`);
        try {
          await bw.getAttachment(item.id, att.id, target);
          count += 1;
        } catch (err) {
          failures.push(`${att.fileName || att.id}: ${err.message}`);
          logger.warn(`附件下载失败 ${att.fileName || att.id}: ${err.message}`);
        }
      }
    }

    if (failures.length) {
      throw new AppError(
        'E_ATTACHMENTS',
        `${failures.length} 个附件下载失败，已放弃本次附件归档（不生成残缺备份）：${failures.slice(0, 3).join('; ')}`,
      );
    }
    if (count === 0) {
      throw new AppError('E_ATTACHMENTS', '密码库里有附件记录，但一个附件都没有下载成功');
    }

    // Relative paths + cwd keep Windows drive letters out of the tar args
    // (GNU tar would read "D://..." as a remote host).
    await run('tar', ['-czf', archiveName, '-C', tmpName, '.'], {
      cwd: workDir,
      timeout: 300000,
    });

    const outFile = path.join(workDir, `${prefix}-attachments-${ts}.tar.gz.enc`);
    const { bytes } = await encryptFile(archive, outFile, exportPassword);
    if (maxBytes && bytes > maxBytes) {
      fs.rmSync(outFile, { force: true });
      throw new AppError('E_TOO_LARGE', `附件归档 ${bytes} 字节超过 GitHub 单文件限制`);
    }
    logger.info(`附件已打包加密：${path.basename(outFile)}（${count} 个，${bytes} 字节）`);
    return { file: outFile, count, bytes };
  } finally {
    // Plaintext attachments and the plaintext tar must be securely erased
    // (overwritten, then deleted), not just unlinked.
    secureRemove(tmpDir);
    secureRemove(archive);
  }
}

module.exports = { backupAttachments, safeName };
