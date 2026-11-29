# 更新日志

## v1.0.4 — 2026-11-28

**Web 后台界面改版（纯前端改动，后端、API、CSP 均未改；UI 包 `bitwarden-offsite-backup-v102-ui-redesign.zip` 的内容整体合入，v1.0.3 的后端修复全部保留）**

- **主题系统**：新增「现代」皮肤（默认）——青绿主色、磨砂半透明侧栏与吸顶顶栏、分层投影；深色下越靠上的层越亮并带顶部高光。原版外观保留为「经典」皮肤，可随时切回。
- **明暗模式**：浅色 / 深色 / 跟随系统三档，两套皮肤都支持（原先只能跟随系统）；登录、初始化页右上角也能切换。首帧前生效，无闪烁。
- **日志页**（新）：读取已有 `/api/logs`，关键字筛选与高亮、级别过滤、3 秒自动刷新（标签页隐藏时暂停）、复制筛选结果。
- **侧栏收起**：宽屏下可收起为图标栏，状态记忆。
- **快捷键**：`1`–`5` 切页、`T` 明暗、`[` 侧栏、`Ctrl+S` 保存设置、`/` 筛选日志、`?` 外观面板。
- **未保存提示**：设置页有修改时保存按钮出现提示点；切换页面或关闭标签页前确认。
- 新增文件：`assets/theme.js`（约 3 KB）、`assets/skin-modern.css`（约 7 KB）；尊重 `prefers-reduced-motion`。
- **自适应布局修复**：去掉内容区固定的 1080px 宽度上限，顶栏、卡片随窗口铺满，宽屏（16:9 / 3:2 / 16:10）下「立即备份」回到右上角；统计卡片按宽度自动分列；窄屏下操作按钮靠右，不再被挤到中间。两套皮肤共用。

**CLI 恢复撞 slug 组织解析失败（v1.0.3 E2E 未通过项，本版修好）**

- 根因：`pull()` 给拉取文件加时间戳前缀，`orgForFile()` 的 manifest 比对永远失效；回退又丢了 idfrag，`resolveTargetOrgId` 只按 slug 匹配，两个撞 slug 的组织都命中第一个。
- 修复：`orgForFile` 先剥掉拉取时间戳前缀再比对 manifest（比对不上时再按 slug+idfrag 匹配 manifest 条目），idfrag 全程保留；`resolveTargetOrgId` 先按组织名匹配，名未知且 slug 撞多个目标组织时报 `E_IMPORT_ORG_AMBIGUOUS` 明确拒绝，不再静默导错组织。
- 新增 `tests/restore-orgforfile.test.js`（撞 slug 用例：A&B 与 A B，含拉取前缀、manifest 路径与文件名回退、歧义拒绝）；E2E 见 `docs/VERIFICATION.md`。**E2E 通过**：目标清空后 `restore --import` 7/7，A&B 与 A B 各归其位，无 `E_TARGET_NOT_EMPTY`。

**跨容器备份锁失效（v1.0.3 E2E 未通过项，本版修好）**

- 根因：锁文件记持有者 pid，`pidAlive` 用 `process.kill(pid, 0)`；跨容器 pid 命名空间不同，第一个容器的 pid 在第二个容器里不存在（ESRCH），锁被当陈旧锁回收。
- 修复：`src/core/runlock.js` 改用 `flock(2)` 语义——锁由持有进程的存活文件描述符维持（`flock` 助手子进程对继承的 fd 加锁后退出，fd 留在本进程；进程死后内核自动释放），不再用 pid 做跨容器陈旧判断；锁文件不再删除（它是新旧锁的会合点，删了会产生新 inode 绕过旧锁）。无 `flock` 的系统（如 Windows）回退到 v1.0.3 的 pid 锁。
- E2E：两容器同数据目录并发，第二进程报 `E_BUSY`；同容器内行为不变。见 `docs/VERIFICATION.md`。**E2E 通过**：第二进程约 1 秒即失败（退出 1，`E_BUSY`），第一进程正常完成（65,324 ms，心跳 commit `0fdcb6a`）。附带修好：Alpine 镜像内是 BusyBox `flock`（无 `--version`），可用性检查改成功能探测，否则锁会静默回退到 pid 锁。

