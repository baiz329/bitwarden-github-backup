# 两份独立实现的评审与打分

> 补记（2026-11-27，v1.0.2）：本文档是合并前的评审记录，正文原样保留；它已移入 `reviews/`（内部评审记录，不进 Docker 镜像与发布包）。v1.0.2 按两份发布前审计报告又修了一批问题：组织库逐个导出、换行符全树 LF、假 bw 测试走 node、exportPlain 报错去 stdout、/api/setup 原子化、restore.js 走 sanitizedEnv、X-Forwarded-For 取最后一跳、.env.example 占位值注释化、cron 0-7 与 kept 统计、失败心跳收紧、Docker 首次启动修好并固定供应链。测试总数 73 项（含组织库端到端 3 项、Web 安全新增 3 项、恢复导入新增 4 项），端到端已在 OCI2 用真实 bw 2026.11.1 + 真实 Vaultwarden 跑通。细节见 CHANGELOG.md 与 docs/VERIFICATION.md。

日期：2026-11-27
评审对象：`bitwarden-offsite-backup-PI.zip`（Python / Flask）与 `bitwarden-offsite-backup-Workbuddy..zip`（Node.js），
两者基于同一份 `bitwarden-offsite-backup设计思路.md` 独立实现、彼此未沟通。

评分方法：按 7 个维度 0–10 分打分，加权合计（权重见下表）。打分依据全部来自逐文件阅读、实际运行测试与
设计文档逐条对照，不看代码量、不看注释多少。

## 1. 总览

| 维度 | 权重 | PI（Python） | WB（Node） | 合并后工程 |
|---|---:|---:|---:|---:|
| 功能完整性 | 25% | 6.5 | 8.5 | **9.5** |
| 安全性（密码备份场景） | 25% | 4.5 | 7.5 | **9.0** |
| 可靠性与数据保全 | 15% | 5.0 | 7.5 | **9.0** |
| 代码质量与架构 | 10% | 7.0 | 9.0 | **9.2** |
| 测试覆盖 | 10% | 1.0 | 6.5 | **8.5** |
| 文档与部署 | 10% | 2.0 | 9.0 | **9.0** |
| 恢复能力 | 5% | 8.0 | 5.0 | **8.5** |
| **加权总分** | 100% | **4.9** | **7.8** | **9.1** |

结论：**以 WB 为基线**（功能、工程化、文档、零依赖明显更完整），**吸收 PI 的三处长处**（避开时段、
`bitwardenpasswordprotected` 的正确恢复路径、失败状态反推），再修掉两者共有的缺陷，得到合并工程。

## 2. 功能完整性（25%）

| 设计文档要求 | PI | WB | 说明 |
|---|---|---|---|
| 定时备份（Cron / 间隔） | ✅ | ✅ | 两者都有；PI 额外实现 `avoidStart/avoidEnd`，WB 原缺失 |
| 官方加密导出 | ✅ | ✅ | 都走 `bw export --format encrypted_json` |
| 有变化才推（明文指纹） | ⚠️ | ✅ | PI 对整份 JSON 做 canonical 哈希，未剔除易变字段；WB 剔除 `revisionDate`/签名 URL 并排序 |
| 推送 GitHub | ✅ | ✅ | PI 把 token 拼进 URL；WB 用 `http.extraheader` |
| 保留策略 | ⚠️ | ✅ | PI 只有「多版本 / 单文件覆盖」；WB 多出日周月分级 |
| 密码加密存储 | ✅ | ✅ | PI 用 Fernet；WB 用 AES-256-GCM |
| Web 后台 | ✅ | ✅ 更完整 | WB 有概览/设置/历史/版本四个页面与运行详情 |
| 通知 | ⚠️ 仅 Bark | ✅ 5 渠道 | — |
| 反向看门狗 | ✅ | ✅ | PI 失败时会把 failed 推到远端；WB 原缺失（已合并） |
| 失败保留与重试 | ❌ 有数据丢失缺陷 | ✅ | PI `pop_pending()` 先删文件后 push，push 失败即丢（详见 4） |
| 恢复 | ✅ 正确 | ⚠️ 命令错误 | PI 用 `bitwardenpasswordprotected`；WB 文档/UI/脚本全用 `bitwardenjson`，按文档操作必然失败 |
| 附件备份 | ❌ | ✅ | WB 支持下载→tar.gz→加密；PI 未实现 |
| 避开已有备份时段 | ✅ | ❌ | 设计文档功能清单第 1 条明确要求 |

PI 6.5 分：覆盖主干，但附件、分级保留、通知渠道缺失，且恢复之外的可靠性有硬伤。
WB 8.5 分：仅缺「避开时段」与「恢复 CLI」，且恢复入口的命令写错。

## 3. 安全性（25%，密码备份场景专项）

