# 端到端验证记录

本文件记录各版本在真实环境里的验证过程与结果，供发布前复核。所有账号、
条目、口令均为测试用的假数据；测试 Vaultwarden 与生产 Vaultwarden 无关。

## v1.0.4 — 2026-11-28（OCI2 实测）

### 环境

| 项目 | 版本 / 说明 |
| --- | --- |
| 测试机 | Oracle Cloud 免费实例 OCI2（Phoenix，1 OCPU / 1 GB，Ubuntu 22.04），IP 161.153.50.72 |
| 镜像 | `bitwarden-github-backup:1.0.4`（本仓库 Dockerfile 构建，401 MB；构建仅一条已知 lint 告警 `SecretsUsedInArgOrEnv`，`ENV "BWB_KEY_DIR"`，非敏感值） |
| Node / bw | 镜像内 Node v22.23.5，`@bitwarden/cli` 2026.11.1 |
| Vaultwarden | 测试实例 1.37.5，`https://127.0.0.1:18080/`（自签证书，`NODE_EXTRA_CA_CERTS` 挂载 CA） |
| Git 远端 | 本地 bare 仓库（`file://` URL，代替 GitHub——推送/拉取/提交路径相同） |
| 日期 | 2026-11-27 20:24–20:37 UTC（= 2026-11-28 04:24–04:37 HKT） |
| 测试数据 | 沿用 v1.0.3 的测试环境（`bwb-data-v103`、`bwb-remote-v103.git`、源账号 `source6@example.com`、目标账号 `target6@example.com`）；本轮实测用的命令均为当场现写，不依赖测试机上遗留的辅助脚本 |

### CLI 恢复撞 slug 组织解析（v1.0.3 失败项，本版修好）：通过

- 恢复前把目标账号清空到 0 条（`bw delete item` 逐条删，事后 `bw list items` = 0）。
- `node src/cli.js restore --import`（不带 `--file`，导入最新一组 `195256`）：3 个文件全部拉取并导入成功，退出码 0——`Imported …-f1fa5383-….json`、`Imported …-313afd45-….json`、`Imported …vault-….json`，**没有再报 `E_TARGET_NOT_EMPTY`**。
- 事后核对（Vaultwarden SQLite 只读查询，组织条目在库里 `user_uuid` 为 NULL、`organization_uuid` 为组织 ID，个人条目反之）：
  - 2 条 `organization_uuid = 3a93ce08-…`（目标 `A&B`），创建于 20:25:10；
  - 2 条 `organization_uuid = fa721f7b-…`（目标 `A B`），创建于 20:25:39；
  - 3 条个人条目（`user_uuid = target6`），创建于 20:25:59；
  - 4 条组织条目各有 1 条 collection 归属（`bw import` 把导出的 collection 关系带了过去，与 v1.0.3 的手工导入一致）。
  - **7/7，两个撞 slug 的组织各归其位。**
- 诚实说明：条目名与密码本轮未用 `bw list items` 重读——目标账号的主密码已不在手边（只剩一个 session 文件，而 CLI 恢复按设计在全部文件导完后执行一次 `bw lock`，该 session 随之失效；`bw unlock` 需主密码）。解密正确性由两点托底：同一批文件在 v1.0.3 已由手工导入逐条解密核对 7/7（密码与源一致）；导出密码若错，`bw import` 本身会失败，不会静默成功。

### 跨容器备份锁（v1.0.3 失败项，本版修好）：通过

- 两个 CLI 备份并行（两个容器，同一数据目录），第二个在第一个启动 15 秒后启动：**第二个退出码 1，约 1 秒即失败**，`错误: 已有备份任务正在执行，请稍候`（即 `E_BUSY`）；第一个正常完成，退出码 0，65,324 ms，心跳 commit `0fdcb6a`。v1.0.3 同场景下第二个完整跑完、第一个在 `bw list organizations` 处失败——本轮两个容器互不干扰。
- 附带发现与修复：Alpine 镜像里的 `flock` 是 **BusyBox** 版本，没有 `--version` 选项——初版的可用性检查（`flock --version`）在镜像内会返回非零，导致锁静默回退到 pid 锁，修复等于没生效。已改成**功能探测**：用实际要用的调用方式（`flock -n -x <fd>`）在临时文件上试锁一次。BusyBox 的 fd 形式已实测与 util-linux 语义一致：持有时竞争者退出 1，fd 关闭后竞争者退出 0。
- 容器内测试（挂载 `tests/`，Alpine + BusyBox flock 真实环境）：`tests/runlock.test.js` **6/6**，`tests/restore-orgforfile.test.js` **8/8**。同容器内行为不变（pid 回退路径保留，仅无 `flock` 的系统走它）。

