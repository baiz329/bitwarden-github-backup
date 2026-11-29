# 配置参考

配置有两层：**环境变量**（部署时给，优先级最高）和**后台设置**（存 `settings.json` + `secrets.enc`）。同一个字段两边都有时，环境变量生效，后台对应输入框会变成只读。

## 环境变量

### 路径与运行

| 变量 | 默认 | 说明 |
|---|---|---|
| `BWB_DATA_DIR` | `/var/data`（Windows 下 `./data`） | 数据目录：设置、凭据、仓库副本、日志 |
| `BWB_KEY_DIR` | `/var/key`（Windows 下 `./secrets`） | 主密钥目录，应放在程序目录之外 |
| `BWB_KEY_FILE` | `$BWB_KEY_DIR/master.key` | 直接指定密钥文件 |
| `BWB_MASTER_KEY` | 空 | 直接以 base64/hex 提供 32 字节密钥（Docker secrets、systemd LoadCredential） |
| `BWB_HOST` | `127.0.0.1` | 监听地址。容器内需 `0.0.0.0`，由端口映射限制到宿主机回环 |
| `BWB_PORT` | `8080` | 监听端口 |
| `BWB_SESSION_HOURS` | `12` | 登录有效期 |
| `BWB_LOG_LEVEL` | `info` | `debug` / `info` / `warn` / `error` |
| `BWB_TRUST_PROXY` | 空 | `1` 时从 `X-Forwarded-For` 取客户端 IP，并按 `X-Forwarded-Proto` 决定 cookie 是否带 `Secure`（反向代理场景） |
| `BWB_TRUST_PROXY_HOPS` | `1` | 可信代理层数。客户端 IP 取 `X-Forwarded-For` 从右数第 N 个（N=1 即最近的可信代理看到的地址）；CDN + Caddy 两层时设 `2` |
| `BWB_COOKIE_SECURE` | `auto` | `1` 强制会话 cookie 带 `Secure`，`0` 强制关闭；`auto` 按请求协议判断 |
| `BWB_TICK_MS` | `20000` | 调度器检查间隔 |
| `BWB_SCHEDULE_ENABLED` | 空 | `0` 强制关闭定时，只允许手动触发 |
| `BWB_DRY_RUN` | 空 | `1` 启用演示模式（内置假数据，不连真实密码库），仅供开发 |
| `TZ` | 容器默认 | 例 `Asia/Shanghai`，影响 Cron 的「几点」和备份文件命名 |
| `BWB_DEBUG` | 空 | CLI 出错时打印堆栈 |

### 密码库

| 变量 | 说明 |
|---|---|
| `BW_URL_SERVER` | 自建地址，如 `https://vault.example.com`；留空用官方云端 |
| `BW_CLIENTID` | API Key 的 client_id（`user.xxxxxxxx-…`） |
| `BW_CLIENTSECRET` | API Key 的 client_secret |
| `BW_PASSWORD` | 主密码，解锁用 |
| `BW_CLI_PATH` | `bw` 可执行文件路径，默认走 PATH |

API Key 获取：Web 保险库 → 账户设置 → 安全 → 密钥 → 查看 API Key。

### 导出与推送

| 变量 | 说明 |
|---|---|
| `EXPORT_PASSWORD` | 导出加密口令。**必须与主密码不同**，且保存在保险库之外 |
| `GITHUB_TOKEN` | fine-grained token，仅目标仓库 `Contents: Read and write` |
| `GITHUB_REPO` | `owner/repo`、`https://github.com/owner/repo.git`（本地 `file://` 仅测试用；HTTP 明文会被拒绝） |
| `CRON` | 5 字段 Cron，覆盖后台的调度设置 |

### 后台

| 变量 | 说明 |
|---|---|
| `BWB_ADMIN_PASSWORD` | **推荐**：仅首次启动时用于初始化管理员密码（≥10 位），之后以哈希形式存 `secrets.enc`；未设置时走网页 setup 页。更稳妥的替代是 `BWB_ADMIN_PASSWORD_FILE`（从文件读，Docker secrets 风格，见 `.env.example`） |

## 后台设置项

`settings.json` 是明文 JSON，**不含任何密码**。字段与页面一一对应：

