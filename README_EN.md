# bitwarden-github-backup

<a href="README.md" style="color:#0969da">🇨🇳 中文</a> · English

> Export your Bitwarden / Vaultwarden vault on a schedule, encrypt it, and push it to your own private GitHub repository as an off-site backup.

[![license](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![docker](https://img.shields.io/badge/docker-compose-2496ED?logo=docker&logoColor=white)](docker-compose.yml)

This is a **second** backup: it protects you when the primary backup and the server die together. It does not replace your existing backup — it puts an encrypted export far away from your server.

---

## What a run does

1. Connect with the official `bw` CLI, log in with an API key, unlock with the master password, sync.
2. Export the vault **in memory**, fingerprint it, compare with the last successful run.
3. Only when something changed: `bw export --format encrypted_json`, then stage the file. If nothing changed, only a tiny `last-run.json` is updated.
4. Copy into the local clone, `git commit`, `git push` to your private repository.
5. Apply the retention policy and delete old versions.
6. Send a notification (trigger rule: one of four options) and ping your heartbeat URL.
7. On failure the encrypted files stay local and are pushed on the next run — nothing is lost.

## Features

| | |
|---|---|
| Scheduled | Cron expression or fixed interval, editable in the web UI |
| Avoid window | never start a run inside a local-time window you configure (may cross midnight); runs are automatically deferred to after the window ends |
| Official export | `bw export --format encrypted_json`, importable into any Bitwarden / Vaultwarden account |
| Change detection | Plaintext fingerprint; plaintext never touches the disk |
| GitHub push | git over HTTPS, token scoped to one repository, Contents read/write |
| Retention | keep all / keep last N / daily-weekly-monthly tiers |
| Double encryption | export password + encrypted credential storage on the server |
| Web UI | login (user is always `admin`), settings, status, run history, versions & restore |
| Notifications | Bark / ntfy / Gotify / Telegram / generic webhook |
| Reverse watchdog | reads `last-run.json` from GitHub, tells "ran and failed" apart from "never ran" |
| Retry | local retention + push retry with rebase, 3 attempts |
| Restore | `node src/cli.js restore --list/--file/--ref/--import`, web download, drill script |

## Quick start

```bash
# The public repository URL goes here once the project is published:
# replace the line below with the real address before cloning.
# (A placeholder must be recognisable as a placeholder — never invent a
# realistic-looking address.)
git clone https://github.com/<your GitHub username>/bitwarden-github-backup.git
cd bitwarden-github-backup

cp .env.example .env      # everything may stay empty; fill it in the UI
docker compose up -d
```

Open <http://127.0.0.1:8080>, set the admin password on first start, then fill in:

- **Vault**: server URL, Client ID / Secret, master password
- **Export**: export password (**must differ from the master password**)
- **GitHub**: `owner/repo` and a fine-grained token
- **Schedule**: cron or interval

Save, click **Backup now**, and a green "success" means the whole chain works.

> The repository must be **private**. Scope the token to that single repository with `Contents: Read and write` only.

### Without Docker

Requires Node.js 20.11+, `git` and `bw`:

```bash
npm install -g @bitwarden/cli
export BWB_DATA_DIR="$PWD/data" BWB_KEY_DIR="$PWD/secrets"
node src/cli.js password --stdin
npm start                     # http://127.0.0.1:8080
```

One-shot backup for cron / systemd timers:

```bash
./scripts/backup.sh
```

## Configuration

Full reference: [docs/CONFIGURATION.md](docs/CONFIGURATION.md).

| Variable | Meaning |
|---|---|
| `BW_URL_SERVER` | self-hosted Vaultwarden URL, empty = bitwarden.com |
| `BW_CLIENTID` / `BW_CLIENTSECRET` | API key for `bw login --apikey` |
| `BW_PASSWORD` | master password, used for unattended unlock |
| `EXPORT_PASSWORD` | export password, **must not equal the master password** |
| `GITHUB_TOKEN` | fine-grained token, Contents read/write on one repo |
| `GITHUB_REPO` | `owner/repo` or a full git URL |
| `CRON` | e.g. `0 3 * * *`, overrides the stored schedule |
| `BWB_ADMIN_PASSWORD` | initial admin password (>= 10 chars) |
| `BWB_MASTER_KEY` / `BWB_MASTER_KEY_FILE` | supply the key via Docker secrets / systemd LoadCredential |

Environment variables win over values stored in the UI. ⚠️ Note: credentials passed via environment variables are *not* written to the encrypted store — they are visible via `docker inspect`, and startup logs a warning naming the fields. Use them only for first-boot bootstrap, then fill secrets in the UI.

## Web UI

- **Overview** — last run, item count, file size, next run, repository state, watchdog state, recent runs
- **Settings** — schedule, vault connection, export & encryption, GitHub, notifications, watchdog
- **History** — per-step timings and the stage that failed
- **Versions & restore** — local versions, structure check, download, restore command, restore instructions
- **Logs** — the last 400 in-process log lines (redacted), keyword filter with highlighting, level filter, auto-refresh, copy

Appearance (stored in the browser's `localStorage` only, independent of backup settings):

- **Skins** — "Modern" (default: teal palette, frosted sidebar, sticky toolbar) and "Classic" (the original v1.0 look)
- **Theme** — light / dark / follow system for both skins; the sidebar can collapse to an icon rail
- **Shortcuts** — `1`–`5` switch pages, `T` cycles the theme, `[` toggles the sidebar, `Ctrl+S` saves settings, `/` focuses the log filter, `?` opens the appearance panel
- Unsaved settings show a marker on the save button and leaving the page asks for confirmation

The UI listens on `127.0.0.1` only. In Docker the published port is bound to the host loopback as well. For remote access put an authenticated HTTPS reverse proxy in front of it.

## What ends up in the repository

```
your-vault-backup/
├── last-run.json                  # updated every run: timestamp, status, item count
├── README.md
└── vault/
    ├── vault-20261127-030000.json # encrypted export, import with the export password
    └── attachments/
        └── vault-attachments-20261127-030000.tar.gz.enc
```

Every encrypted export is different (random salt), so git deduplication does not help; repository size is controlled entirely by the retention policy.

## Retention

| Mode | Behaviour |
|---|---|
| `keep-all` | keep everything |
| `keep-last-n` | keep the newest N per vault — the personal vault and each organization vault get their own quota (default 30) |
| `tiered` | applied per vault: all of the last 7 days, one per week for 8 weeks, one per month for 14 months, older deleted |

Deletion happens before the push and is committed, so the file disappears from GitHub too (it stays in git history).

Guardrails: the newest export of each vault is never deleted, and files written within the last hour are never deleted — better to keep too much than to lose the last backup.

## Notifications & watchdog

Pick any combination of channels and one trigger rule: always / failure only / success only / never.

- **Forward heartbeat**: `GET <url>` after each run, `GET <url>/fail` on failure. Works with healthchecks.io and uptime-kuma.
- **Reverse watchdog**: periodically reads `last-run.json` from GitHub. Stale timestamp → "never ran"; `failed` status → "ran and failed". Alerts are rate limited by a cooldown.

They complement each other: the heartbeat tells you immediately when a run fails, while the reverse check catches the case where the process never started at all — the kind of failure that cannot even send a heartbeat.

## Security model

Details in [docs/SECURITY.md](docs/SECURITY.md).

- Everything typed into the UI is encrypted with **AES-256-GCM** into `secrets.enc`.
- The master key is a separate `0600` file (`/var/key/master.key` by default), outside the program directory.
- Set once, valid forever: the service can unlock itself after a reboot without human input.
- **Protected against**: a leaked config file, program directory, or `secrets.enc`.
- **Not protected against**: root on the host, or a full disk image. Every unattended backup scheme has this limitation — a timer must be able to decrypt without a human.
- The export password must differ from the master password and must be stored outside the vault; otherwise a lost vault means a lost backup.
- Secrets never appear in code or logs; the UI only shows masked previews.
- Keep `bw` compatible with your server: recent CLI versions require Vaultwarden **1.37.4+**, otherwise export fails to unlock.

## Limitations

- **Backup coverage (stated on every run in the overview, the notification and `last-run.json`)**: personal vault ✓; every **organization vault** the account belongs to is exported as its own encrypted file (since v1.0.2, filename carries the org name plus the first 8 chars of the org id, so same-name orgs cannot overwrite each other, can be disabled in settings); **attachments are not backed up by default** (when enabled they are downloaded, archived and encrypted separately); exports contain **no trash and no password history** — a `bw CLI` limitation shared by every official-export-based backup.
- GitHub rejects files above 100 MiB; a vault export is typically a few tens of KB.
- The reverse watchdog runs in-process. If the process is gone it cannot check anything — use an external dead-man's switch for that.
- Restore into an **empty** account. Importing into a vault that already has items creates duplicates; org files must go into the target account's org **of the same name** (create it first if it does not exist).

## Layout

> Slightly different from the original plan's suggested skeleton: the web UI lives in `src/web/` so it can reuse `core/` and `store/` directly instead of being a separate package. Everything else (`docker-compose.yml`, `Dockerfile`, `README*.md`, `LICENSE`, `scripts/`, `docs/`) matches.

```
.
├── docker-compose.yml
├── Dockerfile
├── src/
│   ├── index.js            # web server entry point
│   ├── cli.js              # one-shot commands
│   ├── core/               # engine: bw, fingerprint, git, retention, notify, watchdog
│   ├── store/              # settings, encrypted secrets, runs, state
│   └── web/                # HTTP server and front-end
├── scripts/
├── docs/
├── reviews/                # internal review records (not in the Docker image or release package)
└── tests/
```

## Development

```bash
npm test                                  # 100 tests: unit, end-to-end (dry-run), web security
BWB_DRY_RUN=1 EXPORT_PASSWORD=dev-pass \
  BWB_DATA_DIR=$PWD/data GITHUB_REPO=owner/repo \
  node src/cli.js backup                 # full pipeline with fake data
```

`BWB_DRY_RUN=1` is a local development switch; it never contacts a real vault.

## Roadmap

- [x] v0.1 export + GitHub push
- [x] v0.2 web UI (login / settings / status)
- [x] v0.3 change detection + encrypted credentials
- [x] v0.4 reverse watchdog + notifications
- [x] v1.0 restore drill, documentation
- [x] v1.0.2 organization vault backup (per-org export/restore, coverage stated)
- [ ] v1.1 multiple accounts, Shoutrrr compatibility

## Contributing

Issues and PRs are welcome. Please run one full backup and one restore drill (`scripts/drill.sh`) before submitting.

**Never** put real passwords, tokens or keys into code, tests or docs — placeholders only.

## License

[MIT](LICENSE)

## References

- [bw-export (0neTX/Bitwarden_Export)](https://github.com/0neTX/Bitwarden_Export) — design inspiration; this project is an independent rewrite and copies no code (upstream is GPL-3.0).
- [Bark (Finb/Bark)](https://github.com/Finb/Bark) — iOS push over plain HTTP; for Android use ntfy or Gotify.