### 工作树不同步远端（v1.0.3 附带发现，本版修好）：通过

- 外部推送：另起一个 clone，删掉最旧一代（`193528` 的 3 个文件），提交 `501487e` 并推送到 bare 仓库。
- 随后一次 v1.0.4 CLI 备份（心跳，无变化，commit `18c622c`，49,369 ms，退出码 0）：新提交的树里只有 `194050` 与 `195256` 两代文件，**全树 grep 不到任何 `193528` 引用**，工作树 on disk 同样只剩两代。v1.0.3 同场景下 manifest 仍列已删除的旧文件名并在陈旧树上提交——本轮已修好。
- 同步的两道防线未触发本轮场景（本地 clone 干净、无未推送提交），其行为由单元测试覆盖。

### compose 干净首次启动 + 新 UI 实测：通过

- `docker-compose.yml` 原样复制到新目录（v1.0.4 树），空 `./data`、空 `./secrets`，`docker compose up -d --build`：容器 `Up (healthy)`；`/healthz` 返回 `{"status":"ok","version":"1.0.4","uptime":8,"running":false,"dryRun":false}`；无重启循环。
- 新 UI 已实际serve：`/login` 与 `/setup` 均引用 `skin-modern.css` 与 `theme.js`；`assets/skin-modern.css`、`theme.js`、`app.css`、`app.js` 均返回 200。附注：首次 curl 用了错路径（`/` 未登录返回 302、`/login.html` 是 404），正确路径是 `/login` 与 `/setup`。

### 心跳保留复核：通过

- 并发测试的 A 备份与工作树同步测试的备份均为心跳（无变化）：commit `0fdcb6a` 与 `18c622c`，均为 `heartbeat · no change`，0 次删除；保留 keep=2 + 1 小时保护下，6 个文件（两代）完好，`last-run.json` 正常更新。

### 测试结果

- 本地（Node v24.22.1）：`npm test` **100/100 通过**（约 63 秒；最终树：90 项 v1.0.3 + 8 项 orgForFile + 2 项 flock 跨进程新增）。
- 容器内（1.0.4 镜像，node 22.23.5，OCI2）：`tests/runlock.test.js` 6/6、`tests/restore-orgforfile.test.js` 8/8。
- 本地树与 OCI2 上构建镜像的树哈希一致（`79df4490…`），E2E 镜像确由最终树构建。
- 换行符复查：全树无 CR（`grep -r $'\r'` 零命中）；`scripts/*.sh` 与 `src/cli.js` 均为 755。

### 仍未验证 / 已知限制

- 本轮 E2E 用的是本地 bare 仓库（`file://`）代替 GitHub：推送/拉取/提交路径相同，但未实测对 github.com 的 HTTPS 推送（含 token 认证头路径）。
- 附件备份默认关闭，本轮未验证附件开启时的端到端（v1.0.2 只验证了 dry-run 路径与归档结构）。
- Windows 下的全量测试未在本机跑过（CI 覆盖 Linux + Windows；`restore-import` 测试在 Windows 下跳过，因 fake bw 是 shebang 脚本）。
- 恢复到不存在的组织：只看过代码路径（`E_IMPORT_ORG` 明确报错），未端到端实测。
- 真实 Bitwarden 云端未验证（只测了 Vaultwarden 1.37.5）。
- 恢复后条目名与密码未用 `bw list items` 重读（目标主密码不在手边，见上）；解密正确性由 v1.0.3 手工导入的 7/7 核对与 `bw import` 自身的失败语义托底。
- F5（HTTP 前缀绕过）与 F7（后台改 `bw.cliPath`）本轮未重跑——两处代码 v1.0.4 未动，v1.0.3 已通过。

## v1.0.3 — 2026-11-28（OCI2 实测）

### 环境