```jsonc
{
  "schedule": {
    "enabled": true,
    "mode": "cron",              // "cron" | "interval"
    "cron": "0 3 * * *",
    "intervalMinutes": 1440,
    "avoidStart": "23:30",       // 避开时段开始，空 = 不启用
    "avoidEnd": "04:00"          // 可跨午夜；必须与 avoidStart 同时填
  },
  "bw": { "serverUrl": "https://vault.example.com" },   // bw 二进制路径只认环境变量 BW_CLI_PATH（默认 bw），不在设置文件里存，网页后台也改不了——见 docs/SECURITY.md
  "export": { "filePrefix": "vault", "attachments": false, "organizations": true },
  "repo": {
    "url": "https://github.com/you/vault-backup.git",
    "owner": "you", "name": "vault-backup",
    "branch": "main", "folder": "vault"
  },
  "retention": { "mode": "keep-last-n", "keep": 30 },
  "notify": {
    "events": "always",          // always | failure | success | never
    "bark":     { "enabled": true, "server": "https://api.day.app" },
    "ntfy":     { "enabled": false, "server": "https://ntfy.sh" },
    "gotify":   { "enabled": false, "server": "" },
    "telegram": { "enabled": false, "chatId": "" },
    "webhook":  { "enabled": false }
  },
  "watchdog": {
    "heartbeatEnabled": true,
    "reverseEnabled": true,
    "staleHours": 48,
    "cooldownHours": 12
  }
}
```

密钥类字段存在 `secrets.enc`，页面回显只给 `••••••••`（不露长度、不露头尾）。表单留空表示「保持不变」，不会把打码值写回去；填 `__CLEAR__` 表示清除（API 用法）。

## Cron 写法

5 个字段：`分 时 日 月 周`，按 `TZ` 解释。

| 表达式 | 含义 |
|---|---|
| `0 3 * * *` | 每天 03:00 |
| `30 2 * * 1` | 每周一 02:30 |
| `0 */6 * * *` | 每 6 小时整点 |
| `0 4 1 * *` | 每月 1 日 04:00 |
| `0 3 * * 0,6` | 周六、周日 03:00 |
| `@daily` | 等同于 `0 0 * * *` |

支持的语法：`*`、`a`、`a-b`、`a-b/n`、`*/n`、逗号列表。日和周同时限定时按 cron 惯例取「或」。

**避开时段**：`avoidStart`–`avoidEnd`（本地时间，可跨午夜）内不启动定时备份，自动顺延到结束后；手动「立即备份」不受限制。用来避开其它备份会短暂停止密码库服务的窗口。

## 保留策略

| 模式 | 参数 | 行为 |
|---|---|---|
| `keep-all` | — | 一个不删 |
| `keep-last-n` | `keep`（1–3650） | 只留最近 N 个 |
| `tiered` | — | 7 天内全留；8 周内每周一个；14 个月内每月一个 |

策略同时作用于密码库导出和附件归档，按文件名里的时间戳排序（不是 git 提交时间）。

安全护栏：**永不删除最新的一份**；一小时内写入的文件也不会被删（防止时钟偏差或刚生成就删）。

## 通知字段

| 渠道 | 需要的字段 |
|---|---|
| Bark | `server`（默认 `https://api.day.app`）+ Device Key |
| ntfy | `server` + Topic；自建带鉴权时再填 Token |
| Gotify | `server` + App Token |
| Telegram | Bot Token + Chat ID |
| Webhook | URL，POST JSON：`{ event, title, message, timestamp, meta }` |

`event` 取值：`success` / `failure` / `alert`（看门狗告警）/ `test`。

## 看门狗

- **心跳地址**：healthchecks.io 的 `https://hc-ping.com/<uuid>`，或 uptime-kuma 的 push URL。失败时请求 `<url>/fail`。
- **反查阈值**：`staleHours` 与「2 倍调度周期 + 2 小时」取较大值，避免误报。
- **告警冷却**：同一问题在 `cooldownHours` 内只通知一次。

## 文件位置

| 路径 | 内容 |
|---|---|
| `$BWB_DATA_DIR/settings.json` | 明文设置（0600） |
| `$BWB_DATA_DIR/secrets.enc` | 加密凭据（0600） |
| `$BWB_DATA_DIR/runs.json` | 运行记录，最近 200 条 |
| `$BWB_DATA_DIR/state/state.json` | 指纹、下次运行、看门狗状态 |
| `$BWB_DATA_DIR/repo/` | 本地 git 副本（含历史） |
| `$BWB_DATA_DIR/staging/` | 待推送的加密文件（正常情况为空） |
| `$BWB_DATA_DIR/logs/app.log` | 日志，2 MB 轮转，已脱敏 |
| `$BWB_KEY_DIR/master.key` | 主密钥（0600），**丢了凭据就解不开** |

## 命令行

```bash
node src/cli.js backup                  # 跑一次，输出 JSON 摘要，退出码 0/1
node src/cli.js status                  # 打印状态 JSON
node src/cli.js list                    # 列出本地版本
node src/cli.js verify <文件>            # 校验加密导出的结构
node src/cli.js restore --list           # 列出仓库版本及 git 历史
node src/cli.js restore --file <f> [--ref <commit>] [--out <dir>] [--import]
node src/cli.js drill [--import]         # 恢复演练
node src/cli.js decrypt-attachments <in> <out>   # 口令取 EXPORT_PASSWORD 环境变量或 --stdin
node src/cli.js password --stdin         # 重设后台密码
node src/cli.js serve                   # 启动 Web 后台
```