**工作树不同步远端（v1.0.3 实测附带发现，本版修好）**

- 根因：`ensureRepo` 对已有仓库只 fetch 不 reset 工作树；外部推送没进下次备份的保留/manifest 计算，备份曾在陈旧树上提交，manifest 列了已不存在的旧文件名。
- 修复：fetch 后把工作树同步到 `origin/<branch>`（`reset --hard`）。两道防线：有未推送提交时跳过同步（避免丢弃只存在于本地的备份版本）；脏文件里有非程序文件时跳过同步（只丢弃程序自己写的文件：库文件、`last-run.json`、`README.md`、`.gitignore`，下次备份会重新生成）。
- **E2E 通过**：外部推送删掉最旧一代（`193528`）后，下次备份的提交树与 manifest 均无旧文件名引用（commit `18c622c`）。见 `docs/VERIFICATION.md`。

**pid 回退锁损坏内容误等 5 秒（发布前复核发现，本版修好）**

- 根因：`acquirePidFallback`（无 `flock` 的系统，如 Windows）对锁文件内容读不出 `pid=` 时，一律按「半写入锁」处理，等满 5 秒宽限期才回收；但「内容损坏/垃圾数据」和「真正半写入（空文件）」是两种情况——损坏内容里不会有活着的创建者来补写 pid，白等 5 秒。项目自己的测试 `F6: a lock file with unreadable content does not block acquire` 要求 2 秒内拿到锁，复核在 Windows 上实测 5055ms 失败；本机模拟无 flock 环境复现一致（5049ms）。
- 修复：只有内容为空（或仅空白字符，创建者刚建好文件还没来得及写 pid）才等宽限期；非空且读不出 pid 的内容直接按陈旧锁回收，不等。活着的持有者仍报 `E_BUSY`，空文件半写入仍等宽限期，行为不变。
- 验证：有 flock 与无 flock（模拟 Windows）环境下 `npm test` 均 100/100 通过；无 flock 下 F6 损坏内容用例从 5049ms 降到约 1ms。

**发布前复核的说明文档修正（本版修好）**

- 两份 README 的测试数量由过时的 73 项改为实际的 100 项（v1.0.3 起已是 100 项）。
- 中文 README 目录结构里的 `decrypt…` 改为真实存在的 `decrypt-attachments…`；“Node.js 20+”改为与 `package.json` engines 一致的“20.11+”（英文版与 `scripts/backup.sh` 同步）；“它做什么”第 6 步的通知措辞由“成功 / 失败可分别配置”改为“触发条件四选一”，与“通知与看门狗”一节统一。
- 英文版补齐中文版已有的 5 处内容：保留策略护栏、目录结构 `reviews/` 行、避开时段自动顺延、“两者互补”段落、版本与恢复页的 `restore` 命令。

## v1.0.3 — 2026-11-28

第三份发布前审计报告的逐项整改（每项先对代码核实，属实再修；不属实的见下「驳回」）：

**保留策略跨库混算（F1，高，真缺口）**
- `applyRetention` 改为按库分组：个人库与每个组织库各套一次保留策略，`kept` 按库分开报（`keptByVault`）。旧逻辑把全部 `.json` 当一个池子，keep=30 时 2 个库只保留 15 次运行，keep=1 时心跳运行会删掉上一次的组织库文件。
- 新增 `tests/retention-multi-vault.test.js`：keep-last-n 与 tiered × 个人/组织，含 legacy v1.0.2 文件名（只有 slug）的分组。