| 项目 | 版本 / 说明 |
| --- | --- |
| 测试机 | Oracle Cloud 免费实例 OCI2（Phoenix，1 OCPU / 1 GB，Ubuntu 22.04），IP 161.153.50.72 |
| 镜像 | `bitwarden-github-backup:1.0.3`（本仓库 Dockerfile 构建，401 MB；构建仅一条已知 lint 告警 `SecretsUsedInArgOrEnv`，`ENV "BWB_KEY_DIR"`，非敏感值） |
| Node / bw | 镜像内 Node v22.23.5，`@bitwarden/cli` 2026.11.1 |
| Vaultwarden | 测试实例 1.37.5，`https://127.0.0.1:18080/`（自签证书，`NODE_EXTRA_CA_CERTS` 挂载 CA） |
| Git 远端 | 本地 bare 仓库（`file://` URL，代替 GitHub——推送/拉取/提交路径相同） |
| 日期 | 备份运行于 2026-11-27 19:12–19:59 UTC（= 2026-11-28 03:12–03:59 HKT） |

### 测试账号与数据（全是假数据）

- 源账号 `source6@example.com`，目标账号 `target6@example.com`（恢复前为空库）。
- 两边各有两个同名组织：源 `A&B`（`f1fa5383-…`）与 `A B`（`313afd45-…`），目标 `A&B`（`3a93ce08-…`）与 `A B`（`fa721f7b-…`）——两个名字都 slug 成 `A-B`，是故意撞 slug 的 F2 用例；两边组织 ID 不同，恢复按名匹配。
- 源库 7 条：个人 `个人账号 A/B/C`；组织 `A&B` 内 `组织共享-amp-1/2`；组织 `A B` 内 `组织共享-space-1/2`。组织条目归属客户端创建的 collection `TestCollection`（见下「Vaultwarden 1.37.5 的坑」）。
- 保留策略：为让剪枝在一次会话内可观测，`settings.json` 设 `retention: {mode: keep-last-n, keep: 2}`。
- 导出密码 `EXPORT_PASSWORD` 为测试口令；备份用 `bw export --format encrypted_json --password`。

### 备份 → 改一条 → 再备份（F2 备份侧：通过）

| 步骤 | 结果 |
| --- | --- |
| 备份 #1 | 成功，`changed: true`，7 条，指纹 `84e61bf119aec5dd…`；文件：个人库 `vault/vault-20261127-191224.json`（2,889 B）+ 组织库 `vault/vault-org-A-B-313afd45-20261127-191224.json`（2,953 B）与 `vault/vault-org-A-B-f1fa5383-20261127-191224.json`（3,189 B）；commit `974b8e7c6815586925b44d02ac72f1e9c099d83a`。两个组织文件并存——同 slug `A-B`、不同 idfrag（`313afd45` / `f1fa5383`），没有覆盖。 |
| 改一条 | `个人账号 A` 的密码经 `bw edit item` 由 `V103Pass-aaaa-1111` 改为 `ChangedPass-2026-11-27-A`。 |
| 备份 #2 | 成功，`changed: true`，7 条，指纹变为 `b95f951d2e75d628…`；两个组织指纹未变（`A B: fc624751…`、`A&B: a341664b…`），组织库文件字节数不变；个人库文件 2,889 → 3,081 B；commit `bedc3cdffd1a44cb663cac2657faef990ff73c53`。 |
| `last-run.json` | `files` 为全量 3 文件清单（含两个组织库），`organizations` 含两个组织——F4 的 manifest 性质已具备。 |

### 恢复导入（整组，`restore --import`）：失败——发现 F2 恢复侧的真问题

`node src/cli.js restore --import`（不带 `--file`，导入最新一组），目标账号事前为空：

- 3 个文件全部拉取并校验通过（解密后字节数与备份一致：3,189 / 2,953 / 3,081 B）。
- 第一个组织文件（`f1fa5383` → 目标组织 `A&B`）导入成功，2 条到位。
- 第二个组织文件（`313afd45` → 目标组织 `A B`）被非空保护拒绝：`E_TARGET_NOT_EMPTY`，「目标账号的组织里已有 2 条条目，导入会产生重复」。个人库文件随后没有执行。
- 事后核对目标账号：只有 `A&B` 2 条；`A B` 0 条，个人库 0 条。

