# bitwarden-github-backup

<a href="README_EN.md" style="color:#0969da">🇬🇧 English</a> · 中文

> 定时把 Bitwarden / Vaultwarden 密码库导出来、加密，推送到你自己的私人 GitHub 仓库，作为异地备份。

[![license](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![docker](https://img.shields.io/badge/docker-compose-2496ED?logo=docker&logoColor=white)](docker-compose.yml)

这是**第二备份**：防的是「主备份和服务器同时丢」。它不替代你现有的备份，而是把一份加密的导出放到离你服务器很远的地方。

---

## 它做什么

一次备份长这样：

1. 用官方 `bw` CLI 连上密码库，API Key 登录、主密码解锁、同步；
2. 在**内存里**导出一份明文，算一个指纹，跟上次成功备份比；
3. 有变化才 `bw export --format encrypted_json` 加密导出，没有变化就只更新一个很小的 `last-run.json`；
4. 把文件放进本地仓库副本，`git commit`、`git push` 到你的私人仓库；
5. 按保留策略删掉旧版本；
6. 发通知（触发条件四选一），ping 一下心跳地址；
7. 失败时文件留在本地，下一次运行继续补推，不会丢。

## 功能

| | 说明 |
|---|---|
| 定时备份 | Web 后台填 Cron 或固定间隔 |
| 避开时段 | 可配置本地时间段（可跨午夜）内不启动备份，自动顺延 |
| 官方导出 | `bw export --format encrypted_json`，导出的文件可以导入任意 Bitwarden / Vaultwarden 账号 |
| 有变化才推 | 明文指纹比对，明文不落盘，算完即弃 |
| 推送到 GitHub | git 推送，token 只给一个仓库的 Contents 读写 |
| 保留策略 | 全留 / 留最近 N 个 / 日周月分级保留 |
| 二次加密 | 导出时口令加密；服务器上保存的口令本身也加密存储 |
| Web 后台 | 登录（账号固定 admin）、设置页、状态页、运行记录、版本与恢复 |
| 推送通知 | Bark / ntfy / Gotify / Telegram / 通用 Webhook |
| 反向看门狗 | 从 GitHub 反查 `last-run.json`，区分「跑失败了」和「根本没跑」 |
| 失败重试 | 本地保留 + 下次补推，push 自动 rebase 重试 3 次 |
| 恢复 | `node src/cli.js restore --list/--file/--ref/--import`、网页下载、演练脚本 |

## 快速开始

```bash
# 公开仓库地址待发布时填写：把下面换成真实地址再 clone。
# （不要编一个看起来像真的地址——占位符必须一眼能看出是占位符。）
git clone https://github.com/<你的 GitHub 用户名>/bitwarden-github-backup.git
cd bitwarden-github-backup

cp .env.example .env      # 可以全部留空，启动后在网页里填
docker compose up -d
```

打开 <http://127.0.0.1:8080>，第一次启动会让你设置后台密码，然后到「设置」里填：

- **密码库连接**：服务地址、Client ID / Secret、主密码
- **导出与加密**：导出加密口令（**必须和主密码不同**）
- **GitHub 仓库**：`owner/repo` + fine-grained token
- **备份计划**：Cron 或间隔

保存后点「立即备份」跑一次，看到「成功」就说明链路通了。

> GitHub 仓库必须是**私有**的。token 只勾选这个仓库，权限只给 `Contents: Read and write`。

### 不用 Docker

需要 Node.js 20.11+、`git`、`bw`（Bitwarden CLI）：

```bash
npm install -g @bitwarden/cli      # 或从 GitHub Releases 下载
export BWB_DATA_DIR="$PWD/data" BWB_KEY_DIR="$PWD/secrets"
node src/cli.js password --stdin    # 设置后台密码
npm start                           # 打开 http://127.0.0.1:8080
```

脚本方式跑一次备份（可配 cron / systemd timer）：

```bash
./scripts/backup.sh
```

## 配置项

完整清单见 [docs/CONFIGURATION.md](docs/CONFIGURATION.md)。常用的几个：

| 变量 | 说明 |
|---|---|
| `BW_URL_SERVER` | 自建 Vaultwarden 地址，留空走官方云端 |
| `BW_CLIENTID` / `BW_CLIENTSECRET` | API Key，用于 `bw login --apikey` |
| `BW_PASSWORD` | 主密码，自动解锁用 |
| `EXPORT_PASSWORD` | 导出加密口令，**不能等于主密码** |
| `GITHUB_TOKEN` | fine-grained token，仅该仓库 Contents 读写 |
| `GITHUB_REPO` | `owner/repo` 或完整 git 地址 |
| `CRON` | 如 `0 3 * * *`，覆盖后台设置 |
| `BWB_ADMIN_PASSWORD` | 首次启动初始化后台密码（≥10 位） |
| `BWB_MASTER_KEY` / `BWB_MASTER_KEY_FILE` | 用 Docker secrets / systemd LoadCredential 提供主密钥 |

环境变量优先级高于后台保存的值，适合「密码只在编排文件里出现」的部署方式。⚠️ 注意：环境变量传入的凭据不会写进加密存储，能通过 `docker inspect` 看到，启动时也会打一条警告（只列字段名）；只建议首次引导时用，之后改在后台填写。

## 后台

- **概览**：上次备份时间/结果/条目数/文件大小、下次运行、仓库状态、看门狗状态、最近记录
- **设置**：备份计划、密码库连接、导出与加密、GitHub 仓库、通知、看门狗
- **运行记录**：每次运行的逐步耗时与失败阶段
- **版本与恢复**：本地版本列表、结构校验、下载、`restore` 命令、恢复步骤
- **日志**：进程内最近 400 行服务日志（已脱敏），支持关键字筛选/高亮、按级别过滤、自动刷新、一键复制

界面外观（只存在浏览器 `localStorage`，与备份设置无关）：

- **皮肤**：「现代」（默认，青绿色调、磨砂侧栏、吸顶工具栏）与「经典」（v1.0 原版外观）
- **明暗**：浅色 / 深色 / 跟随系统，两套皮肤都支持；侧栏可收起成图标栏
- **快捷键**：`1`–`5` 切换页面、`T` 切换明暗、`[` 收起侧栏、`Ctrl+S` 保存设置、`/` 筛选日志、`?` 打开外观面板
- 设置页有未保存修改时，保存按钮出现提示点，离开页面会先确认

后台默认只监听 `127.0.0.1`。Docker 部署时端口映射也只绑到宿主机回环地址；确实需要远程访问，请在前面加一层带认证的 HTTPS 反向代理。

## 仓库里长什么样

```
your-vault-backup/
├── last-run.json                  # 每次运行都更新：时间、状态、条目数
├── README.md
└── vault/
    ├── vault-20261127-030000.json # 加密导出，导入时用导出密码
    └── attachments/
        └── vault-attachments-20261127-030000.tar.gz.enc
```

加密导出每次的密文都不同（盐是随机的），git 去重帮不上忙，仓库大小完全由保留策略控制。

## 保留策略

| 模式 | 行为 |
|---|---|
| `keep-all` | 全部保留 |
| `keep-last-n` | 每个库（个人库与每个组织库）分别保留最近 N 个（默认 30） |
| `tiered` | 每个库分别执行：最近 7 天全留；8 周内每周留一个；14 个月内每月留一个；更早的删掉 |

删除发生在推送前，会一起提交，GitHub 上的文件也随之消失（git 历史里仍在，需要彻底清理请参考 GitHub 文档）。
护栏：**每个库的最新一份永远不删**，一小时内写入的文件也不删——宁可多留，不会把最后一份备份删没。

## 通知与看门狗

通知渠道各填各的，触发条件统一在「触发条件」里选：成功和失败都发 / 只发失败 / 只发成功 / 不发。

- **正向心跳**：每次跑完 `GET <心跳地址>`，失败时 `GET <地址>/fail`，healthchecks.io、uptime-kuma 都认。
- **反向看门狗**：定时从 GitHub 读 `last-run.json`。时间戳超过阈值 → 「根本没跑」；状态是 failed → 「跑失败了」。带冷却时间，避免刷屏。

两者互补：心跳能立刻告诉你这次失败，反查能发现「进程压根没起来」这种连心跳都发不出去的情况。

## 安全模型

要点（完整分析见 [docs/SECURITY.md](docs/SECURITY.md)）：

- 页面里填的口令用 **AES-256-GCM** 加密后存成 `secrets.enc`；主密钥单独一个文件（`0600`，默认 `/var/key/master.key`，在程序目录之外）。
- 填一次就永久有效，重启、断电后能自己解锁，不需要每次人工输入。
- **防得住**：配置文件、程序目录、`secrets.enc` 被单独拷走。
- **防不住**：整台机器被拿下（拿到 root）、整盘镜像被拷走。任何「无人值守自动备份」都绕不过这一点——定时任务必须在没人操作时能解出密码。
- 导出密码必须与主密码不同，且保存在密码库之外；否则保险库打不开时，备份也一起打不开。
- 密码、token 不写进代码、日志；页面回显一律打码，日志会做脱敏。
- bw CLI 版本要和服务器对得上：新版 CLI 需要 Vaultwarden **1.37.4+**，否则导出会报解锁失败。

## 已知限制

- **备份范围（每次运行都会在概览页、通知和 `last-run.json` 里明说）**：个人库 ✓；账号所属的**组织库**每个单独导一份加密文件（v1.0.2 起，文件名带组织名 + 组织 ID 前 8 位，同名组织也不会互相覆盖，可在设置里关闭）；**附件默认不备份**（开启后单独下载、打包、加密）；导出**不含回收站和密码历史**，这是 `bw CLI` 本身的限制，所有基于官方导出的备份都一样。
- 单文件不能超过 GitHub 的 100 MiB；密码库导出一般几十 KB，不用担心。
- 反向看门狗在进程内运行。进程都没了，反查也跑不了——那种情况请依赖外部 dead-man's switch（如 healthchecks.io）。
- 恢复必须导进**空账号**，往在用的库里导入会产生重复条目；组织库文件要导进目标账号的**同名组织**（没有就先建一个）。

## 目录结构

> 与方案里的建议结构略有出入：Web 后台放在 `src/web/`，这样它能直接复用 `core/` 和 `store/` 的模块，不必拆成两个包；其余（`docker-compose.yml`、`Dockerfile`、`README*.md`、`LICENSE`、`scripts/`、`docs/`）保持一致。

```
.
├── docker-compose.yml
├── Dockerfile
├── src/
│   ├── index.js            # Web 服务入口
│   ├── cli.js              # 命令行（backup / verify / decrypt-attachments…）
│   ├── core/               # 备份引擎：bw、指纹、git、保留、通知、看门狗
│   ├── store/              # 设置、加密凭据、运行记录、状态
│   └── web/                # HTTP 服务与前端页面
├── scripts/                # 不走 Docker 时的脚本
├── docs/                   # 架构、配置、安全、恢复、设计对照、验证证据
├── reviews/                # 内部评审记录（不进 Docker 镜像与发布包）
└── tests/                  # node:test：单元 + 端到端 + Web 安全
```

## 开发

```bash
npm test                                  # 100 项：单元 + 端到端（dry-run）+ Web 安全
BWB_DRY_RUN=1 EXPORT_PASSWORD=dev-pass \
  BWB_DATA_DIR=$PWD/data GITHUB_REPO=owner/repo \
  node src/cli.js backup                 # 用内置假数据跑通全链路
```

`BWB_DRY_RUN=1` 只是本地开发/演示开关，不会连接真实密码库。

## 路线图

- [x] v0.1 导出 + GitHub 推送
- [x] v0.2 Web 后台（登录 / 设置 / 状态）
- [x] v0.3 有变化才推 + 密码加密存储
- [x] v0.4 反向看门狗 + 通知完善
- [x] v1.0 恢复演练、文档补齐
- [x] v1.0.2 组织库备份（逐 org 导出/恢复、覆盖范围明示）
- [ ] v1.1 多账号、Shoutrrr 兼容层

## 贡献

Issue、PR 都欢迎。提交前请至少跑一次完整备份 + 一次恢复演练（`scripts/drill.sh`）。

**不要在代码、测试、文档里放任何真实密码、token、密钥**，只用占位符。

## 许可证

[MIT](LICENSE)

## 参考

- [bw-export（0neTX/Bitwarden_Export）](https://github.com/0neTX/Bitwarden_Export)：功能设计参考，本项目独立重写，未复制其代码（该项目为 GPL-3.0）。
- [Bark（Finb/Bark）](https://github.com/Finb/Bark)：iOS 推送，接口就是一条 HTTP 请求；安卓可用 ntfy / Gotify。
