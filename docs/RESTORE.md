# 恢复与演练

备份不做恢复演练，等于没有备份。本文给出从 GitHub 恢复的完整步骤，以及一个可重复执行的演练脚本。

## 前提

- 手上有一份 `EXPORT_PASSWORD`（导出加密口令），它**不在**仓库里。
- 有一个**空的** Bitwarden / Vaultwarden 账号。往在用的库里导入会产生重复条目。

> 加密导出必须用 `bitwardenpasswordprotected` 格式导入，并显式提供导出密码。
> 用 `bitwardenjson` 导入加密文件会失败，这是最常见的恢复事故。

## 方式一：本程序内置命令（推荐）

`restore` 会克隆/更新本地仓库副本，用 `git` 取回指定版本，先校验结构（必须是
`encrypted: true` 且带 `ct` 或 `data` 字段——真实的口令保护导出用 `ct`），再以 `0600` 写到恢复目录。

```bash
# 列出仓库里的所有备份版本（以及每个文件的最近几次 git 提交）
node src/cli.js restore --list

# 拉取最新版本到 data/restore（只写加密文件，绝不写明文）
node src/cli.js restore

# 拉取指定文件 / 指定提交
node src/cli.js restore --file vault/vault-20261127-030000.json
node src/cli.js restore --file vault/vault-20261127-030000.json --ref 4f2c1ab

# 拉取并导入一个独立的目标账号（用于演练）
# 目标账号必须是空的，并且用独立的 bw 配置目录登录，绝不能复用备份源账号
export BWB_IMPORT_HOME=/tmp/bw-target
HOME=$BWB_IMPORT_HOME bw login && HOME=$BWB_IMPORT_HOME bw unlock
export BWB_IMPORT_SESSION='<上一步 unlock 返回的会话>'
node src/cli.js restore --import
```

`--import` 不带 `--file` 时导入**最新一组**：个人库文件 + 每个组织库的最新文件。
组织库文件会导进目标账号的**同名组织**（按 `last-run.json` 里的组织名匹配；目标账号
没有同名组织会明确报错，请先在目标账号创建同名组织）。带 `--file` 时只导入那一个文件。

非空保护按库分别计数：个人库文件只看目标账号的个人条目，组织库文件只看目标账号
该组织的条目——目标账号里已有组织条目时，仍可导入个人库文件（反之亦然）。目标
账号的组织条目必须归属到某个 collection，否则 `bw import` 会以
「File contains unassigned items」拒绝：组织条目在源账号里本来就没有 collection
时，恢复前需先在源账号把它放进一个 collection，再备份一次（Vaultwarden 1.37.5
的 `POST/PUT /api/ciphers` 会静默丢掉 `collectionIds`，要用
`PUT /api/ciphers/<id>/collections` 单独指定）。

`--import` **不会**使用后台保存的密码库账号，只接受 `BWB_IMPORT_HOME` +
`BWB_IMPORT_SESSION` 指向的独立目标账号。这是刻意的：把备份导回来源账号会产生大量重复
条目，是恢复流程里最危险的误操作。整组导入全部完成后才锁定目标 vault 一次；
会话失效时会明确报错（`E_IMPORT_SESSION`），不会静默跳过。

## 组织库恢复（手工）

组织库的备份文件形如 `vault-org-<组织名>-<时间戳>.json`，导入时要加 `--organizationid`，
值是**目标账号里同名组织的 ID**（不是源账号的组织 ID，两边不一样）：

```bash
# 目标账号里的组织列表
HOME=/tmp/bw-target BW_SESSION='<会话>' bw list organizations
# 导入组织库文件
HOME=/tmp/bw-target BW_SESSION='<会话>' BW_EXPORT_PASSWORD='<导出口令>' \
  bw import bitwardenpasswordprotected vault/vault-org-xxx-20261127-030000.json \
  --passwordenv BW_EXPORT_PASSWORD --organizationid <目标组织 ID>
```

## 方式二：手工用 bw 导入