**根因（已对代码核实）**：`pull()` 把拉取的文件写成 `<时间戳>-<原文件名>`（如 `20261127191843-vault-org-A-B-f1fa5383-….json`）；`orgForFile()` 用 `path.basename(file)` 与 manifest 里的 basename 比对——带时间戳前缀的拉取文件名永远对不上，manifest 路径实际是死代码，一定落到文件名回退；回退只取 slug，`parseOrgFileName` 明明解析出了 idfrag，`orgForFile` 却把它丢了；`resolveTargetOrgId` 只按 slug 匹配，两个撞 slug 的组织都命中 `bw list organizations` 的第一个。`orgForFile` 没有任何单元测试（`tests/` 里 0 命中），所以 F2 的恢复侧从未被覆盖。
**后果**：默认保护下是响亮的失败（无数据丢失）；若设了 `BWB_IMPORT_ALLOW_NONEMPTY=1`，两个组织库的条目会静默合并进同一个目标组织（放错位置）。
**数据本身没问题**：把目标账号清空后，用 `bw import bitwardenpasswordprotected --organizationid <明确的组织 ID>` 逐个导入 3 个拉取文件，逐条解密核对 7/7 正确（个人 A = `ChangedPass-2026-11-27-A`，B、C 正确；amp-1/2 在 `A&B`，space-1/2 在 `A B`）。导出与解密正确，缺陷只在 CLI 的组织解析。

### 保留策略（F1）：通过

- 备份 #3（改 `个人账号 B` 密码后）：每库 3 个文件，keep=2，**0 次删除**——1 小时保护生效：文件虽超 keep、但都不到 1 小时，全被保护。commit `711176d`。
- 为验证真正的剪枝，把本地 clone 里 T1/T2 两代文件名改回 2–3 小时前（`161224` / `171633`），T3 也改回 2 小时前（`173115`）；备份 #5（改 `个人账号 C` 密码后）删除了恰好 9 个文件——每库最旧的 3 个（`173115`、`171633`、`161224`），commit `23cff30638ed0de4d789534bc0b8cb7e35690680`；此后每库恰好 2 个文件（`[193528, 194050]`），个人库与两个组织库各自独立计 quota（旧的 pooled 逻辑只会总共留 2 个）。
- 心跳运行（无变化，commit `d27fd48`）：`changed: false`，0 次删除，6 个文件完好；`last-run.json` 的 `files` 仍是全量 6 文件清单——F1 的心跳情形与 F4 的 manifest 均成立。

### compose 干净首次启动（F3）：通过

- 仓库自带 `docker-compose.yml` 原样复制到新目录，`docker compose up -d --build`（空 `./data`、`./secrets`，`cap_drop: ALL` + `cap_add: [CHOWN, SETUID, SETGID]` 不变）。
- 容器 `Up (healthy)`；`/healthz` 返回 `{"status":"ok","version":"1.0.3","uptime":66,"running":false,"dryRun":false}`；日志：主密钥已创建（0600）、`secrets.enc` 已初始化、Web 后台监听、定时任务待命；无重启循环、无 EPERM。compose 构建复用了镜像构建缓存；Dockerfile 的 `~` 模糊钉版能正常构建，已由 `:1.0.3` 镜像的完整构建证实。

### restore.sh 从心跳 manifest 恢复组织库（F4）：通过

- 目标账号清空到 0 条后，`scripts/restore.sh file:///remote-v103.git --import`（心跳 commit `d27fd48` 的 manifest）：克隆成功，3 个文件逐个校验通过（加密 JSON 结构完整），manifest 查到组织名——`313afd45` → `A B`、`f1fa5383` → `A&B`——全部导入成功。
- 逐条解密核对 7/7 正确：个人 A = `ChangedPass-2026-11-27-A2`（最新值）、B、C 正确；amp-1/2 在目标 `A&B`（`3a93ce08-…`），space-1/2 在目标 `A B`（`fa721f7b-…`）。restore.sh 的 manifest 路径（仓库内原文件名，无时间戳前缀）能正确区分撞 slug 的组织，与 CLI 形成对照。
- 附注：测试用 bare 仓库的 HEAD 需先指到 main（`git symbolic-ref HEAD refs/heads/main`），因为 `git init --bare` 默认 HEAD 是 master（空分支）；真实 GitHub 远端 HEAD 本来就指默认分支。另外不要把树 mount 到 `/app` 上跑 restore.sh——解包后的脚本没有 +x 位，entrypoint 会起不来；本轮用的是镜像内置的 `/app`。

