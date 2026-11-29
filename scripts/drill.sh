#!/bin/sh
# Restore drill: prove the backups on GitHub can actually be opened.
#
#   EXPORT_PASSWORD='...' ./scripts/drill.sh <repo-url>
#
# It clones the repo into ./.drill, picks the newest export, checks the
# encrypted structure, decrypts the matching attachment archive and prints a
# checklist. It never talks to your vault and never writes plaintext vault data.
set -eu

cd "$(dirname "$0")/.."

REPO_URL="${1:-}"
if [ -z "$REPO_URL" ]; then
  echo "用法: EXPORT_PASSWORD='...' ./scripts/drill.sh <repo-url>" >&2
  exit 2
fi

WORK="${BWB_DRILL_DIR:-./.drill/drill-repo}"
mkdir -p "$(dirname "$WORK")"

if [ -d "$WORK/.git" ]; then
  git -C "$WORK" pull --ff-only
else
  git clone "$REPO_URL" "$WORK"
fi

echo "== 最新备份（同一次运行的所有库：个人库 + 各组织库） =="
LATEST_STAMP=$(ls -1 "$WORK"/vault/*.json | sed -E 's/.*-([0-9]{8}-[0-9]{6})\.json$/\1/' | sort -r | head -n 1)
if [ -z "$LATEST_STAMP" ]; then
  echo "仓库里没有 vault/*.json" >&2
  exit 1
fi
for f in "$WORK"/vault/*-"$LATEST_STAMP".json; do
  echo "-- $f"
  node src/cli.js verify "$f"
done

echo
echo "== 附件 =="
ATT=$(ls -1t "$WORK"/vault/attachments/*.tar.gz.enc 2>/dev/null | head -n 1 || true)
if [ -z "$ATT" ]; then
  echo "没有附件归档（可能未启用附件备份）"
elif [ -z "${EXPORT_PASSWORD:-}" ]; then
  echo "跳过解密：未设置 EXPORT_PASSWORD"
else
  OUT="./.drill/attachments-drill.tar.gz"
  node src/cli.js decrypt-attachments "$ATT" "$OUT"
  echo "内容预览："
  tar -tzf "$OUT" | head -n 20
fi

echo
echo "== last-run.json =="
cat "$WORK/last-run.json" 2>/dev/null || echo "缺失"

echo
echo "== 覆盖范围 =="
node -e "const fs=require('fs');const p=process.argv[1];try{const r=JSON.parse(fs.readFileSync(p,'utf8'));console.log('个人库：已备份');console.log('组织库：'+((r.organizations||[]).length?r.organizations.map(o=>(o.name||o.id)+' '+o.itemCount+' 条').join('、'):'无'));console.log('附件：'+(r.coverage&&r.coverage.attachments==='included'?'已备份':'未备份'));}catch(e){console.log('last-run.json 缺失或损坏');}" "$WORK/last-run.json"

echo
echo "== 演练清单 =="
echo "[ ] 上面的 last-run.json 时间是否是最近一次运行？"
echo "[ ] 在空的测试账号里 bw import bitwardenpasswordprotected 后，条目数量和分类是否正确？"
echo "[ ] 组织库文件是否也导入到目标账号的同名组织、条目是否正确？"
echo "[ ] 附件解压后能否正常打开？"
echo "[ ] 导出密码是否保存在密码库之外、且与主密码不同？"
echo
echo "提示：导出不含回收站和密码历史，这是官方 CLI 的限制。"
