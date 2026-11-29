#!/bin/sh
# Verify the newest local backup file (no vault access needed).
#
#   ./scripts/verify-backup.sh [文件]
set -eu

cd "$(dirname "$0")/.."

FILE="${1:-}"
if [ -z "$FILE" ]; then
  FILE=$(ls -1t data/repo/vault/*.json 2>/dev/null | head -n 1 || true)
fi

if [ -z "$FILE" ] || [ ! -f "$FILE" ]; then
  echo "没有找到备份文件。请先跑一次备份，或手动传入路径。" >&2
  exit 1
fi

echo "校验：$FILE"
node src/cli.js verify "$FILE"