### 明文 HTTP 前缀绕过（F5）：通过

- `GITHUB_REPO=http://localhost.evil.example/x.git` → `E_INSECURE_REMOTE`「仓库地址必须是 https://（明文 HTTP 会把 token 和备份暴露在传输链路上）」，stage `init`，12 ms。
- `GITHUB_REPO=http://127.0.0.1.nip.io/x.git` → 同样 `E_INSECURE_REMOTE`，10 ms。
- `GITHUB_REPO=http://localhost:3000/x.git`（精确 localhost）→ **通过校验**，跑完导出后只在 git 连接处失败（`E_GIT_PUSH`，「Failed to connect to localhost:3000」）。证明白名单是精确 hostname 比对，不是 blanket 拒绝 http。
- 附带影响（已清理）：`localhost:3000` 那次运行在本地 clone 留了一个未推送提交、改了 clone 的 origin、staging 里留了导出文件；已把 clone `reset --hard` 回 `origin/main`（`d27fd48`）并恢复 origin，`state.json` 的 `repoUrl` 从未被污染（一直是 `file:///remote-v103.git`）。它留下的 staging 文件随后被一次心跳运行当作「retried files」提交（见 F6 附注，属设计行为）。

### 并发备份互斥（F6）：失败——跨容器锁不住

- 两个 CLI 备份并行（两个容器，同一数据目录）：第二个**没有报 `E_BUSY`**，完整跑完（164,725 ms，成功，心跳 commit `bb0a931`）。第一个在 `bw list organizations` 处失败：`E_BW_EXPORT`「`bw list organizations` 返回的内容不是合法 JSON」（stage `list-organizations`）——两个进程共用 bw CLI 家目录（`/var/data/home`），并发的 bw 调用互相干扰了输出；随后它还写了一个 FAILED 心跳的 `last-run.json`（commit `ccc43b8`）。锁文件事后已清除；远端 HEAD 是成功心跳（`bb0a931`），manifest 与仓库一致（9 个文件 = 3 代，与仓库实际文件相符）。
- **根因（已对代码核实）**：锁文件记录持有者 pid，`pidAlive` 用 `process.kill(pid, 0)` 判断。跨容器时 pid 命名空间不同，第一个容器的 pid（本轮是 `pid=7`）在第二个容器里根本不存在（ESRCH），锁被当作「持有者已死」的陈旧锁回收，第二个备份直接继续。同一容器内（CLI 对内置调度器）pid 检查有效；跨容器无效。建议修复：对锁文件用 `flock(2)`（持有者 fd 关闭即释放，与 pid 命名空间无关），替代或补充 pid 检查。
- 附注：心跳运行会把上次失败运行留在 staging 的导出文件当作「retried files」一并提交（`bb0a931` 带上了 `localhost:3000` 那次的 `195256` 三个文件）。`copyStagingToRepo` 本来就复制全部 staging 文件，`retriedFiles` 也是上报字段——这是设计的重试路径，不是缺陷；只是「heartbeat · no change」的提交里会带有重试文件。

### 后台改 `bw.cliPath`（F7）：通过

- 专用服务器容器（`BW_CLI_PATH=/usr/local/bin/bw`，管理员密码走环境变量），`127.0.0.1:18081`，`/healthz` 版本 1.0.3。
- 登录成功；`GET /api/settings`（改前）：`bw.cliPath` = `/usr/local/bin/bw`。
- `PUT /api/settings {"settings":{"bw":{"cliPath":"/tmp/evil-bw"}}}` → 200，返回的 `bw.cliPath` 仍是 `/usr/local/bin/bw`。
- `GET /api/settings`（改后）：`bw.cliPath` = `/usr/local/bin/bw`，未变。
- 落盘的 `settings.json` 里 `"bw": {"serverUrl": ""}`——根本没有 `cliPath` 键（`mergeDeep` 丢弃未知键；`resolve()` 每次都从环境变量取值）。

