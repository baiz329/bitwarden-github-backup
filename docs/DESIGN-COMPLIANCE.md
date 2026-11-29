# 设计文档对照表

对照 `bitwarden-offsite-backup设计思路.md` 的每一条要求，给出实现位置与验收证据。图例：✅ 已实现并验证 / ⚠️ 部分实现（已注明） / ❌ 未实现。

## 1. 功能清单

| # | 设计要求 | 状态 | 实现 | 验证 |
|---|---|---|---|---|
| 1 | 定时备份，间隔后台可填，避开已有备份时段 | ✅ | `src/lib/cron.js`、`src/scheduler.js`、`schedule.intervalMinutes`、`schedule.avoidStart/avoidEnd` | `tests/cron.test.js`；避开时段顺延逻辑见 `scheduler.js` |
| 2 | 官方 `bw export --format encrypted_json`，口令保护，可导入任意账号 | ✅ | `src/core/bwcli.js#exportEncrypted` | `tests/integration.test.js`（dry-run 产出 `encrypted:true`） |
| 2b | 组织库：账号所属的每个组织单独导出一份加密文件，恢复时导进目标账号同名组织 | ✅（v1.0.2 补上；v1.0.1 曾遗漏） | `src/core/bwcli.js#listOrganizations` + `exportEncrypted(organizationId)`；`src/core/restore.js#orgForFile` / `resolveTargetOrgId` | `tests/org.test.js`（dry-run 组织端到端：2 个文件、覆盖记录、latestFiles）；OCI2 真实组织演练见 `docs/VERIFICATION.md` |
| 3 | 有变化才推：内存明文指纹，与上次成功指纹比较 | ✅ | `src/core/fingerprint.js`、`state.fingerprint` | `tests/crypto.test.js`（忽略 revisionDate/顺序、内容变化敏感） |
| 4 | 推送到私人 GitHub 仓库，fine-grained token 仅 Contents 读写 | ✅ | `src/core/git.js`、`src/core/github.js` | 集成测试用本地裸仓库验证 push；token 走 `extraheader` |
| 5 | 保留策略：保留原文件 / 最近 N 个 | ✅ 超出要求 | `retention.mode`：`keep-all` / `keep-last-n` / `tiered` | `tests/retention.test.js`（12 项，含 kept 统计） |
| 6 | 二次加密：导出口令 + 服务器上密码加密存储 | ✅ | `bw export --password`；`secrets.enc` AES-256-GCM | `tests/settings.test.js`（磁盘无明文） |
| 7 | Web 后台（登录、设置、状态） | ✅ | `src/web/*`、`src/web/public/*` | `tests/web.test.js` |
| 8 | 推送通知，成功/失败可配置 | ✅ 超出要求 | Bark / ntfy / Gotify / Telegram / Webhook，`notify.events` | 通知失败只记日志，不影响备份结果；正文外发前统一脱敏 |
| 9 | 反向看门狗：心跳 + GitHub 反查，区分「失败」与「没跑」 | ✅ | `src/core/watchdog.js`，调度器每小时自动反查；失败时尽力推送 `status:failed` 的 `last-run.json` | 集成测试断言本地失败记录；自动反查见 `scheduler.maybeRunWatchdog` |
| 10 | 推送失败保留本地文件、下次重试，不能丢 | ✅ | `staging/` + 本地仓库副本双份；`copyStagingToRepo` 校验后补推 | `tests/integration.test.js`（推送失败后文件仍在 staging，下一次成功补推） |
| 11 | 恢复：拉回指定版本、解密、导回；定期演练 | ✅ | `src/core/restore.js`、`cli restore/drill`、`docs/RESTORE.md`、`scripts/drill.sh` | 集成测试：`restore --list` / `--file` / `--import`；文件结构校验 |

## 2. 核心流程