```bash
# 1. 取回仓库
git clone https://github.com/you/vault-backup.git
cd vault-backup

# 2. 挑一个版本
ls -lt vault/*.json | head

# 3. 导入空账号（关键是 bitwardenpasswordprotected + 导出密码）
bw login
BW_EXPORT_PASSWORD="$EXPORT_PASSWORD" bw import bitwardenpasswordprotected ./vault/vault-20261127-030000.json --passwordenv BW_EXPORT_PASSWORD

# 4. 核对
bw sync
bw list items | head
```

> 导出密码通过 `--passwordenv` 走环境变量，不会出现在 shell 历史和进程列表里
>（`bw export` 的 `--password` 没有这个选项，是 CLI 的限制，见 SECURITY.md）。

也可以使用封装脚本：

```bash
./scripts/restore.sh https://github.com/you/vault-backup.git
./scripts/restore.sh https://github.com/you/vault-backup.git vault/vault-20261127-030000.json --import
```

## 方式三：网页下载

后台「版本与恢复」页可以列出本地已有的版本，点「下载」拿到加密 JSON，校验按钮会检查
结构是否完整（`encrypted: true`、存在 `ct` 或 `data` 字段）。

注意：网页只提供**加密文件**，解密仍需要导出密码，这是有意为之。

## 附件

附件单独打包、单独加密，放在 `vault/attachments/` 下，文件名形如
`vault-attachments-20261127-030000.tar.gz.enc`：

```bash
EXPORT_PASSWORD="$EXPORT_PASSWORD" node src/cli.js decrypt-attachments \
  ./vault/attachments/vault-attachments-20261127-030000.tar.gz.enc \
  ./attachments.tar.gz

tar -xzf ./attachments.tar.gz -C ./attachments
```

解开后按文件名前缀（序号）对应到条目，再在 Bitwarden 里手动上传即可——`bw import`
不会带附件。任何一次附件下载失败都会让整次备份失败，不会生成残缺归档。

## 定期演练

```bash
EXPORT_PASSWORD='***' ./scripts/drill.sh https://github.com/you/vault-backup.git
# 或针对已配置的实例，直接跑：
node src/cli.js drill
```

脚本会：

1. 克隆/更新仓库到 `./.drill/drill-repo`；
2. 挑出最新导出并校验结构；
3. 用导出密码解密最新附件归档，列出内容；
4. 打印 `last-run.json`；
5. 输出一份核对清单。

建议每季度跑一次，并把「上次演练时间」记在日历上。真正灾难恢复时，你需要的命令应该
已经烂熟于心。

## 恢复清单

- [ ] `last-run.json` 的时间是我预期的最近一次运行
- [ ] 加密 JSON 结构校验通过
- [ ] 在空账号里导入成功，条目数量、文件夹分类正确
- [ ] 抽查 2–3 条关键条目（密码、TOTP、备注）能正常使用
- [ ] 附件能解压、能打开
- [ ] 导出密码和主密码都在保险库之外有另一份记录

## 常见问题

**导入时报「密码错误 / MAC check failed」**
导出密码不对，或者文件损坏。用 `node src/cli.js verify <file>` 先看结构，再确认口令。
注意区分导出密码和主密码。

**报「unsupported format / invalid file」**
用了 `bitwardenjson` 导入加密文件。改用
`BW_EXPORT_PASSWORD=<导出密码> bw import bitwardenpasswordprotected <file> --passwordenv BW_EXPORT_PASSWORD`。

**导入后条目少了很多**
导出不含回收站和密码历史，这是 `bw CLI` 的限制。组织库条目在各自的组织库文件里
（`vault-org-<组织名>-<时间戳>.json`）；只导个人库文件当然看不到组织条目——请用
`node src/cli.js restore --import`（不带 `--file`）导入最新一组，或按上面「组织库恢复」
手工导入每个组织文件。

**附件在哪**
不在 JSON 里。见上面的「附件」一节。

**想恢复到指定日期**
`node src/cli.js restore --list` 会列出文件名和 git 版本；也可以用
`ls -lt vault/*.json`。保留策略决定你能回溯多久（默认只留最近 30 个版本）。

**仓库被我清空过**
加密文件在 git 历史里还在：

```bash
git log --oneline -- vault/
git checkout <commit> -- vault/vault-20261127-030000.json
```
