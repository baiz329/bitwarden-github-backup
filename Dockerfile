# ---- build stage: nothing to compile, this project has zero runtime deps ----
# Base image pinned by digest (node 22.23.5 on Alpine 3.22, resolved 2026-11-27).
# Repin deliberately: `docker pull node:22-alpine` then
# `docker images --digests node:22-alpine`.
FROM node:22-alpine@sha256:1314fb30ec37592d5845e5a160d522c0e680972aa534549940b8d73bde88481a

# Pinned for reproducible builds. Newer CLI releases require
# Vaultwarden >= 1.37.4, otherwise `bw export` fails to unlock; override with
# --build-arg BW_CLI_VERSION=... if your server needs an older CLI.
ARG BW_CLI_VERSION=2026.11.1

ENV NODE_ENV=production \
    BWB_DATA_DIR=/var/data \
    BWB_KEY_DIR=/var/key \
    BWB_HOST=127.0.0.1 \
    BWB_PORT=8080 \
    HOME=/var/data/home

# Pinned to major.minor with apk's `~` operator (v1.0.3, F9): exact
# patch releases (git=2.54.1-r0, …) broke the build as soon as Alpine's
# rolling repository moved on. `~` still pins the feature release while
# allowing patch updates. The base image stays pinned by digest below.
RUN apk add --no-cache \
      git~2.54 \
      ca-certificates~20261020 \
      tzdata~2026f \
      tini~0.19 \
      curl~8.23 \
      libsecret~0.21 \
      su-exec~0.3 \
 && apk add --no-cache --virtual .build-deps \
      python3~3.14 \
      make~4.4 \
      g++~15.2 \
 && npm install -g "@bitwarden/cli@${BW_CLI_VERSION}" \
 && npm cache clean --force \
 && apk del .build-deps \
 && rm -rf /root/.npm

WORKDIR /app

COPY package.json ./
COPY src ./src
COPY scripts ./scripts
COPY docs ./docs
COPY README.md README_EN.md LICENSE ./

# a+rX is deliberate: source trees unpacked from a zip can carry 770
# directories, which would lock the bwb user out of its own code at runtime.
RUN addgroup -g 10001 -S bwb \
 && adduser -u 10001 -S bwb -G bwb -h /var/data/home \
 && mkdir -p /var/data /var/key /var/data/home \
 && chown -R bwb:bwb /var/data /var/key \
 && chmod -R a+rX /app \
 && chmod +x scripts/docker-entrypoint.sh scripts/backup.sh scripts/gen-key.sh \
    scripts/verify-backup.sh scripts/drill.sh scripts/restore.sh src/cli.js

# No USER here on purpose: the entrypoint runs as root just long enough to
# chown the bind mounts, then drops to bwb via su-exec.
EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=25s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8080/healthz >/dev/null 2>&1 || exit 1

ENTRYPOINT ["/sbin/tini", "--", "/app/scripts/docker-entrypoint.sh"]
CMD ["node", "src/index.js"]