**组织名 slug 重名（F2，中高，真缺口）**
- 组织导出文件名改为 `<prefix>-org-<slug>-<idfrag>-<stamp>.json`，idfrag 为组织 ID 前 8 位十六进制（非 UUID 的 ID 用 sha256 前 8 位兜底）；同一次运行内最终文件名去重断言，冲突直接报错，绝不静默覆盖。
- `restore.js`（`latestFiles` / `orgForFile` / `resolveTargetOrgId`）与 `scripts/restore.sh` 同步改用新解析；旧版只有 slug 的文件名继续兼容（按 slug 匹配）。
- E2E 用两个故意撞 slug 的组织（“A&B” 与 “A B”）验证，见 `docs/VERIFICATION.md`。**备份侧通过**（两文件并存，不覆盖）；**恢复侧未通过**：`node src/cli.js restore --import` 的 `orgForFile` 对拉取文件（带时间戳前缀）永远对不上 manifest，回退又丢 idfrag，第二个撞 slug 的组织被非空保护拒绝（`E_TARGET_NOT_EMPTY`），个人库也没导。`restore.sh` 的 manifest 路径则正确（两组织都恢复到位）。需 v1.0.4 修 CLI 的组织解析。

**compose 默认部署起不来（F3，高，真缺口，v1.0.2 的验证盲区）**
- `docker-compose.yml` 增加 `cap_add: [CHOWN, SETUID, SETGID]`：入口脚本 root 下 chown 挂载目录后 `su-exec` 降权到 bwb 需要这三个 capability；`cap_drop: ALL` 不变，其余全部继续 drop。v1.0.2 的 VERIFICATION 只验证过 `docker run`，从没跑过 compose——审计员这点抓得对。
- 本版用仓库自带 compose 文件原样在 OCI2 上实测干净首次启动（空 bind mount，验证 healthy），证据见 `docs/VERIFICATION.md`；`docs/SECURITY.md` 里 `--password` argv 缓解表述同步更新（加回的三项 cap 不改变 `/proc` 可见性分析）。

**心跳 manifest 恢复不了组织库（F4，中，真缺口）**
- `last-run.json` 的 `files` 改为全量库文件清单（每次运行都写，含心跳运行），并在写 manifest 之前先执行保留策略，使清单与仓库实际内容一致；`restore.sh` 增加与 `restore.js` 相同的文件名 slug 回退，两种恢复工具行为一致。

**明文 HTTP 校验前缀绕过（F5，中，真缺口）**
- 新增 `src/lib/urls.js`：`new URL()` 解析后精确比较 hostname（`localhost` / `127.0.0.1` / `::1`）。`http://localhost.evil.example/` 与 `http://127.0.0.1.nip.io/` 均被拒绝。仓库地址（`settings.js`、`backup.js`）与通知渠道（Bark/ntfy/Gotify，以及 secrets 里的 Webhook/心跳 URL）同理收紧为「非 localhost 必须 https」。

**备份无跨进程互斥（F6，中，真缺口）**
- 新增 `src/core/runlock.js`：数据目录下 `backup.lock`（O_EXCL 创建，0600），记录持有者 pid；CLI 与内置调度器都经 `runBackup()` 持锁；持有进程已死的锁按陈旧锁回收（半写入的锁文件有 5 秒宽限期）。进程内 `inflight` 标志保留为快路径。
- E2E：同一容器内（CLI 对内置调度器）的 pid 检查有效；**跨容器未通过**：两个 CLI 备份并行时，第二个没有报 `E_BUSY`（锁文件的 pid 在另一个 pid 命名空间里不存在，被当作陈旧锁回收），完整跑完，第一个在 `bw list organizations` 处失败（`E_BW_EXPORT`，并发 bw 共用家目录所致）。需 v1.0.4 改用 `flock(2)` 之类与 pid 命名空间无关的机制。见 `docs/VERIFICATION.md`。

**后台可改 `bw.cliPath` 指向任意程序（F7，中，真缺口）**
- `bw.cliPath` 从可写设置里去掉：唯一来源是环境变量 `BW_CLI_PATH`（默认 `bw`）；旧 `settings.json` 里的残留值在合并时静默丢弃。`tests/restore-import.test.js` 同步改走 `BW_CLI_PATH`；`docs/CONFIGURATION.md` 更新。

