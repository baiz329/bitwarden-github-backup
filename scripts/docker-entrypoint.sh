#!/bin/sh
# Docker entrypoint (runs as root): fix ownership of bind-mounted volumes,
# then drop privileges and run the app as bwb.
#
# Why: Docker creates a fresh host directory for a bind mount as root. The
# app runs as uid 10001 (bwb) and could not write /var/data or /var/key, so a
# clean `docker compose up` died in a restart loop on first start. Chowning
# here once at boot keeps the bind mounts visible (the master-key file stays
# on the host) while making them writable for bwb.
set -eu

if [ "$(id -u)" = "0" ]; then
  for d in /var/data /var/key; do
    if [ -d "$d" ]; then
      chown -R bwb:bwb "$d" 2>/dev/null || true
      chmod 700 "$d" 2>/dev/null || true
    fi
  done
  exec su-exec bwb:bwb "$@"
fi

exec "$@"
