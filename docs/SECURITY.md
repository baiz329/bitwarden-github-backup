# 安全模型

这份文档说明「防什么、不防什么」，以及每一条防线具体怎么实现。**没有任何自动备份方案能防住拿到 root 的人**——定时任务必须在无人值守时把密码解出来，这是所有方案的共同前提。

## 威胁模型（STRIDE 视角）

| 威胁 | 场景 | 现有控制 |
|---|---|---|
| **S**poofing | 冒充管理员登录后台 | admin 单账号 + scrypt 哈希 + 失败 5 次锁 10 分钟 + 会话 HMAC 签名 |
| **T**ampering | 改 `secrets.enc` / 备份文件 | AES-256-GCM 认证加密（tag 校验）；AAD 绑定用途；暂存文件结构校验；保留策略保护最新/一小时内文件 |
| **R**epudiation | 出事无法追溯 | 每次运行落 `runs.json` + `last-run.json` + 追加式日志（均脱敏） |
| **I**nformation disclosure | 配置/日志/仓库/进程参数泄漏 | 凭据加密存储、界面全打码、日志统一脱敏、token 走 `http.extraheader` 而非 URL/argv |
| **D**enial of service | 反复登录、反复 setup 触发 scrypt | 登录锁定 + setup 每分钟 5 次限流 + 请求体大小上限 |
| **E**levation of privilege | 通过备份文件/路径穿越读取任意文件 | 下载接口目录白名单 + `realpath` 校验（阻断仓库内 symlink）+ 备份文件只写不执行；恢复只写加密文件 |

| 攻击者拿到的东西 | 会怎样 | 说明 |
|---|---|---|
| `settings.json`、日志 | 只看到打码后的值、仓库地址、调度时间 | 日志写入前统一脱敏 |
| `secrets.enc` | 拿不到明文密码 | AES-256-GCM，需要主密钥 |
| `secrets.enc` + `master.key` | 拿到主密码、导出密码、GitHub token | 两个文件都在同一台机器上，这就是「机器被拿下」 |
| 程序目录 / 容器镜像 | 拿不到任何密码 | 密钥默认不在程序目录内，镜像里没有任何凭据 |
| 整个磁盘镜像 / 宿主机 root | 全部失守 | 包括内存里的明文、`bw` 解锁后的 session |
| 只有 GitHub 仓库访问权 | 拿到的是加密导出，没有导出密码打不开 | 导出密码不在仓库里 |
| GitHub token 泄漏 | 只能动这一个仓库的 Contents | token 权限最小化，定期轮换 |
| 备份仓库被篡改 | 可能拿到伪造的「备份」 | 导入前 `restore` 会校验结构；GCM 保护的附件会校验 tag；但 Bitwarden 加密 JSON 的完整性由 `bw` 校验 |

## 密钥层次

```
master.key (32 字节随机, 0600)
   └─ AES-256-GCM ──► secrets.enc
                         ├─ BW_CLIENTID / BW_CLIENTSECRET
                         ├─ BW_PASSWORD（主密码）
                         ├─ EXPORT_PASSWORD（导出密码）
                         ├─ GITHUB_TOKEN
                         ├─ 通知渠道的 key / token
                         ├─ adminPasswordHash（scrypt，不可逆）
                         └─ sessionSecret（登录 cookie 签名）

EXPORT_PASSWORD ── scrypt(2^17,8,1) ──► AES-256-GCM ──► 附件归档
bw CLI 自身 ── EXPORT_PASSWORD ──► 加密 JSON 导出
```

要点：

- **导出密码不能等于主密码**。程序在保存设置时和每次运行前都会拒绝（`E_SAME_PASSWORD`）。否则保险库打不开时，备份也一起打不开。
- 导出密码至少 12 位（`E_WEAK_EXPORT_PASSWORD`）。它是 GitHub 上密文的最后一道防线。
- 导出密码与主密码都要在**保险库之外**另存一份（比如纸质记录、另一台设备的密码管理器）。这是整个方案唯一的「人肉单点」。
- `master.key` 必须单独备份。它丢了，`secrets.enc` 里的所有密码都解不开。**程序不会在密钥丢失时静默生成新密钥**：只要 `secrets.enc` 存在，就会拒绝启动并提示恢复原密钥（`E_KEY_MISSING`），避免把仅有的恢复机会覆盖掉。
- 后台密码只存哈希，无法找回；忘记时可用 `node src/cli.js password --stdin` 重置（需要本机访问权限）。