**低风险项（F8）**
- 凭据 `•` 处理：只有全是 `•` 的值才算「未修改的掩码回显」；含 `•` 的真实密码正常保存；凭据值不再 `trim`（首尾空格可能是密码的一部分），前端 `collectSecrets()` 同步去掉 trim。
- `BWB_ADMIN_PASSWORD` 注册进日志脱敏名单；新增 `BWB_ADMIN_PASSWORD_FILE`（Docker secrets 风格，从文件读，优先于环境变量）。
- 其余逐项核实，见下「核实与明示」。

**发布完整性（F9，低）**
- 名称统一为 `bitwarden-github-backup`：`package.json`、`README`、zip 文件名、目录名一致（工作目录 `bitwarden-github-backup-v1.0.3/`，发布包 `bitwarden-github-backup-v1.0.3.zip`）。
- README / README_EN 的 clone 占位链接改为一眼能认出的模板形式（`<你的 GitHub 用户名>`），备份仓库内 README 不再放假链接；`reviews/` 排除出发布包（zip 与 `package.json` files 均不含）。
- 文档按真相统一：CHANGELOG 修正了 v1.0.2「假 bw 已改，可在 Windows 运行」的笼统说法——只改了 `security-fixes.test.js`，`restore-import.test.js` 的假 bw 仍是 shebang 脚本、Windows 下跳过；VERIFICATION.md 的说法是对的。
- Dockerfile 的 Alpine 包钉版由精确小版本改为 `~`（major.minor）模糊钉版；CI 的 `actions/checkout` / `setup-node` 固定到 commit SHA（v4，2026-11-28 经 GitHub API 核实）。

**核实与明示（审计第 5 节剩余项，逐项对代码核实）**
- 会话无法真正吊销：属实。无状态 HMAC token 没有服务端会话表可删；`/api/logout` 只清 cookie，token 在剩余有效期（默认 12h）内仍可用；唯一吊销手段是改管理员密码（轮换 `sessionSecret`）。已写入 `docs/SECURITY.md`（会话行 + 已知暴露面第 11 条）。
- 全局登录限流可被刷满：属实，但属已知取舍。按 IP 限流可被 `X-Forwarded-For` 伪造绕过，所以全局 60 次/分钟窗口是防分布式猜测的第二层；单 IP 5 次失败即锁 10 分钟；默认只监听 `127.0.0.1`；窗口每分钟自动恢复。已写入 `docs/SECURITY.md` 第 12 条。
- `PUT /api/settings` 非原子：属实，但 realistic 的失败模式已有防护——设置先 `preview` 全量校验，凭据在 `update` 内先校验再写盘，校验失败不会留下半保存状态；残余窗口只是第二步写盘本身的 I/O 失败（磁盘满等），概率极低。已写入 `docs/SECURITY.md` 第 13 条。
- 组织名进文件名的元数据外泄：属实。仓库是私有的前提下可接受；组织名敏感时可在设置里关闭组织备份（`export.organizations=false`）。已写入 `docs/SECURITY.md` 第 14 条。

**驳回（核实后不属实）**
- （无）——本轮审计报告的 F1–F9 与第 5 节剩余项经逐项核实全部属实，无一驳回；审计员关于 Windows 下 12 项 git ENOENT 失败的判断也正确，属环境问题（本机没装 git），不是代码缺陷。Linux 下全量测试本轮重跑：90/90 通过（v1.0.2 的 73 项 + 新增 17 项）。