| 检查项 | PI | WB（原始） | 说明 |
|---|---|---|---|
| 敏感信息静态存储 | ⚠️ | ✅ | PI：Fernet 加密 `config.json`，但**后台密码可逆存储**并另写明文 `web_password.txt`；WB：AES-256-GCM，admin 只存 scrypt 哈希 |
| 主密钥管理 | ✅ 独立文件 0600 | ✅ 独立目录 0600，支持 env/Docker secret | 两者都不放程序目录（PI 默认放数据目录父级） |
| 密钥丢失处理 | ⚠️ 重新生成会覆盖 | ⚠️ 原会静默生成新密钥（已修） | 合并后：`secrets.enc` 存在但密钥缺失时拒绝启动 |
| KDF 强度 | Fernet（PBKDF2 由库默认） | scrypt N=16384（偏低） | 合并后统一 scrypt N=2^17 |
| bw 会话传递 | ✅ `BW_SESSION` 环境变量 | ❌ `--session` 参数（进程列表可见） | 合并后改为环境变量 |
| Git token 传递 | ❌ 拼进 URL 参数（`ps` 可见、错误信息可能带出） | ✅ `GIT_CONFIG_COUNT` 注入内存 header | 合并后采用 WB 方案 |
| 导出密码传递 | ⚠️ `--password` argv | ⚠️ `--password` argv | CLI 限制，文档列为残余风险，程序不记录、不经 shell |
| 后台认证 | ⚠️ 明文比对、无锁定 | ✅ scrypt + 5 次锁定 | 合并后保留锁定并加递增延迟 |
| 会话安全 | ⚠️ Flask 默认；无 Secure；密钥由主密钥直接派生 | ⚠️ HttpOnly/SameSite，但从不加 Secure；改密不失效旧会话 | 合并后：HTTPS 自动 Secure、改密轮换 sessionSecret |
| CSRF | ✅ token | ✅ 自定义头 + SameSite | — |
| 登录/初始化滥用 | ❌ 无限重试 | ⚠️ setup 无限制（scrypt DoS） | 合并后 setup 每分钟 5 次 |
| 界面回显 | ⚠️ 头尾各 2 字符 | ⚠️ 头尾各 3 字符 | 合并后只显示 `••••••••`，不露长度 |
| 日志泄露 | ⚠️ 无统一脱敏 | ✅ 正则 + 已加载密钥全文替换 | 合并后保留并补充 `--password`、`x-access-token` |
| 附件明文 | 无附件功能 | ⚠️ 临时目录 0700，文件未 chmod | 合并后 0600 + 启动清理 + 失败即整体失败 |
| 路径穿越 | 无下载接口 | ✅ 路径规范化 | 合并后加目录白名单，`.git/` 不可下载 |
| 依赖风险 | Flask + cryptography | **零运行时依赖** | 合并后零 npm 依赖 |
| 异常处理泄露 | 一般 | 一般 | 合并后错误入库前再脱敏一次 |

PI 4.5 分：加密做了，但「后台密码可逆 + 明文密码文件 + token 进 argv/URL」在密码备份产品里不可接受。
WB 7.5 分：底子好，扣分在 `--session` argv、会话 Secure、初始化竞态、附件静默缺失、密钥重建。
合并后 9.0 分：上述全部修复；剩余 1 分是 `bw export/import --password` 的 CLI 固有暴露面。

## 4. 可靠性与数据保全（15%）

| 场景 | PI | WB | 合并后 |
|---|---|---|---|
| 推送失败保留文件 | ❌ `pop_pending()` 先 `unlink` 再 push，失败即丢 | ✅ staging + 本地仓库双份 | ✅ 双份 + 入仓前结构校验 |
| 失败后下一次补推 | ⚠️ 依赖内存中的 `files` dict | ✅ 从 staging 重新复制 | ✅ |
| 损坏的暂存文件 | ❌ 无校验 | ❌ 直接复制入仓 | ✅ 隔离到 `staging/rejected/`，绝不覆盖好备份 |
| 导出中途失败 | ⚠️ 可能留半文件 | ❌ 半文件留在 staging | ✅ 删除半文件 + 结构校验兜底 |
| 保留策略误删 | ❌ 无任何护栏 | ❌ 可能删到最新一份 | ✅ 永不删最新 + 一小时内文件 |
| 时钟偏差 | ⚠️ | ⚠️ | ✅ 同上护栏 |
| 主密钥丢失 | ⚠️ 生成新密钥，旧数据报废 | ❌ 同上 | ✅ 拒绝启动，保住恢复机会 |
| 推送非快进 | ⚠️ 无 rebase | ✅ rebase 重试，但失败会留半 rebase | ✅ 失败自动 `rebase --abort` |
| 失败可观测 | ✅ 推 failed 到远端 | ⚠️ 只写本地 | ✅ 本地 + 尽力远端 |
| 单文件超限 | ❌ 无检查 | ✅ 95 MiB 预检 | ✅ 导出与附件都检查 |

