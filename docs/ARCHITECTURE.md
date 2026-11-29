# 架构说明

## 一句话

一个常驻的轻量 Node 进程：HTTP 后台 + 定时器 + 备份引擎。真正干活时（定时触发或手动点击）才拉起 `bw` 和 `git` 两个子进程，跑完回到 idle。

## 进程与模块

```
src/index.js            Web 服务 + 调度器启动
├── web/server.js       原生 http 服务：页面、REST API、静态资源、/healthz
│   ├── web/auth.js     管理员登录（scrypt 校验 + HMAC 签名 cookie）
│   ├── web/status.js   状态聚合给前端
│   └── web/public/     纯静态前端（无构建步骤、无 CDN）
├── scheduler.js        每 20s tick 一次，Cron / 间隔两种模式，含补跑
└── core/backup.js      一次备份的编排（唯一入口 runBackup）
    ├── bwcli.js        bw CLI 封装（登录、解锁、同步、导出、取附件）
    ├── fingerprint.js  明文指纹
    ├── git.js          仓库初始化、commit、push（含 rebase 重试）
    ├── retention.js    保留策略（纯函数，可单测）
    ├── attachments.js  附件下载 → tar.gz → 加密
    ├── crypto-file.js  附件用的口令加密容器
    ├── notify.js       Bark / ntfy / Gotify / Telegram / Webhook
    ├── restore.js      从仓库取回指定版本 / 导入（CLI restore、drill）
    └── watchdog.js     正向心跳 + 反向反查
```

存储层：

```
store/keyring.js     主密钥加载/生成（0600，程序目录之外）
store/secrets.js     secrets.enc（AES-256-GCM），环境变量覆盖
store/settings.js    settings.json（明文，无敏感信息）
store/runs.js        runs.json（最近 200 条运行记录）
store/state.js       state.json（指纹、下次运行时间、看门狗状态）
```

## 一次备份的数据流

```
                 ┌──────────── 内存，不落盘 ────────────┐
bw unlock ──► bw export --format json ──► fingerprint ──► 比对 state.fingerprint
                 └──────────────────────────────────────┘
                                    │
                    有变化 ──────────┴────────── 无变化
                      │                            │
      bw export --format encrypted_json            │
                      │                            │
              staging/vault-*.json                 │
                      │                            │
        ┌─────────────┴──────────────┐             │
        │  复制到 data/repo/vault/   │◄────────────┘ （仍写 last-run.json）
        └─────────────┬──────────────┘
                      │
        last-run.json + 保留策略清理
                      │
              git add / commit / push ──► GitHub 私人仓库
                      │
        成功：清空 staging、更新指纹、发通知、ping 心跳
        失败：保留 staging、记录失败、发通知、ping /fail
```

### 为什么指纹要用明文

加密导出的盐是随机的，每次密文都不同，直接比密文永远不相等。所以必须在内存里导出一份明文、规范化后算 SHA-256。规范化的三条规则：

1. 递归去掉 `revisionDate`、`deletedDate` 这类服务器每次同步都会改的字段；
2. 附件只保留 `{id, fileName, size}`，丢掉带签名的 `url`（每次同步都变）；
3. 数组按 `id` 排序、对象键排序，避免序列化顺序造成假变化。

明文导出只存在于内存（`bw export --format json --raw`，JSON 从 stdout 解析），函数返回前丢弃引用，不写临时文件、不进日志。

### 失败与重试

- **导出失败**：不进仓库，staging 为空，直接记录失败。
- **推送失败**：文件已复制进本地仓库并 commit，push 重试 3 次（中间 `git pull --rebase`）。仍失败则保留 staging 副本，下一次运行会一起推上去。
- **为什么两处都留**：本地仓库保证 commit 不丢；staging 保证即使有人删了 `data/repo` 也还有一份加密文件。
- 失败时 `last-run.json` 会被改写成 `status: failed`，并**尽力单独提交推送一次**（`publishFailureHeartbeat`）。这样反向看门狗能区分「跑了但失败」和「根本没跑」；如果失败本身就是推送失败，则跳过这次额外的推送。