**端到端验证（OCI2，真实 bw 2026.11.1 + 真实 Vaultwarden 1.37.5，2026-11-28）**
- 通过：F1 保留策略（每库 keep=2 独立剪枝、1 小时保护、心跳不删）、F2 备份侧（撞 slug 两组织文件并存）、F3 compose 干净首次启动（healthy，`/healthz` 1.0.3）、F4 `restore.sh` 从心跳 manifest 恢复组织库（7/7 逐条核对正确）、F5 明文 HTTP 前缀绕过（`localhost.evil.example` 与 `127.0.0.1.nip.io` 均拒，精确 `localhost` 放行）、F7 `PUT /api/settings` 改不动 `bw.cliPath`（改前改后均为环境变量值，落盘文件无此键）。
- 未通过（需 v1.0.4）：F2 恢复侧——`restore --import` 对撞 slug 的组织解析失败（第二个组织被 `E_TARGET_NOT_EMPTY` 拒绝）；F6 跨容器并发备份——第二个不报 `E_BUSY`（pid 检查跨 pid 命名空间无效）。另发现：备份不同步本地 clone 到远端最新状态，rebase 后 manifest 可能 stale。证据与根因见 `docs/VERIFICATION.md`。
- 仍未验证：GitHub HTTPS 推送、附件 E2E、Windows 全量测试、恢复到不存在的组织。

## v1.0.2 — 2026-11-27

两份发布前审计报告的逐项整改（每项先对代码核实，属实再修；不属实的见下「驳回」）：

**组织库备份（P0，真缺口）**
- `bw list organizations` + 每 org `export --organizationid`，各自加密、文件名带组织名（`vault-org-<组织名>-<时间戳>.json`）；条目数进指纹（合并指纹）、通知、`last-run.json`（`files` / `organizations` / `coverage`）；保留策略与恢复全覆盖。`restore --import` 不带 `--file` 时导入最新一组（个人库 + 各组织库），组织文件按名匹配目标账号的同名组织。设置项 `export.organizations`（默认开），概览页新增「备份范围」。
- 附件：默认保持关闭；覆盖范围（个人库条目 / 组织库状态 / 附件未备份）在概览页、成功通知、`last-run.json`、README 里明说。附件开启时个人库与组织库的附件合进同一个加密归档。

**换行符（P0）**
- 全树转 LF；新增 `.gitattributes`（`*.sh`、`*.js` 等 `text eol=lf`）；`scripts/*.sh` 与 `src/cli.js` 可执行位已设置；CI 增加 CRLF 检查。

**测试与证据（P0/P1）**
- `security-fixes.test.js` 的假 bw 改走 `process.execPath` + `.js` 文件（`BwClient` 新增 `cliArgs` 选项），此前无扩展名 shebang 脚本在 Windows 下无法 spawn；测试总数 73 项（此前文档写的 48 是过期数字）。注意：这只改了 `security-fixes.test.js`——`restore-import.test.js` 的假 bw 仍是 shebang 脚本，在 Windows 下整文件跳过（`SKIP_WIN`），见 `docs/VERIFICATION.md`；此前「假 bw 已改，可在 Windows 运行」的笼统说法是错的。
- 端到端验证发现并修复三个恢复导入问题（`tests/restore-import.test.js` 新增 4 项，见下「恢复导入（E2E 发现）」）。
- 新增 Linux + Windows CI（GitHub Actions 跑 `npm test`）作为发布门禁；文档注明端到端测试需 Linux + git。
- 端到端证据见 `docs/VERIFICATION.md`：OCI2 上真实 `@bitwarden/cli` 2026.11.1 + 真实 Vaultwarden 1.37.5 跑通备份→改一条→再备份→恢复导入全链路（含一个带条目的组织，组织条目恢复成功），并留存 `bw export --help` 输出（见下）。

**明文外溢（P1）**
- `exportPlain` 报错只留 stderr + 退出码，绝不拼 stdout；`bwcli.js` 其余报错点（config server / login / unlock / sync / exportEncrypted / getAttachment / import）同步改成只取 stderr。