### 本轮 E2E 发现的另外两个问题（不在 F1–F9 内）

1. **CLI 恢复的组织解析（F2 恢复侧，见上）**：`orgForFile` 的 manifest 路径对拉取文件永远失效，回退丢 idfrag，撞 slug 的组织恢复不到正确位置。需 v1.0.4 修。
2. **备份不同步本地 clone 到远端最新状态**：`ensureRepo` 对已有仓库只 `fetch`，不把工作树 reset 到 `origin/main`；冲突靠 push 时 `pull --rebase` 解决。本轮一次外部推送（为保留测试做的改名提交 `859c27f`）没进下次备份的保留/manifest 计算：备份 #4 在陈旧树上提交（`7eb362c`，只存在于备份日志，远端无此提交），manifest 列的是改名前的旧文件名（`191224`/`191633`，仓库里已不存在），rebase 改写成 `78da0d3` 后陈旧 manifest 被带上远端，直到下次运行才重新生成。单写者正常流程不受影响，但任何一次 rebase 后 manifest 都可能 stale。

### Vaultwarden 1.37.5 的坑（测试服务端行为，不是本程序的问题）

- 服务端创建的 `Default` collection（建组织时 `collectionName` 产生）不可解密（`[error: cannot decrypt]`）：服务端从不持有组织密钥明文，无法加密 collection 名。collection 必须用 `bw create org-collection` 建（已验证：新建的 `TestCollection` 解密正常，组织密钥加密本身正确）。
- 测试账号注册时 KDF 填 100000，但 bw CLI 首次密码登录时把账号 KDF 自动升到 600000（低于客户端推荐最小值会升级）；之后用 100000 派生的 hash 调 identity 接口会被拒（「Username or password is incorrect」），CLI 本身透明处理。早期 identity 调用的失败源于此，不是程序问题。
- Node 脚本里 `bw unlock` 刚 `bw login` 成功后偶尔报「You are not logged in」（原因未明），shell 里的 bw 步骤从未出现——bw 操作优先用 shell。

### 测试结果

- 本地（Node v24.22.1）：`npm test` **90/90 通过**（约 58 秒；最终树，2026-11-28 重跑）。
- 容器内未重跑全量测试（镜像本身不含 tests；v1.0.2 时容器内 73/73 已验证过同一机制）。

### 仍未验证 / 已知限制

- 本轮 E2E 用的是本地 bare 仓库（`file://`）代替 GitHub：推送/拉取/提交路径相同，但未实测对 github.com 的 HTTPS 推送（含 token 认证头路径）。
- 附件备份默认关闭，本轮未验证附件开启时的端到端（v1.0.2 只验证了 dry-run 路径与归档结构）。
- Windows 下的全量测试未在本机跑过（CI 覆盖 Linux + Windows；`restore-import` 测试在 Windows 下跳过，因 fake bw 是 shebang 脚本）。
- 恢复到不存在的组织：只看过代码路径（`E_IMPORT_ORG` 明确报错），未端到端实测。
- 真实 Bitwarden 云端未验证（只测了 Vaultwarden 1.37.5）。
- 本轮新发现的两处问题（CLI 恢复的撞 slug 组织解析、跨容器备份锁）需 v1.0.4 整改并重新实测；`restore --import` 对两个不撞 slug 的组织整组恢复，本轮未单独重跑（v1.0.2 以单个组织验证过同一路径，内容正确性由手工导入与 restore.sh 覆盖）。

## v1.0.2 — 2026-11-27

## 环境

| 项目 | 版本 / 说明 |
| --- | --- |
| 测试机 | Oracle Cloud 免费实例 OCI2（Phoenix，1 OCPU / 1 GB，Ubuntu 22.04），IP 161.153.50.72 |
| 镜像 | `bitwarden-github-backup:1.0.2`（本仓库 Dockerfile 构建，401 MB） |
| Node / bw | Node v22.23.5，`@bitwarden/cli` 2026.11.1（Dockerfile 已 pin） |
| Vaultwarden | 测试实例 1.37.5，Web-Vault 2026.10.1，`https://127.0.0.1:18080/`（自签证书，`NODE_EXTRA_CA_CERTS` 挂载 CA） |
| Git 远端 | 本地 bare 仓库（`file://` URL，代替 GitHub——推送/拉取路径相同） |
| 日期 | 2026-11-27（UTC） |