## 实现细节

| 项 | 做法 |
|---|---|
| 对称加密 | AES-256-GCM，12 字节随机 IV，16 字节 tag；`secrets.enc` 使用固定 AAD `bwb-secrets-v1`，防止密文被跨用途替换 |
| 主密钥 | 32 字节 CSPRNG；文件 0600、目录 0700；权限过宽时启动日志告警；支持 `BWB_MASTER_KEY` / `BWB_MASTER_KEY_FILE`（Docker secrets / systemd LoadCredential） |
| 口令派生 | scrypt `N=2^17, r=8, p=1`，16 字节随机盐（管理员密码与附件口令均如此） |
| 管理员密码 | 只存 scrypt 哈希，不可逆；登录失败 5 次锁 10 分钟；改密码时同时轮换会话密钥，旧会话立即失效 |
| 会话 | HMAC-SHA256 签名的无状态 token，`HttpOnly; SameSite=Strict`；HTTPS（或受信代理 + `X-Forwarded-Proto`）下自动加 `Secure`；默认 12 小时过期。**退出登录只清除 cookie**，token 在剩余有效期内仍可用——真要立刻吊销只能改管理员密码（会轮换会话密钥，全部会话立即失效），见「已知的暴露面」第 11 条 |
| CSRF | 所有写操作要求自定义请求头 `X-Requested-With: bwb`（跨站表单无法设置），配合 `SameSite=Strict` |
| 传输 | 后台默认只监听回环地址；对外请用 HTTPS 反向代理；仓库地址强制 `https://`（本地 `file://` 仅用于测试） |
| 明文导出 | 只在内存中（`bw export --format json --raw`，JSON 走 stdout 解析），算完指纹立即丢弃，不写临时文件 |
| 日志脱敏 | `ghp_*`、`github_pat_*`、`Bearer *`、URL 里的 `token=`/`key=`、`https://user:pass@`、`x-access-token:*`、`--password *` 全部替换；已加载的密钥值做全文替换；写盘模式 0600，2 MiB 轮转 |
| 界面回显 | 机密字段只显示 `••••••••`，不露长度、不露头尾；表单留空表示不修改，`__CLEAR__` 表示清除 |
| Git 推送 | token 通过 `GIT_CONFIG_COUNT` 注入单次进程的 `http.extraheader`，不写 `.git/config`、不进 argv；仓库 URL 中若内嵌凭据会被剥离 |
| bw 会话 | 通过 `BW_SESSION` 环境变量传递，**不再**放在 `--session` 参数里；运行结束 `bw lock` |
| 附件 | 下载后立即 `chmod 0600`；打包加密后安全擦除临时目录和明文 tar（随机覆写后删除）；任一附件失败则整次备份失败（不生成残缺归档）；启动时清理异常退出遗留的明文目录 |
| 数据完整性 | 暂存文件入仓前校验 `encrypted:true` + `ct` 或 `data`（真实密码保护导出的密文在 `ct` 字段）；损坏文件隔离到 `staging/rejected/`；保留策略永不删除最新文件和一小时内写入的文件 |
| 依赖面 | Node 运行时零第三方依赖（仅标准库），外部只依赖官方 `bw` CLI 与 `git`；没有 npm 供应链 |
| 子进程环境 | `bw` / `git` 只继承白名单环境变量（PATH/HOME/TZ/代理等），**不会**继承 `BWB_MASTER_KEY`、`BW_PASSWORD`、`EXPORT_PASSWORD`、`GITHUB_TOKEN` |
| 凭据损坏 | `secrets.enc` 解析失败时拒绝启动并保留原文件，**不会**当成首次运行重新打开 `/api/setup` |
| 登录接口 | 登录与初始化都要求 `Content-Type: application/json` + `X-Requested-With: bwb`；跨站表单无法伪造 |
| 客户端 IP | `X-Forwarded-For` 取可信代理追加的**最后一跳**（`BWB_TRUST_PROXY_HOPS`，默认 1）；首段是客户端自称的地址，绝不用于限流/锁定 |
| 首次初始化 | `/api/setup` 用进程内 promise 锁 + `wx` 标志文件保证原子性，并发请求只有一个能成功；失败会删掉标志，允许重试 |
| 恢复导入 | 只接受独立目标账号的 `BWB_IMPORT_HOME` + `BWB_IMPORT_SESSION`，并先 `bw list items` 确认目标为空；绝不使用备份源账号导入 |