| 步骤 | 状态 | 说明 |
|---|---|---|
| 1. bw 登录、解锁 | ✅ | `ensureLogin`（`bw login --apikey`）+ `unlock --passwordenv`；额外执行 `bw sync` 保证数据最新 |
| 2. 官方加密导出 | ✅ | 不直接读服务器数据库 |
| 3. 明文指纹、不落盘、每次更新 `last-run.json` | ✅ | `exportPlain` 只捕获 stdout；指纹后立即丢弃引用；`last-run.json` 每次提交 |
| 4. 放进本地仓库、commit、push | ✅ | `git add -A` + `pushWithRetry`（rebase 重试 3 次） |
| 5. 成功/失败通知 | ✅ | 通知正文脱敏后外发 |
| 6. 心跳 ping | ✅ | 失败时 ping `/fail` |

## 3. 安全模型

| 要求 | 状态 | 说明 |
|---|---|---|
| 密码加密存服务器，密钥单独文件 0600、放程序目录之外 | ✅ | `secrets.enc`（AES-256-GCM）+ `/var/key/master.key`；支持 `BWB_MASTER_KEY` / Docker secrets |
| 填一次，重启后自动解锁 | ✅ | 密钥文件持久化；密钥丢失时拒绝启动而不是生成新密钥 |
| 说清保护范围（防文件泄露，不防 root/整盘） | ✅ | `docs/SECURITY.md` 威胁模型 |
| 主密码绕不过去 | ✅ | 文档明示 |
| GitHub token 最小权限、定期轮换 | ✅ | 文档 + token 不进 argv/`.git/config` |
| 导出密码必须与主密码不同、存在保险库之外 | ✅ | 保存与运行双重校验 `E_SAME_PASSWORD`；最少 12 位 |
| 密码/token 不进代码、测试、日志；页面打码 | ✅ | 日志统一脱敏；界面只显示 `••••••••` |
| bw CLI 与服务版本对齐 | ⚠️ | 错误映射给出明确提示；无法自动升级服务端 |
| Web 后台只绑本机 / 加访问控制 | ✅ | 默认 `127.0.0.1`；compose 端口映射到宿主机回环；非回环启动告警 |

## 4. 明确记录的限制（设计文档「还要注意的事」）

- 导出不含回收站与密码历史 —— 文档与 UI 都写明。
- 导出的 JSON 不含附件 —— 附件单独下载、打包、加密（可选）。
- 组织库文件恢复时，目标账号必须有同名组织（没有就先建一个），否则导入拒绝并明说原因。
- 加密导出每次密文不同，git 去重无效 —— 用保留策略控制仓库体积。
- 失败必须有记录和通知，不能静默 —— 每次运行写 `runs.json`，失败通知 + `last-run.json`。
- 单文件 100 MiB / 仓库 1 GB —— 导出与附件归档都在推送前检查 95 MiB。

## 5. 仓库结构

```
bitwarden-github-backup/
├── docker-compose.yml
├── Dockerfile
├── README.md / README_EN.md
├── LICENSE
├── src/
│   ├── core/           # 备份、bw、git、指纹、保留、附件、恢复、通知、看门狗
│   ├── web/            # Web 后台（设计文档中的 web/）
│   └── store/          # 凭据、设置、状态、运行记录
├── scripts/            # 备份、恢复、演练、生成密钥
├── docs/               # 架构、配置、安全、恢复、对照表、验证证据
├── reviews/            # 内部评审记录（不进 Docker 镜像与发布包）
```

## 6. 路线图

| 版本 | 内容 | 状态 |
|---|---|---|
| v0.1 | 导出 + GitHub 推送 | ✅ |
| v0.2 | Web 后台 | ✅ |
| v0.3 | 有变化才推 + 密码加密存储 | ✅ |
| v0.4 | 反向看门狗 + 通知完善 | ✅ |
| v1.0 | 恢复演练、文档补齐、正式发布 | ✅ |
| v1.0.2 | 组织库导出/恢复、换行符规范化、审计报告逐项整改、真实环境验证证据 | ✅ |

## 7. 结论

设计文档的 11 项功能、核心流程 6 步、安全模型 9 条全部落地；组织库导出（设计文档第 2 项的隐含要求，v1.0.1 曾遗漏）在 v1.0.2 补上并有端到端验证。未实现项仅为「无法自动对齐服务端版本」这一外部约束，已用明确错误提示和文档覆盖。