PI 5.0：核心队列逻辑有「先删后传」的数据丢失缺陷，这是备份产品的一票否决项。
WB 7.5：结构正确，但缺少入仓校验与保留护栏。
合并后 9.0。

## 5. 代码质量与架构（10%）

- PI：模块划分清晰、docstring 完整、纯函数易读；但调度是单线程 sleep 循环，`webapp.py` 路由与模板耦合，
  `restore` 写文件未设权限，部分异常被 `except Exception: pass` 吞掉。**7.0**
- WB：零依赖、模块边界清楚、错误码统一（`AppError.code`）、注释解释「为什么」而不只是「做什么」；
  少量死代码（`lsFiles`、`getTree`）已清理。**9.0**
- 合并后：删除死代码、补 `restore` 模块、统一校验入口，**9.2**。

## 6. 测试覆盖（10%）

- PI：**没有任何测试**（zip 内无 tests、无 CI）。**1.0**
- WB：27 个单元测试（crypto/cron/fingerprint/retention），无集成测试、无 Web 测试。**6.5**
- 合并后：48 个测试，含 9 个端到端（dry-run + 本地裸仓库：推送、无变化、变化、失败保留、恢复拉取/导入、
  密钥缺失、凭据损坏、仓库丢失后强制重推、附件打包加密）与 2 个 Web 安全测试（401/303、CSRF、cookie、下载白名单、密码修改、setup 接管）。**8.5**
  未覆盖：真实 `bw` CLI（本机未安装）、真实 GitHub（用本地裸仓库替代）、Docker 构建。
  v1.0.2 补记：测试总数 73 项（cron 0-7 与 2 月 29 日、kept 统计、组织库端到端、Web 错误码/XFF 最后一跳/setup 并发、恢复导入各有新增测试）；真实 bw + 真实 Vaultwarden 的端到端证据见 docs/VERIFICATION.md；Docker 构建已在 OCI2 验证。

## 7. 文档与部署（10%）

- PI：zip 内无 README、无 Dockerfile、无 compose、无 LICENSE。**2.0**
- WB：中英双 README、4 篇 docs、Dockerfile（非 root、只读根、cap_drop）、compose、5 个脚本。**9.0**
- 合并后：补充设计对照表、本评分、配置/安全/恢复更新，**9.0**（Docker 未在本机实际构建，扣 1 分）。

## 8. 恢复能力（5%）

- PI：`restore --list/--ref/--import`，正确使用 `bitwardenpasswordprotected`，能按 commit 取回；
  但写文件权限 0644、无结构预校验。**8.0**
- WB：网页可下载/校验，但**恢复命令写错**（`bitwardenjson` 导加密文件），drill 只验结构不解密。**5.0**
- 合并后：保留 PI 的正确导入路径 + WB 的校验与下载，新增 `restore`/`drill` CLI 与 `--import`，**8.5**。

## 9. 两者共有的缺陷（合并时必须修）

1. `bw export --password` 把导出密码放进 argv（CLI 限制，文档化为残余风险）。
2. 默认示例用环境变量传主密码，但都未提供密钥轮换/丢失后的恢复指引（已补文档与启动保护）。
3. 都没有区分「本次运行产生的文件」与「历史文件」，保留策略存在删新风险（已加护栏）。
4. 都没有在推送前验证暂存文件可解析（已加）。

## 10. 合并取舍

| 能力 | 采用 | 理由 |
|---|---|---|
| 运行时 | Node.js（WB） | 零依赖、单进程、镜像小；Python 版依赖 Flask/cryptography |
| Web 后台 | WB | 四页 SPA、运行详情、版本列表更完整 |
| 加密存储 | WB AES-256-GCM + 密钥独立文件 | 认证加密 + AAD 绑定用途 |
| 避开时段 | PI | 设计文档明确要求，WB 缺失 |
| 恢复导入格式 | PI | `bitwardenpasswordprotected` 是唯一正确格式 |
| 失败状态反推 | PI | 让看门狗能区分 failed / not-run |
| 保留分级 | WB | 日/周/月分层，仓库体积可控 |
| 附件 | WB | 设计文档要求「附件怎么备」 |
| 通知 | WB | 5 渠道 + 事件过滤 |
| 测试 | WB 基础 + 新增集成/Web | 纯逻辑测试保留，补端到端 |

## 11. 评分局限

- 未连接真实 Bitwarden / Vaultwarden 实例，`bw` 相关路径用 dry-run 客户端验证；`bw` 命令语义按官方文档核对。
- 未在 Docker 中构建镜像（本机无 Docker），Dockerfile 仅做静态审查。
- 安全评分为代码审计结论，不是渗透测试报告。