## 已知的暴露面（必须知情）

1. **`bw export --password <口令>` 会出现在进程参数里**。同机、同用户的进程可以通过 `/proc/<pid>/cmdline` 看到（不同用户看不到）。缓解：容器内只跑这一个服务、`cap_drop: ALL`（仅加回入口脚本降权必需的 `CHOWN/SETUID/SETGID`，见下）、`read_only` 根文件系统、不要在宿主机上用同一个账号跑别的不可信程序。加回的三个 capability 不改变这条分析：它们只影响入口脚本能否 chown 与切换 uid，并不给别的进程读取本进程 `/proc` 的能力——同 uid 进程本来就能读。实测官方 `@bitwarden/cli` 2026.11.1 的 `bw export --help`：export 只支持 `--output/--format/--password/--organizationid`，**没有 `--passwordenv`**（`bw import` 有）——这是 CLI 的限制，不是本程序的选择；证据见 `docs/VERIFICATION.md`。
2. **`bw import` 已改用 `--passwordenv`**（v1.0.1）：导出密码走子进程环境变量，不再进命令行参数。文档和网页里的手动导入命令也已同步改成 `--passwordenv` 形式。
3. **解锁后的 session 存在 `$HOME` 里**（数据卷内）。程序会在调用 `bw` 前把数据目录预建成 0700，解锁后把 `data.json` 收紧到 0600；每次运行结束执行 `bw lock` 清掉，但运行期间确实在磁盘上。
4. **附件在加密前是明文**，存在于 `staging/attachments-*`（0700/0600），成功或失败都会在 `finally` 里安全擦除（随机覆写后删除）；进程被 `SIGKILL` 时可能残留，下次启动会自动清理。注意：SSD/闪存的磨损均衡可能让覆写不到旧块，擦除是尽力而为，真正的保护是 0700 目录 + 及时删除。
5. **反向看门狗依赖进程存活**。进程死了就没人反查——那种场景要靠外部 dead-man's switch（healthchecks 的「无 ping 告警」）。
6. **GitHub 仓库仍可能被平台侧读取**（私有仓库对 GitHub 自身不是秘密），但内容只有密文。
7. **内存中的明文无法彻底擦除**。Node 的字符串不可变，`bw` 子进程的 stdout 也会在内存里留副本；这是所有自动导出方案的共同局限。
8. **导出密码只能靠演练验证**。程序能校验「两次输入一致」「不等于主密码」「长度」，但无法证明这把口令真的能解开 Bitwarden 的加密 JSON——那需要一次真实导入。因此把恢复演练写进部署清单，而不是假装有自动校验。
9. **环境变量提供的凭据绕过加密存储**。通过 `.env` / compose `environment:` 传入的 `BW_PASSWORD`、`EXPORT_PASSWORD`、`GITHUB_TOKEN` 等不会写进 `secrets.enc`，而是能通过 `docker inspect` 和同 uid 进程读 `/proc/<pid>/environ` 看到。程序启动时会打一条警告（只列字段名，不含值）。建议：只在首次启动引导时用环境变量，之后改在后台填写（加密存储）；主密钥优先走 Docker secrets / systemd LoadCredential。`BWB_ADMIN_PASSWORD` 同样如此——它已注册进日志脱敏名单（启动时不再原样出现在日志里），但 `docker inspect` 仍可见；更稳妥的是用 `BWB_ADMIN_PASSWORD_FILE`（读文件内容，Docker secrets 风格），或首次启动后直接改密码。
10. **GitHub token 以环境变量形式传给 git 子进程**（`GIT_CONFIG_COUNT` 内存请求头，base64 的 `Authorization`）。它不写 `.git/config`、不进 argv、不进日志；但推送进行的那几秒，同 uid 进程能从 `/proc/<pid>/environ` 读到。这是已接受的残余风险：容器内只跑这一个服务可缩小暴露面。
11. **会话无法真正吊销**。登录会话是无状态 HMAC token（没有服务端会话表可删）；`/api/logout` 只清除浏览器 cookie，token 在剩余有效期内（默认 12 小时）仍可用。改管理员密码会轮换 `sessionSecret`，使全部旧会话立即失效——发现会话可能被盗时，这是唯一的吊销手段。
12. **全局登录限流可被刷满**。除按 IP 锁定（5 次失败锁 10 分钟）外，还有全局 60 次/分钟窗口；多 IP 分布式攻击可以把它刷满，让真实管理员暂时登不上。这是已知取舍：按 IP 限流可被 `X-Forwarded-For` 伪造绕过，所以全局窗口是防分布式猜测的第二层。默认只监听 `127.0.0.1`，风险有限；窗口每分钟自动恢复。
13. **`PUT /api/settings` 不是跨文件原子写**。校验在写盘前全部完成（设置先 `preview`，凭据在 `update` 内先校验再写盘），所以校验失败不会留下半保存状态；但第二步写盘本身的 I/O 失败（磁盘满、权限突变）仍可能留半保存状态——概率极低，发生时以日志为准重填一次即可。
14. **组织名会进入备份文件名与 `last-run.json`**（`vault-org-<组织名>-<id 前 8 位>-<时间戳>.json`）。仓库是私有的前提下可接受；组织名敏感时，可在设置里关闭组织备份（`export.organizations=false`），只留个人库。