## 测试账号与数据（全是假数据）

- 源账号 `source5@example.com`，目标账号 `target5@example.com`（空库）。
- 两边各有一个同名组织 `E2E组织`（源组织 ID `4a6b495e-…`，目标组织 ID `d2ed524b-…`，两边 ID 不同，恢复按名匹配）。
- 源库 5 条：个人 `个人账号 1/2/3`（`user1/pw1` 等），组织 `组织共享 1/2`（`orguser1/orgpw1` 等），组织条目归属源组织的 Default collection。
- 导出密码 `EXPORT_PASSWORD` 为测试口令；备份用 `bw export --format encrypted_json --password`。

## 备份 → 改一条 → 再备份

| 步骤 | 结果 |
| --- | --- |
| 备份 #1 | 成功，`changed: true`，5 条。文件：`vault/vault-20261127-144633.json`（2,549 B，个人库）+ `vault/vault-org-E2E组织-20261127-144633.json`（2,165 B，组织库，2 条）；commit `d68748e`，已推送；`last-run.json` 记录 `files`、`organizations`、`coverage{personalVault: true, organizations: [E2E组织/2条], attachments: "not-backed-up"}`。 |
| 改一条 | `个人账号 1` 的密码经 `bw edit item` 由 `pw1` 改为 `pw1-changed`。 |
| 备份 #2 | 成功，`changed: true`，5 条；个人库文件 2,549 → 2,697 B，组织库文件不变（2,165 B，组织指纹未变）；commit `8cb951a`，已推送。 |
| 备份 #3 | 给组织条目补上 collection 归属后重跑（见下「组织条目与 collection」）：`changed: true`，组织库文件 2,165 → 2,313 B（导出的 `collectionIds` 从 `[]` 变为源 Default collection）；commit `fe75c2a`，已推送。 |

## 恢复导入（整组）

`node src/cli.js restore --import`（不带 `--file`，导入最新一组），目标账号事前为空：

- 两文件均导入成功：`Imported …vault-org-E2E组织-20261127-150055.json` 与 `Imported …vault-20261127-150055.json`，退出码 0。
- 事后核对目标账号（`bw sync` 后逐条 `bw get item` 解密核对），共 5 条，内容与源一致：
  - `个人账号 1`：`user1 / pw1-changed`（改过的密码也过来了）
  - `个人账号 2`：`user2 / pw2`；`个人账号 3`：`user3 / pw3`
  - `组织共享 1`：目标组织 `d2ed524b-…`，`orguser1 / orgpw1`，已归属目标组织的一个 collection
  - `组织共享 2`：目标组织 `d2ed524b-…`，`orguser2 / orgpw2`，同上

## 本轮 E2E 发现并修复的三个问题

1. **非空保护按全部条目计数**：整组恢复时组织库先导入成功，个人库随后一定被挡（「目标账号已有 2 条条目」）。已改为按库分别计数（个人库文件只数个人条目，组织库文件只数该组织条目）。见 `src/core/restore.js`。
2. **`bw lock` 使 session 失效**：`importVault` 每导完一个文件就 `bw lock` 一次，而 `bw lock` 后同一 session 再用会被要求重新输入主密码；标准输入关闭时 `bw import` 静默退出 0、一个条目也没导入，看起来却像成功（服务端日志证实：第一次整组恢复只收到组织导入请求，个人导入从未发出）。已改为全部文件导完才锁一次（`lockImportSession`）；会话失效时直接报 `E_IMPORT_SESSION`，不再静默放行。
3. **`ensureClone` 漏了 `await`**：`src/cli.js:74` 与 `pull()` 里 `ensureClone` 都是 fire-and-forget，`ls-tree` 与 `git init` 竞态，全新数据目录下时而报「not a git repository」、时而报「invalid object name origin/main」。现全部 await，拉取改为逐个顺序执行。

以上三项各有回归测试（`tests/restore-import.test.js`，4 项），本地与容器内均通过。

## 组织条目与 collection（Vaultwarden 1.37.5 的两个坑）