**Web 安全（P1/P2）**
- `/api/setup` 原子化：进程内 promise 锁 + `wx` 标志文件，并发请求只有一个能成功，失败删标志可重试；文档把 `BWB_ADMIN_PASSWORD` 从「可选」提升为「推荐」。
- `restore.js` 三处 git `spawnSync` 接入 `sanitizedEnv()`。
- `X-Forwarded-For` 取可信代理追加的最后一跳（`BWB_TRUST_PROXY_HOPS`，默认 1）；首段是客户端自称的地址，不可信。
- `.env.example` 占位值全部注释化（非空值会锁死配置，网页改不了）。
- `uncaughtException` / `unhandledRejection` 记录后 `exit(1)`，由 supervisor 重启而不是带病运行。
- 400/413/415 用真实错误码（`E_BAD_JSON` / `E_BODY_TOO_LARGE` / `E_WRONG_CONTENT_TYPE`）；JSON `null` 请求体按空对象处理，不再 500；`/api/runs/:id` 的坏百分号编码返回 400 不再 500；`safeRepoPath` 不存在的文件返回 404（非法路径仍是 400）。
- 失败心跳推送收紧：只有 `repo-sync` 之前的阶段失败才推送（此前 `repo-sync` 失败也会推，可能把局部备份推上去）。
- `staging/rejected/` 启动时清理 30 天以上的文件。
- cron `0-7` 不再只算周日（此前 `parseValue` 里 7→0 的映射把范围尾截断了）；`0 0 29 2 *` 2 月 29 日可达（搜索窗口 800 天 → 1500 天）。
- kept 统计按种类分开计（此前附件删除会扣掉密码库的 kept 数，可能变负）。
- `restore` 大文件内存：`git show` 的 maxBuffer 512 MiB → 128 MiB（备份文件上限 95 MiB），见 `docs/RESTORE.md` 资源说明。
- `package.json` `files` 补齐 `tests`、`CHANGELOG.md`、`.env.example`；`REVIEW-SCORING.md` 移入 `reviews/`（内部评审记录，不进 Docker 镜像与发布包）。
- Dockerfile 供应链固定：基础镜像按 digest 锁定（`node:22-alpine@sha256:1314fb…`，node 22.23.5），apk 包全部 pin 版本（git 2.54.1-r0 等，见 Dockerfile）；`bw` 版本已 pin 2026.11.1，npm 会按 registry 的 integrity 校验 tarball。

**恢复导入（E2E 发现，OCI2 实测，非审计报告项）**
- 整组恢复（`restore --import` 不带 `--file`）的非空保护此前按全部条目计数：组织库导入成功后，个人库导入一定被挡（「目标账号已有 2 条条目」）。现按库分别计数——个人库文件只数个人条目，组织库文件只数该组织条目（`src/core/restore.js` 的 `importVault`）。
- `importVault` 此前每导入一个文件就 `bw lock` 一次，而 `bw lock` 会使 session 失效：整组恢复时第二个文件的 `bw import` 在 stderr 提示输入主密码，标准输入关闭时静默退出 0、一个条目也没导入，看起来却像成功。现改为全部文件导完才锁一次（`lockImportSession`，CLI 循环的 finally 里调）；目标会话失效时直接报 `E_IMPORT_SESSION`，不再静默放行。
- `restore --list` / `--import` / `drill` 此前对 `ensureClone` 漏了 `await`（`src/cli.js:74`），`ls-tree` 与 `git init` 竞态，全新数据目录下时而报「not a git repository」、时而报「invalid object name origin/main」；`pull()` 里同样漏了。现全部 await，拉取改为逐个顺序执行（同 clone 上的并发 fetch 会抢锁）。备份路径此前已正确 await，不受影响。

**Docker 首次启动（P1，实测结论见下）**
- 新增 `scripts/docker-entrypoint.sh`：以 root 启动时把 bind mount 的 `/var/data`、`/var/key` chown 给 `bwb`（uid 10001）再 `su-exec` 降权运行。干净目录首次启动已在 OCI2 实测通过（见 `docs/VERIFICATION.md`）。

