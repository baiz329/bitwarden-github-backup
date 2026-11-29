#!/bin/sh
# Run one backup without Docker.
# Requires: node >= 20.11, git, bw (Bitwarden CLI) in PATH.
set -eu

cd "$(dirname "$0")/.."

if [ "${1:-}" = "--docker" ]; then
  shift
  exec docker compose exec -T bitwarden-github-backup node src/cli.js backup "$@"
fi

if ! command -v node >/dev/null 2>&1; then
  echo "找不到 node，请先安装 Node.js 20.11+" >&2
  exit 1
fi

exec node src/cli.js backup "$@"