### 调度

- 每 20 秒 tick 一次，检查 `nextRunAt`。Cron 用自己实现的 5 字段解析（支持 `*/n`、区间、列表、`@daily` 等别名），按进程时区解释。
- 间隔模式从「上次尝试时间」起算，失败也会重新计时，避免失败后疯狂重试。
- 启动时如果发现距上次运行已超过 1.5 个周期，会在 20 秒后补跑一次（容器停机跨过窗口的情况）。
- 同一时刻只允许一个备份：`runBackup` 内部有互斥，手动触发撞上定时任务会返回 `E_BUSY`。
- `avoidStart`–`avoidEnd`（可跨午夜）内不启动定时任务：`computeNext` 把触发点顺延到窗口结束后，tick 时再兜底检查一次。手动触发不受限制。
- 反向看门狗由调度器每小时主动执行一次（`maybeRunWatchdog`），不依赖有人打开后台页面；告警冷却时间仍由 `watchdog.cooldownHours` 控制。

## Web 层

- 原生 `http`，无框架、无构建。前端是三个静态页面 + 两个 CSS + 三个 JS。
- 主题系统：`app.css` 是全部布局 + 「经典」皮肤；`skin-modern.css` 只是叠加在上面的设计令牌与外观覆盖层（默认开启）。`theme.js` 在 `<head>` 同步执行，首帧前把 `data-skin` / `data-theme` / `data-sidebar` 写到 `<html>` 上，并通过 `<link id="skin-modern">` 的 `media` 属性开关现代皮肤，避免闪烁。偏好只存在 `localStorage`（键 `bwb-ui`），多标签页同步。全部是同源静态文件，CSP 无需放宽。
- 日志页读取已有的 `GET /api/logs`（进程内环形缓冲，最多 400 行，经 `logger.redact` 脱敏）。
- 认证：`scrypt(N=2^17,r=8,p=1)` 存哈希；登录成功后发一个 HMAC-SHA256 签名的无状态 token（`HttpOnly; SameSite=Strict`，HTTPS 下自动 `Secure`），默认 12 小时。改密码会轮换 `sessionSecret`，所有旧会话立即失效。
- CSRF：所有写操作除 cookie 外还要求 `X-Requested-With: bwb`。
- 登录失败 5 次锁定 10 分钟（按来源 IP，失败响应有递增延迟）；`/api/setup` 每分钟最多 5 次，避免用 scrypt 打满 CPU。
- CSP 默认 `'self'`，不引任何外部资源，离线可用。
- `/healthz` 不需要认证，给 Docker healthcheck 和 uptime 监控用。

## 资源占用

- 常驻：一个 Node 进程，空载 RSS 约 40–60 MB，CPU 接近 0。
- 备份时：额外拉起 `bw`（Node 写的 CLI，峰值约 100–200 MB）和 `git`，跑完立即退出。
- 备份文件通常几十 KB；超过 95 MiB 会在推送前直接报错，避免撞 GitHub 的 100 MiB 限制。

## 测试

`npm test`（Node 内置 test runner，无第三方依赖）覆盖：

- 单元：AES-GCM 加解密与篡改检测、scrypt 哈希/校验、会话 token 过期与篡改、Cron 解析与 next-run、指纹稳定性（忽略 revisionDate/顺序）与敏感性、保留策略（含安全护栏）、设置校验（避开时段、HTTPS 仓库、密码强度）。
- 集成：`BWB_DRY_RUN=1` + 本地裸仓库跑完整备份链路（推送、无变化只推心跳、变化再推、推送失败保留文件、恢复列出/拉取/导入、主密钥缺失拒绝启动）。
- Web：未登录 401、页面 303 跳登录、错误密码拒绝、CSRF 头强制、cookie `HttpOnly`/`SameSite`、下载白名单（`.git/config`、`..`）、密码修改、已初始化实例不能被 `/api/setup` 接管。
