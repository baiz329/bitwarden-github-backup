#!/bin/sh
# Restore helper: pull the backup repository down and show what is inside.
#
#   ./scripts/restore.sh <repo-url>                 # 列出所有版本
#   ./scripts/restore.sh <repo-url> <文件> --import # 校验后导入到当前 bw 账号
#   ./scripts/restore.sh <repo-url> --import        # 导入最新一组（个人库 + 各组织库）
#
# Importing into a non-empty vault creates duplicates. Always restore into a
# fresh account first, check the contents, then decide what to migrate.
# Org files import into the target account's org of the same name (looked up
# from last-run.json, matched with `bw list organizations`).
set -eu

cd "$(dirname "$0")/.."

REPO_URL="${1:-}"
FILE_ARG="${2:-}"
DO_IMPORT="no"

for arg in "$@"; do
  [ "$arg" = "--import" ] && DO_IMPORT="yes"
done

if [ -z "$REPO_URL" ]; then
  echo "用法: ./scripts/restore.sh <repo-url> [备份文件] [--import]" >&2
  exit 2
fi

WORK_DIR="${BWB_RESTORE_DIR:-./restore-repo}"
NAME=$(basename "$REPO_URL" .git)

if [ -d "$WORK_DIR/.git" ]; then
  echo "== 更新本地副本 $WORK_DIR =="
  git -C "$WORK_DIR" pull --ff-only
else
  echo "== 克隆 $REPO_URL =="
  git clone "$REPO_URL" "$WORK_DIR"
fi