- `POST/PUT /api/ciphers` 的 `CipherData` 结构里根本没有 `collectionIds` 字段（已对 1.37.5 源码核实），经 `bw create/edit item` 或直接调 API 建的组织条目都不会进 collection，导出时 `collectionIds: []`。正确做法是调专用接口 `PUT /api/ciphers/<id>/collections`。
- 未归属 collection 的组织条目导出后，`bw import --organizationid` 会以「File contains unassigned items」拒绝。组织条目归属 collection 后，跨组织导入正常：`bw import` 会在目标组织里新建同名 collection 并把条目放进去（本轮实测：目标组织里新建了一个 collection，条目已归属）。

## `bw export` 是否支持 `--passwordenv`（报告 2 P1-5）

已在 1.0.2 镜像内实测（`bw export --help`，@bitwarden/cli 2026.11.1）：

```
Usage: bw export [options]
Options:
  --output <output>                  Output directory or filename.
  --format <format>                  Export file format.
  --password [password]              Use password to encrypt instead of your
                                     Bitwarden account encryption key. Only
                                     applies to the encrypted_json format.
  --organizationid <organizationid>  Organization id for an organization.
```

export **没有** `--passwordenv`。`bw import --help` 则同时有 `--organizationid` 与
`--passwordenv`。因此导出密码进 argv 仍是 CLI 本身的限制（见 `docs/SECURITY.md`），
不是本程序能改走环境变量的。

## Docker 构建与干净首次启动

- 构建：`docker build -t bitwarden-github-backup:1.0.2 .` 成功，401 MB；仅一条 lint 告警（`SecretsUsedInArgOrEnv`，`ENV "BWB_KEY_DIR"`，非敏感值，不是错误）。
- v1.0.1 镜像 + 全新空 bind mount（`/var/data`、`/var/key`）**复现失败**：容器反复重启（`Restarting (1)`），日志 `EACCES: mkdir /var/data/staging`，`/healthz` 无响应——报告 1 P1-2 的静态推导属实。
- 1.0.2 镜像 + 同样全新空 bind mount：首次启动成功，状态 `Up (healthy)`，`/healthz` 返回 `{"status":"ok","version":"1.0.2","uptime":…,"running":false,"dryRun":false}`，日志显示主密钥已创建、等待配置。
- 附带发现：v1.0.1 的 zip 解包后所有目录是 770，`bwb` 用户（uid 10001）无法进入 `/app/src/lib/`，连 `docker run -u root` 也会因 entrypoint 降权而失败；1.0.2 已在 Dockerfile 里加 `chmod -R a+rX /app` 并在本地把目录统一为 755、文件 644。

## 测试结果

- 本地（Node v24.22.1）：`npm test` **73/73 通过**（约 59 秒）。
- 容器内（1.0.2 镜像，node 22.23.5，OCI2）：挂载 `tests/` 后 `npm test` **73/73 通过**（镜像本身不含 tests，Dockerfile 只 COPY 运行时文件；`package.json` 的 `files` 含 tests，是给 npm 包用的）。
- 换行符复查：全树无 CR（`grep -r $'\r'` 零命中）；`.gitattributes` 已覆盖 `*.sh`、`*.js` 等；`scripts/*.sh` 与 `src/cli.js` 均为 755。

## 仍未验证 / 已知限制

- 本轮 E2E 用的是本地 bare 仓库（`file://`）代替 GitHub：推送/拉取/提交路径相同，但未实测对 github.com 的 HTTPS 推送（含 token 认证头路径）。
- 组织恢复只验证了「目标组织已有同名组织且条目有 collection」的情形；目标组织不存在时程序会明确报错（未实测该报错分支的端到端表现，只看过代码路径）。
- Vaultwarden 1.37.5 的组织条目创建路径（`bw create item` 422、collection 归属要走专用接口）是测试服务端的行为，不是本程序的问题；真实 Bitwarden 云端未验证。
- `bw import` 在 session 失效时静默退出 0 的行为是 bw CLI 2026.11.1 自身的怪象，本程序只能做到「事前校验会话、失效时大声报错」，改不了 CLI。
- 附件备份默认关闭，本轮未验证附件开启时的端到端（只验证了 dry-run 路径与归档结构）。
- Windows 下的全量测试未在本机跑过（CI 覆盖 Linux + Windows；`restore-import` 测试在 Windows 下跳过，因 fake bw 是 shebang 脚本）。