## 部署检查清单

- [ ] 仓库是 **private**，token 只勾这一个仓库、只给 `Contents: Read and write`
- [ ] `EXPORT_PASSWORD` ≠ `BW_PASSWORD`，两者都在保险库外另存
- [ ] `master.key` 已单独备份，权限 600
- [ ] 后台端口只绑 `127.0.0.1`；需要远程访问时走 HTTPS 反向代理 + 额外认证，并设置 `BWB_TRUST_PROXY=1` 让 cookie 带 `Secure`
- [ ] `docker compose` 保持 `read_only`、`cap_drop: ALL`（仅加回 `CHOWN/SETUID/SETGID`，入口脚本降权必需）、`no-new-privileges`
- [ ] 首次启动后立即设置/确认 admin 密码——**推荐用 `BWB_ADMIN_PASSWORD` 预置**（首次启动时生效），避免走网页 setup 页
- [ ] 定期轮换 GitHub token（建议 90 天）
- [ ] 每季度跑一次恢复演练（`node src/cli.js drill` 或 `scripts/drill.sh`）
- [ ] `bw` 版本与服务器对齐（新版 CLI 需 Vaultwarden 1.37.4+）

## 出事之后

| 情况 | 处理 |
|---|---|
| GitHub token 泄漏 | 立即在 GitHub 撤销，重新签发，在后台更新 |
| `master.key` 泄漏 | 生成新密钥 → 用新密钥重设所有凭据（页面重新填一遍）→ 删除旧密钥文件；备份文件不受影响 |
| `master.key` 丢失 | 无法解密 `secrets.enc`：删除 `secrets.enc` 重新填写凭据（备份文件仍可用导出密码打开）；不要再生成新密钥覆盖原文件 |
| 导出密码泄漏 | 立刻在后台换导出密码（新备份用新口令），旧备份仍是旧口令，考虑清理历史版本 |
| 主密码泄漏 | 先在 Bitwarden 改主密码并注销所有会话，再更新本服务的 `BW_PASSWORD` |
| 服务器被入侵 | 视为全部凭据泄漏：轮换主密码、API Key、GitHub token、导出密码、后台密码；检查仓库历史 |