echo
echo "== 可用版本（新的在前） =="
ls -1t "$WORK_DIR"/vault/*.json 2>/dev/null || {
  echo "仓库里没有 vault/*.json，检查分支和目录结构" >&2
  exit 1
}

# Org name for a backup file, from the last-run.json manifest in the clone.
org_name_for() {
  node -e "const fs=require('fs');const p=process.argv[1];const f=process.argv[2];try{const r=JSON.parse(fs.readFileSync(p,'utf8'));const e=(r.files||[]).find(x=>x.file&&x.file.endsWith('/'+f));const o=e&&(r.organizations||[]).find(y=>y.id===e.organizationId);console.log(o?o.name:'');}catch(e){console.log('');}" "$WORK_DIR/last-run.json" "$(basename "$1")"
}

# Org slug from a backup filename: `<prefix>-org-<slug>[-<idfrag>]-<stamp>.json`
# (v1.0.3 names carry the id fragment; v1.0.2 names do not). Empty when the
# file is not an org export.
org_slug_for() {
  node -e "const n=require('path').basename(process.argv[1]);const m=n.match(/-org-(.+)-[0-9a-f]{8}-\d{8}-\d{6}\.json$/)||n.match(/-org-(.+)-\d{8}-\d{6}\.json$/);console.log(m?m[1]:'');" "$1"
}

# Find a target org by slug (same slug rule as src/lib/format.js orgSlug):
# prints "<id>\t<name>", empty when there is no match.
org_id_by_slug() {
  HOME="$BWB_IMPORT_HOME" BW_SESSION="$BWB_IMPORT_SESSION" bw list organizations | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{try{const slug=process.argv[1];const orgs=JSON.parse(s);const m=orgs.find(o=>{const sl=String(o.name||'').normalize('NFKD').replace(/[^\p{L}\p{N}]+/gu,'-').replace(/^-+|-+$/g,'').slice(0,40)||'org';return sl===slug;});console.log(m?m.id+'\t'+m.name:'');}catch(e){console.log('');}})" "$1"
}

# Import one verified file into the independent target account. Org files go
# to the target org of the same name; personal files go to the personal vault.
import_one() {
  TARGET="$1"
  echo
  echo "== 校验 $TARGET =="
  node src/cli.js verify "$TARGET"

  if ! command -v bw >/dev/null 2>&1; then
    echo "找不到 bw 命令，无法自动导入" >&2
    exit 1
  fi
  if [ -z "${EXPORT_PASSWORD:-}" ]; then
    echo "缺少 EXPORT_PASSWORD（导出加密口令，不是主密码）。" >&2
    echo "用法: EXPORT_PASSWORD='...' ./scripts/restore.sh <repo-url> <file> --import" >&2
    exit 2
  fi
  if [ -z "${BWB_IMPORT_HOME:-}" ] || [ -z "${BWB_IMPORT_SESSION:-}" ]; then
    echo "拒绝导入：必须指定独立的目标账号。" >&2
    echo "把备份导回来源账号会产生大量重复条目。请先：" >&2
    echo "  export BWB_IMPORT_HOME=/tmp/bw-target" >&2
    echo "  HOME=\$BWB_IMPORT_HOME bw login && HOME=\$BWB_IMPORT_HOME bw unlock" >&2
    echo "  export BWB_IMPORT_SESSION='<unlock 返回的会话>'" >&2
    exit 2
  fi

  ORG_ID=""
  case "$(basename "$TARGET")" in
    *-org-*)
      ORG_NAME=$(org_name_for "$TARGET")
      if [ -n "$ORG_NAME" ]; then
        ORG_ID=$(HOME="$BWB_IMPORT_HOME" BW_SESSION="$BWB_IMPORT_SESSION" bw list organizations | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{try{const orgs=JSON.parse(s);const m=orgs.find(o=>o.name===process.argv[1]);console.log(m?m.id:'');}catch(e){console.log('');}})" "$ORG_NAME")
      else
        # Manifest fallback (v1.0.3, F4): manifests written by heartbeat runs
        # before v1.0.3, or any manifest that does not map this file, cannot
        # resolve the org name. Match by the slug in the filename instead —
        # the same fallback `node src/cli.js restore` uses.
        ORG_SLUG=$(org_slug_for "$TARGET")
        if [ -n "$ORG_SLUG" ]; then
          ORG_MATCH=$(org_id_by_slug "$ORG_SLUG")
          ORG_ID=$(printf '%s' "$ORG_MATCH" | cut -f1)
          ORG_NAME=$(printf '%s' "$ORG_MATCH" | cut -f2)
        fi
      fi
      if [ -z "$ORG_ID" ]; then
        echo "组织文件 $(basename "$TARGET") 无法确定目标组织：last-run.json 里没有它的记录，文件名 slug 也匹配不到目标账号的组织" >&2
        exit 1
      fi
      echo "组织文件，将导入目标账号的组织「$ORG_NAME」"
      ;;
  esac

  # 加密导出必须用 bitwardenpasswordprotected；导出密码和会话都走环境变量，不进命令行参数
  if [ -n "$ORG_ID" ]; then
    HOME="$BWB_IMPORT_HOME" BW_SESSION="$BWB_IMPORT_SESSION" BW_EXPORT_PASSWORD="$EXPORT_PASSWORD" bw import bitwardenpasswordprotected "$TARGET" \
      --passwordenv BW_EXPORT_PASSWORD --organizationid "$ORG_ID"
  else
    HOME="$BWB_IMPORT_HOME" BW_SESSION="$BWB_IMPORT_SESSION" BW_EXPORT_PASSWORD="$EXPORT_PASSWORD" bw import bitwardenpasswordprotected "$TARGET" \
      --passwordenv BW_EXPORT_PASSWORD
  fi
  echo "导入完成：$(basename "$TARGET")"
}

if [ -z "$FILE_ARG" ] || [ "$FILE_ARG" = "--import" ]; then
  if [ "$DO_IMPORT" = "yes" ]; then
    # No file given: import the whole newest set (personal first, then orgs).
    echo
    echo "即将把最新一组备份导入独立目标账号（BWB_IMPORT_HOME=$BWB_IMPORT_HOME）。"
    printf "确认目标账号是空的？[y/N] "
    read -r ANSWER
    case "$ANSWER" in
      y|Y) ;;
      *) echo "已取消"; exit 0 ;;
    esac
    HOME="$BWB_IMPORT_HOME" BW_SESSION="$BWB_IMPORT_SESSION" bw sync
    LATEST_STAMP=$(ls -1 "$WORK_DIR"/vault/*.json | sed -E 's/.*-([0-9]{8}-[0-9]{6})\.json$/\1/' | sort -r | head -n 1)
    for f in "$WORK_DIR"/vault/*-"$LATEST_STAMP".json; do
      import_one "$f"
    done
    echo
    echo "全部导入完成。请打开密码库逐项核对，确认无误后再考虑迁移到正式账号。"
    exit 0
  fi
  echo
  echo "选一个文件后重跑，例如："
  LATEST=$(ls -1t "$WORK_DIR"/vault/*.json | head -n 1)
  echo "  ./scripts/restore.sh $REPO_URL ${LATEST#"$WORK_DIR"/}"
  echo "或直接导入最新一组（个人库 + 各组织库）："
  echo "  ./scripts/restore.sh $REPO_URL --import"
  exit 0
fi

TARGET="$WORK_DIR/$FILE_ARG"
[ -f "$TARGET" ] || TARGET="$FILE_ARG"
[ -f "$TARGET" ] || { echo "找不到文件：$FILE_ARG" >&2; exit 1; }

if [ "$DO_IMPORT" = "yes" ]; then
  echo
  echo "即将把备份导入独立目标账号（BWB_IMPORT_HOME=$BWB_IMPORT_HOME）。"
  printf "确认目标账号是空的？[y/N] "
  read -r ANSWER
  case "$ANSWER" in
    y|Y) ;;
    *) echo "已取消"; exit 0 ;;
  esac
  HOME="$BWB_IMPORT_HOME" BW_SESSION="$BWB_IMPORT_SESSION" bw sync
  import_one "$TARGET"
  echo
  echo "导入完成。请打开密码库逐项核对，确认无误后再考虑迁移到正式账号。"
else
  echo
  echo "== 校验 $TARGET =="
  node src/cli.js verify "$TARGET"
  echo
  echo "下一步（在目标机器上，用一个空的 Bitwarden 账号）："
  echo "  HOME=/tmp/bw-target bw login"
  echo "  HOME=/tmp/bw-target BW_SESSION='<unlock 返回的会话>' BW_EXPORT_PASSWORD='<导出口令>' bw import bitwardenpasswordprotected $TARGET --passwordenv BW_EXPORT_PASSWORD"
  case "$(basename "$TARGET")" in
    *-org-*) echo "  这是组织库文件，导入时要加上 --organizationid <目标账号同名组织的 ID>（bw list organizations 可查）" ;;
  esac
fi