**驳回（审计说法与事实不符，附证据）**
- 报告 1 P1-1「核心导出命令从未在真实 bw CLI 上验证」：不属实。v1.0.1 已在 OCI2 用真实 bw + 真实 Vaultwarden + 真实 git 跑通备份→恢复；本轮重新跑了全链路并把证据写进 `docs/VERIFICATION.md`（此前的问题是包里没有可复现的证据，不是功能没实现）。
- 报告 2 P1-5「必须实测 `bw export` 是否支持 `--passwordenv`」：已实测，export 不支持。`bw export --help`（@bitwarden/cli 2026.11.1）只列出 `--output/--format/--password/--organizationid`，无 `--passwordenv`；`bw import` 才支持 `--passwordenv`。`--password` 进 argv 仍是文档化的 CLI 限制（见 `docs/SECURITY.md`）。
- 报告 1 P1-2「Docker 首次启动很可能失败」：静态推导，审计员本机无 Docker。本轮在 OCI2 真实构建并干净启动验证：v1.0.1 的镜像在全新 bind mount 下确实会因权限失败（复现见 `docs/VERIFICATION.md`），entrypoint 修复后通过。

## v1.0.1 — 2026-11-27

安全与真实环境修复（对照官方 bw CLI 2026.11.1 的实测行为）：

- 明文指纹导出改用 `bw export --format json --raw`：此前不加 `--raw` 时，真实 bw 会把明文导出写进当前目录、且 stdout 只有 "Saved ..." 导致每次备份失败。现在 JSON 只走 stdout，明文不落盘。
- 备份校验（`verifyBackupFile`、`quarantineUnusable`）与恢复校验（`verifyPayload`）接受 `ct` 或 `data` 任一字段：真实密码保护导出的密文在 `ct` 字段，此前会被误判为损坏。
- `bw import` 改用 `--passwordenv`：导出密码不再进进程列表（`bw export` 的 `--password` 没有替代选项，仍是文档化的 CLI 限制）。
- `decrypt-attachments` 删掉 `--password` 参数：口令改走 `EXPORT_PASSWORD` 环境变量或 `--stdin`；`scripts/drill.sh`、`scripts/restore.sh`、文档和网页里的手动命令同步改成环境变量形式；`restore.sh` 的 `--session` 也改走 `BW_SESSION` 环境变量。
- 修复 `normalizeRepo`：含 token 的仓库 URL（如 `https://token@github.com/o/r.git`）此前会丢 owner/name，改为按剥离后的 URL 识别 GitHub 并提取 owner/name。
- 附件明文清理改用安全擦除（随机覆写后删除）：附件临时目录、明文 tar、解密失败的半成品、启动时清理的残留目录。
- `bw` 数据目录预建 0700，解锁后把 `data.json` 收紧到 0600。
- 启动警告：环境变量提供的凭据（可见于 `docker inspect`、不走加密存储）会在启动日志里提示字段名。
- 文档同步：SECURITY.md / README.md / README_EN.md / RESTORE.md / CONFIGURATION.md / ARCHITECTURE.md / REVIEW-SCORING.md 的说法与修复后的代码一致。
- 端到端验证发现并修复：`ensureServer` 在已登录且服务器 URL 相同（仅末尾 `/` 差异）时跳过 `bw config server`——bw 登录后拒绝改配置，即使 URL 没变，此前会让每次备份在 connect 阶段失败。
- 端到端验证发现并修复：`baseEnv` 把 `NODE_EXTRA_CA_CERTS` 透传给 bw 子进程——自签证书/私有 CA 的 Vaultwarden 此前在 `bw sync` 第一次联网时报证书错误。

已验证（此前已有实现，本次补测试覆盖）：改密码会轮换 `sessionSecret`（旧会话立即失效）、仓库 URL 内嵌凭据会被剥离、反向看门狗由调度器每小时自动执行、机密字段全打码、git token 不以明文出现在子进程环境里。

## v1.0.0 — 2026-11-27

首个合并版：定时备份、官方加密导出、有变化才推、GitHub 推送、保留策略、Web 后台、通知、反向看门狗、恢复演练。

注：v1.0.0 之前为内部迭代（v0.1 导出推送、v0.2 Web 后台、v0.3 指纹比对与加密存储、v0.4 看门狗与通知），未单列版本；以上功能随首个合并版一并发布。
