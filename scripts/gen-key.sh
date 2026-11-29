#!/bin/sh
# Generate the master key that encrypts secrets.enc.
#
#   ./scripts/gen-key.sh [key-dir]
#
# Default directory is ./secrets (mounted to /var/key in docker-compose).
# The key is 32 random bytes, base64 encoded, chmod 600.
set -eu

KEY_DIR="${1:-./secrets}"
FILE="$KEY_DIR/master.key"

mkdir -p "$KEY_DIR"
chmod 700 "$KEY_DIR" 2>/dev/null || true

if [ -e "$FILE" ]; then
  echo "已存在主密钥：$FILE" >&2
  echo "如需轮换，请先确认所有旧数据已解密/迁移，否则旧凭据将无法解开。" >&2
  exit 1
fi

if command -v openssl >/dev/null 2>&1; then
  openssl rand -base64 32 | tr -d '\n' > "$FILE"
else
  head -c 32 /dev/urandom | base64 | tr -d '\n' > "$FILE"
fi
printf '\n' >> "$FILE"
chmod 600 "$FILE"

echo "已生成：$FILE"
echo
echo "系统用户还要执行："
echo "  sudo chown 10001:10001 $FILE   # 容器内运行用户的 uid/gid"
echo
echo "如果改用 Docker secrets / systemd LoadCredential，可以不挂载目录，"
echo "而是把内容通过 BWB_MASTER_KEY（base64）或 BWB_MASTER_KEY_FILE 传给服务。"
echo
echo "重要：这个文件丢了，secrets.enc 里保存的密码就再也解不开了。请单独备份它。"
