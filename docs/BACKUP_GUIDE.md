# Backup & Recovery Guide (Task 1 & Task 2)

This guide covers creating, validating, inspecting and restoring backups **on the Oracle server** (Task 1), running the same tool on your Mac for local testing ([section 2B](#2b-local-macos-development)), and replicating verified backups off-site to **OCI Object Storage** and your **MacBook** (Task 2, [section 14](#14-task-2-off-site-backups-oci--macbook)).

> **Two kinds of steps.** Everything in Git (scripts, unit files, `launchd` plist, this guide) is **A – local project changes**.
> Nothing in Git is active on Oracle, OCI, or your MacBook until **you** run the **B – manual installation commands** below.

Contents: [1 Architecture](#1-architecture) · [2 Locations](#2-directory-locations) · [2A Variables](#2a-environment-variables) · [2B Local macOS](#2b-local-macos-development) · [2C Production config](#2c-production-configuration) · [3 Installing](#3-installing-on-oracle-manual) · [4 Scheduling](#4-scheduling) · [5 Retention](#5-retention) · [6 Validation](#6-validation) · [7 Status](#7-inspect-status) · [8 Manual backup](#8-trigger-a-manual-backup) (incl. [8A dashboard button](#8a-backup-button-in-the-admin-dashboard)) · [9 Logs](#9-logs) · [10 Disk](#10-disk-space) · [11 Restore](#11-restoring) · [12 Failures](#12-handling-failures) · [13 WAL](#13-sqlite-wal-considerations) · [14 Task 2 Off-Site & Disaster Recovery](#14-task-2-off-site-backups-oci--macbook)

---

## 1. Architecture

```mermaid
flowchart LR
  T[systemd timer 03:00] --> S[ioesspie-backup.service]
  S --> C[1 CREATE: backup.js create]
  C -->|SQLite Online Backup API, read-only| DB[(portfolio.db + WAL)]
  C -->|tar.gz of files older than snapshot start| UP[/uploads/]
  C --> V[2 VALIDATE: integrity, checksums, deep extract]
  V -->|atomic rename| SETS[(sets/ID/ valid set)]
  SETS -.->|Task 2| X[3 TRANSFER: OCI + MacBook]
```

Three independent stages (never merged into one script):

1. **Create** – `backup.js create` builds one *backup set* in a temporary folder.
2. **Validate** – `backup.js validate` (also run automatically before a set is published).
3. **Transfer** – Task 2. It only *reads* finished sets through a small, stable interface.

How it stays safe for a live website:

* The database is read through SQLite's **Online Backup API** (better-sqlite3 `db.backup()`), on a **read-only** connection. All committed data, including data that still only exists in the `-wal` file, is included. The Admin GUI keeps working (WAL readers never block writers). Node/Express is never stopped, restarted or signalled.
* The production database is **never copied as a raw file**, never written, never checkpointed or reset by the backup.
* Uploads are archived read-only. The app writes uploads straight to their final random name (no temp name), so a file still being written cannot be recognised by name. The backup therefore archives only files last modified **before the database snapshot started**. Anything the snapshot refers to was finished before that moment, so nothing referenced is lost, and half-written files are skipped (they are listed under `uploads.skipped` in the manifest). After archiving, every file is re-hashed from an extracted copy, and every `/uploads/...` path found in the database snapshot is checked against the archive.

### Backup set format (version 1 – the contract with Task 2)

A set is **one directory** named by its backup ID, e.g. `20261108T010000Z-3f9a1c7e` (UTC timestamp + 8 random hex characters):

| File | Contents |
|---|---|
| `portfolio.db` | Self-contained SQLite snapshot (`journal_mode=DELETE`, no `-wal`/`-shm`). |
| `uploads.tar.gz` | Gzip tar of the uploads directory. Entry paths are relative to the uploads directory (`./images/x.jpg`), so it extracts straight into it. |
| `manifest.json` | `format`, `format_version` (1), `backup_id`, `created_at_utc`, `created_at_local`, `timezone`, `hostname`, tool/Node/SQLite versions, source paths, database section (size, sha256, integrity result, schema fingerprint, latest migration, row count per table), uploads section (size, sha256, cut-off time, full inventory with size/sha256/mode/mtime of every file, skipped files, dangling references). |
| `SHA256SUMS` | `sha256sum -c` compatible checksums for the three files above. |

Database and uploads of one run can never be mixed: the manifest binds both checksums to one ID, `SHA256SUMS` repeats them, and validation fails if the directory name, manifest ID or any checksum disagrees. A set only appears in `sets/` after full validation (atomic `rename`), so **everything in `sets/` is complete**; unfinished work lives only in `tmp/`.

## 2. Directory locations

| Path | Purpose | Notes |
|---|---|---|
| `/var/www/ioesspie/app/scripts/backup/` | Backup code (from Git) | |
| `/var/backups/ioesspie/` | Backup staging area | Owner `ioesspie`, mode `0700`. **Outside** the web root; Nginx must not reference it. |
| `…/sets/<ID>/` | Valid, complete sets | Files `0600`, dirs `0700`. |
| `…/tmp/` | Work in progress (`<ID>.partial`) | Stale `.partial`/`.deleting` entries are cleaned at the start of every backup run. Never counted as a backup. |
| `…/failed/*.json` | One small record per failed run | Newest 30 kept. No data inside. |
| `…/quarantine/` | Sets you moved aside after they failed validation | Manual. |
| `…/state/` | Per-destination "verified" markers written by Task 2 | |
| `…/status.json`, `…/backup.lock` | Last run summary, run lock | |
| `/var/lib/ioesspie/portfolio.db`, `/var/lib/ioesspie/uploads/` | Live database and uploads (never modified by the backup) | Owner `ioesspie`. |
| `/etc/ioesspie/portfolio.env` | Existing production env (secrets) | Never committed. Both `ioesspie-backup.service` and `ioesspie-backup` read only `DB_PATH`, `UPLOADS_DIR` and `BACKUP_*` directly from it (`--require-env-from`), so secrets stay out of the backup process environment. Must be readable by `ioesspie` (`0640 root:ioesspie`). |
| `/etc/ioesspie/backup.env` | Optional non-secret backup settings | Template: `deploy/backup.env.example`. Overrides `portfolio.env` if both define a key. |
| `/etc/systemd/system/ioesspie.service`, `ioesspie-backup.{service,timer}` | Installed units | Templates in `deploy/systemd/`. |

All settings, their defaults and accepted values are listed in [section 2A](#2a-environment-variables).
The tool refuses to start if `BACKUP_DIR` is inside the uploads directory, inside `public/`, the same directory as the database, or inside the app directory (unless `BACKUP_ALLOW_INSIDE_APP=1`, local development only).

## 2A. Environment variables

Everything below was checked against `scripts/backup/lib/config.js`, `scripts/backup/backup.js`, `server/db.js` and `server/routes/upload.js`. The tool reads **no other** variables (apart from `NODE`, which only the `ioesspie-backup` shell wrapper uses to pick the node binary, and `JOURNAL_STREAM`, set by systemd, which switches the log format). Names that are not listed (for example a mistyped `BACKUP_LOCAL_KEEPS`) are **silently ignored**, so copy the names exactly.

| Variable | Default (if unset) | Accepted values | Meaning |
|---|---|---|---|
| `DB_PATH` | `<project>/data/portfolio.db` | any file path; relative paths are resolved against `<project>` | SQLite database to back up. Same variable and default as the web app (`server/db.js`). |
| `UPLOADS_DIR` | `<project>/uploads` | any directory path (same resolution) | Uploads directory to archive. Same variable and default as the web app (`server/routes/upload.js`). |
| `BACKUP_DIR` | **`/var/backups/ioesspie`** (a *production* path, even on a Mac) | absolute path recommended; relative paths resolve against `<project>` | Staging area for backup sets. Must not be inside the uploads directory, inside `public/`, the database directory, or inside the project (unless `BACKUP_ALLOW_INSIDE_APP=1`). |
| `BACKUP_REQUIRED_DESTINATIONS` | `oci` | comma-separated names `[a-z0-9_-]{1,32}`; `none` (or an empty value) = no external destination | Which external destinations must hold a *verified* copy before an older staged set may be deleted. (`deploy/backup.env.example` sets `none` until Task 2 exists.) See [section 5](#5-retention). |
| `BACKUP_LOCAL_KEEP` | `2` (`7` in `deploy/backup.env.example`) | number ≥ 1 (use whole numbers) | Newest valid sets that are always kept. |
| `BACKUP_MIN_FREE_MB` | `2048` | number ≥ 0 | A run refuses to start if free space would fall below this reserve (plus the space the run needs, section 10). |
| `BACKUP_MAX_AGE_HOURS` | `30` | number ≥ 1 | `status` reports a problem if the last successful backup is older. |
| `BACKUP_FAILED_RECORDS_KEEP` | `30` | number ≥ 1 | How many small failure records are kept in `failed/`. |
| `BACKUP_PENDING_WARN` | `7` | number ≥ 1 | After a successful run, a warning is logged — and `status` reports a problem — if **more than** this many staged sets still wait for external verification. |
| `BACKUP_ALLOW_INSIDE_APP` | unset | only the exact value `1` has an effect | Allows `BACKUP_DIR` inside the project. Not needed when `BACKUP_DIR` is outside the project (recommended); never set it on the server. |

An invalid number (for example `BACKUP_LOCAL_KEEP=abc` or `0`) makes the tool stop with a clear error; nothing is created.

**Precedence (backup service and CLI):** real process environment > the *later* `--env-from` / `--require-env-from` file (`backup.env`) > the *earlier* file (`portfolio.env`) > default. Only `DB_PATH`, `UPLOADS_DIR` and names starting with `BACKUP_` are read from files; every other line (e.g. `SESSION_SECRET`) is ignored, never injected into `process.env`, and never logged. A variable that is *set but empty* in the real environment counts as set (an empty `BACKUP_DIR` then falls back to the default).

**Fail-closed file handling:** `--require-env-from` (used for `/etc/ioesspie/portfolio.env` and `.env.backup.local`) fails immediately if the file is missing or unreadable (`EACCES`). Optional `--env-from` (used for `/etc/ioesspie/backup.env`) ignores a missing file (`ENOENT`), but still fails closed if the file exists and cannot be read (`EACCES`). That prevents silently falling back to `<project>/data/portfolio.db` or `/var/backups/ioesspie`.

**Local backups versus externally verified backups.** A set in `sets/` is *locally valid*: checksums, SQLite `integrity_check` and archive contents were verified on the machine that made it. It protects against corruption of the live data and mistakes, **not** against losing the machine or its disk. A set only counts as *externally verified* once a transfer step copied it elsewhere, read it back and recorded a marker with `mark-transferred` (section 14). No transfer step exists yet, so **no set is externally verified today**.

## 2B. Local macOS development

**Variables.** Required (the launcher refuses to run without them): `DB_PATH`, `UPLOADS_DIR`, `BACKUP_DIR`. Optional (shown with recommended values): `BACKUP_REQUIRED_DESTINATIONS=none`, `BACKUP_LOCAL_KEEP=5`, `BACKUP_MIN_FREE_MB=500`, `BACKUP_MAX_AGE_HOURS=30`. Not needed: `BACKUP_FAILED_RECORDS_KEEP`, `BACKUP_PENDING_WARN`, `BACKUP_ALLOW_INSIDE_APP`.

**The file.** `<project>/.env.backup.local` (next to `package.json`; ignored by Git). It is a different file from `<project>/.env`: the web server reads only `.env`, the backup tool never reads `.env`, and nothing reads `.env.backup.local` except the backup launcher.

```ini
# <project>/.env.backup.local   (git-ignored; one KEY=value per line; "~" and $VARS are NOT expanded)
DB_PATH=./data/portfolio.db
UPLOADS_DIR=./uploads
BACKUP_DIR=/Users/<you>/Backups/ioesspie-portfolio-local

BACKUP_REQUIRED_DESTINATIONS=none
BACKUP_LOCAL_KEEP=5
BACKUP_MIN_FREE_MB=500
BACKUP_MAX_AGE_HOURS=30
```

* `DB_PATH` / `UPLOADS_DIR` point at your **local development** data (`<project>/data/portfolio.db`, `<project>/uploads/`), the same defaults `npm start` uses. Relative paths are resolved against the project root by the launcher, whatever directory you run it from.
* `BACKUP_DIR` must be an **absolute path outside the project**. Backups are then stored in `/Users/<you>/Backups/ioesspie-portfolio-local/sets/<ID>/` (not in iCloud-synced Desktop/Documents, not inside the repository, so Git can never see them). The tool creates the folder (mode `0700`) on first use.
* `BACKUP_REQUIRED_DESTINATIONS=none` + `BACKUP_LOCAL_KEEP=5`: keep the newest 5 sets and delete older ones. With the default `oci` nothing would ever be deleted locally (section 5).

**How it is loaded.** `npm run backup*` runs `scripts/backup/local.js`, which (1) stops with an explanation if `.env.backup.local` does not exist, (2) requires `DB_PATH`, `UPLOADS_DIR` and `BACKUP_DIR` to be set explicitly, (3) refuses any of the three if it points into `/var/lib/ioesspie`, `/var/backups/ioesspie` or `/etc/ioesspie`, (4) validates the configuration with the tool's own checks (this is what refuses a `BACKUP_DIR` inside the project), (5) prints the resolved database, uploads and backup paths, and (6) runs `backup.js --require-env-from .env.backup.local <command>` with a sanitized environment (no secrets from `.env`). When `ADMIN_BACKUP_MODE=local` is enabled in `.env` for the dashboard button, the web server strips `.env` overrides (`DB_PATH`, `UPLOADS_DIR`, `BACKUP_*`) and all secrets before spawning `local.js`, so dashboard backups use `.env.backup.local` identically to `npm run backup`. A variable exported in your shell before running `npm run backup` still overrides the file (section 2A), and the printed paths show what is really used.

**Commands** (run from the project root):

| Command | What it does | Writes data? |
|---|---|---|
| `npm run test:backup` | Automated backup and route tests. Uses only temporary folders; does **not** read `.env.backup.local`. Do not have `BACKUP_*` variables exported in your shell, because some tests start the CLI with the inherited environment. | temp folders only |
| `npm run backup` | Creates, validates and publishes one backup set of your **local** database and uploads. | yes: a new set in `BACKUP_DIR` (source data is only read) |
| `npm run backup:list` | Lists staged sets. | creates the empty folder layout on first use |
| `npm run backup:status` | Health summary (prints the paths in use). Exits 1 while no successful backup exists or when something is wrong. | same |
| `npm run backup:validate` | Validates the latest set. Add `-- --deep` for a scratch extraction: `npm run backup:validate -- --deep`. | no |

More options go after `--`, e.g. `npm run backup:list -- --json`, `npm run backup:status -- --json`. Other tool commands: `node scripts/backup/local.js validate --all --deep`, `node scripts/backup/local.js prune --dry-run`. Restore test into an empty scratch folder (never touches live data): `node scripts/backup/restore.js --require-env-from .env.backup.local extract <ID> --dest /tmp/restore-check` from the project root.

Stopping `npm start` is **not** required: the backup uses SQLite's online backup API on a read-only connection.

## 2C. Production configuration

Layout used by the templates in this repository: application data `/var/lib/ioesspie` (database `/var/lib/ioesspie/portfolio.db`, uploads `/var/lib/ioesspie/uploads`), backups `/var/backups/ioesspie`, configuration `/etc/ioesspie/`, code `/var/www/ioesspie/app`. The application code itself defaults to `<project>/data` and `<project>/uploads`, so **both the web app and the backup job require `DB_PATH` and `UPLOADS_DIR` in `/etc/ioesspie/portfolio.env`**. Neither `ioesspie-backup.service` nor `ioesspie-backup` silently falls back to `/var/lib/ioesspie` if `portfolio.env` is missing or unreadable: both pass `--require-env-from /etc/ioesspie/portfolio.env` and fail closed instead. The repository includes `deploy/systemd/ioesspie.service` (which loads `EnvironmentFile=/etc/ioesspie/portfolio.env` and hides `/var/backups/ioesspie` via `InaccessiblePaths=-/var/backups/ioesspie`); check with `systemctl cat ioesspie.service` on the server that the installed unit matches.

### `/etc/ioesspie/portfolio.env` (application; contains secrets)

Backup-relevant, **required**:

```ini
DB_PATH=/var/lib/ioesspie/portfolio.db
UPLOADS_DIR=/var/lib/ioesspie/uploads
```

The app also needs its normal settings from `.env.example`: `NODE_ENV=production`, `SESSION_SECRET` (at least 16 characters; the app refuses to start otherwise), `PORT`/`HOST` as deployed, and for the features you use `ADMIN_USERNAME`/`ADMIN_PASSWORD` (seeding), `RESEND_API_KEY`, `CONTACT_FROM_EMAIL`, `CONTACT_TO_EMAIL`, `TURNSTILE_SITE_KEY`, `TURNSTILE_SECRET_KEY`, `TMDB_API_KEY`. Put **no** `BACKUP_*` variables here. Optional: `ADMIN_BACKUP_MODE=systemd` enables the dashboard backup button ([section 8A](#8a-backup-button-in-the-admin-dashboard)); unset = button disabled.

> **Admin CLI scripts (`seed`, `import-defaults`, `set-password`) on Oracle:** `server/seed.js`, `server/importDefaults.js` and `server/setPassword.js` read `<project>/.env`, **not** `/etc/ioesspie/portfolio.env`. When running `npm run seed`, `npm run import-defaults` or `npm run set-password` on the server, load `/etc/ioesspie/portfolio.env` first (e.g. `sudo -u ioesspie env DB_PATH=/var/lib/ioesspie/portfolio.db npm run set-password -- admin ...`) so you do not accidentally create a separate database under `/var/www/ioesspie/app/data/`.

### `/etc/ioesspie/backup.env` (backup; non-secret)

```ini
BACKUP_DIR=/var/backups/ioesspie
BACKUP_REQUIRED_DESTINATIONS=none
BACKUP_LOCAL_KEEP=7
BACKUP_MIN_FREE_MB=2048
BACKUP_MAX_AGE_HOURS=30
#BACKUP_FAILED_RECORDS_KEEP=30
#BACKUP_PENDING_WARN=7
```

This matches `deploy/backup.env.example`. Because Task 2 (external transfer) does not exist yet, `deploy/backup.env.example` sets `BACKUP_REQUIRED_DESTINATIONS=none` and `BACKUP_LOCAL_KEEP=7` so the server bounds disk usage to the newest 7 valid sets instead of accumulating sets forever until hitting the disk reserve. If `/etc/ioesspie/backup.env` is omitted altogether, the code defaults remain `BACKUP_REQUIRED_DESTINATIONS=oci` and `BACKUP_LOCAL_KEEP=2` (nothing is pruned until Task 2 verifies copies). **Switch back to `BACKUP_REQUIRED_DESTINATIONS=oci` and `BACKUP_LOCAL_KEEP=2` once Task 2 is deployed.**

Do not set `BACKUP_ALLOW_INSIDE_APP`, and do not change `BACKUP_DIR` without also changing `ReadWritePaths=` in the unit (the sandbox only allows `/var/backups/ioesspie` and `/var/lib/ioesspie`). Keep one `KEY=value` per line with comments on their own line, no `export`, no `~`.

### Ownership and permissions (recommended; not checked on the server by this repository)

| Path | Owner:group | Mode | Why |
|---|---|---|---|
| `/var/www/ioesspie/app/` (especially `scripts/backup/`) | `root:ioesspie` | `0755` dirs / `0644` files (`0755` executables) | `ioesspie` can run the app and backup scripts, while a compromised web process cannot overwrite `backup.js`. |
| `/etc/ioesspie/` | `root:ioesspie` | `0750` | |
| `/etc/ioesspie/portfolio.env` | `root:ioesspie` | `0640` | Both `ioesspie-backup.service` (`User=ioesspie`) and `sudo -u ioesspie …/ioesspie-backup` read this file directly as `ioesspie` (`--require-env-from`) and fail closed if it is `0600 root:root`. |
| `/etc/ioesspie/backup.env` | `root:ioesspie` | `0640` (or `0644`, it holds no secrets) | same reason |
| `/etc/polkit-1/rules.d/50-ioesspie-backup.rules` | `root:root` | `0644` | `polkitd` runs as an unprivileged user (`polkitd`) and silently fails to read `0600 root:root` rule files. |
| `/var/lib/ioesspie`, `/var/lib/ioesspie/uploads` | `ioesspie:ioesspie` | `0750` (dirs) | the backup unit needs write access to the database directory (SQLite `-shm`), read-only for uploads |
| `/var/backups/ioesspie` | `ioesspie:ioesspie` | `0700` | private staging area; the tool also enforces `0700`/`0600` |

### How the service receives its configuration

Both `ioesspie-backup.service` (`deploy/systemd/ioesspie-backup.service`) and the CLI wrapper (`scripts/backup/ioesspie-backup`) invoke `backup.js` with:

```text
--require-env-from /etc/ioesspie/portfolio.env --env-from /etc/ioesspie/backup.env
```

`backup.js` parses only `DB_PATH`, `UPLOADS_DIR` and `BACKUP_*` directly from those files (in order, so `backup.env` overrides `portfolio.env` and real environment variables override both). Secrets from `portfolio.env` (`SESSION_SECRET`, API keys, passwords) are **never** loaded into `ioesspie-backup.service`'s `process.env` or passed to `tar`/`gzip`. Because both the systemd unit and the CLI wrapper use the same flags, scheduled backups, dashboard-triggered backups and CLI inspections (`status`, `list`, `validate`, `restore`) use identical configuration and precedence.

### Check what the service really uses (read-only; prints no secrets)

```bash
# 1. What ExecStart= the unit runs:
systemctl cat ioesspie-backup.service | grep -E '^(WorkingDirectory|ExecStart|ReadWritePaths|ReadOnlyPaths|ProtectHome)'

# 2. The relevant keys in the env files (only these keys are printed, nothing else from portfolio.env):
sudo grep -HE '^(DB_PATH|UPLOADS_DIR|BACKUP_[A-Z_]+)=' /etc/ioesspie/portfolio.env /etc/ioesspie/backup.env
ls -la /etc/ioesspie

# 3. What the tool resolves as ioesspie (prints backup dir, database, uploads, required destinations):
BK=/var/www/ioesspie/app/scripts/backup/ioesspie-backup
sudo -u ioesspie "$BK" status

# 4. Which database the RUNNING web app has open (must be the same file):
sudo ls -l /proc/$(systemctl show -p MainPID --value ioesspie.service)/fd | grep portfolio.db

# 5. After the first real backup: the paths recorded inside the set itself:
ID=$(sudo -u ioesspie "$BK" list | tail -1 | cut -d' ' -f1)
sudo -u ioesspie node -e "console.log(require('/var/backups/ioesspie/sets/$ID/manifest.json').source)"
```

Steps 3 and 5 both resolve configuration through `--require-env-from /etc/ioesspie/portfolio.env --env-from /etc/ioesspie/backup.env`, so `status` and the systemd unit always agree. The unit run itself (step 5, or `journalctl`) is the final proof.

## 3. Installing on Oracle (manual)

> You run these on the server (`ssh` in). Nothing here touches the database or uploads. Do it after this branch has been deployed with your normal process (so `/var/www/ioesspie/app/scripts/backup/` exists).

**3.1 Look before you change anything** (read-only):

```bash
timedatectl                              # server timezone (Oracle images are usually UTC)
command -v node && node -v               # path of node (the unit uses /usr/bin/node)
systemctl cat ioesspie.service           # how the app is started; compare node path / User=
ls -ld /var/lib/ioesspie /var/lib/ioesspie/uploads /etc/ioesspie
sudo grep -E '^(DB_PATH|UPLOADS_DIR)=' /etc/ioesspie/portfolio.env     # must name /var/lib/ioesspie/... (section 2C); prints only these two keys
ls -l /var/lib/ioesspie /etc/ioesspie
sqlite3 /var/lib/ioesspie/portfolio.db 'PRAGMA journal_mode;' 2>/dev/null || echo "sqlite3 CLI not installed (not needed)"
df -h /var/lib/ioesspie /var
```

If `command -v node` is not `/usr/bin/node`, edit `ExecStart=` in the unit file after copying (step 3.4).

**3.2 Create the system user and directories (if not already set up):**

```bash
id ioesspie || sudo useradd --system --no-create-home --shell /usr/sbin/nologin ioesspie
sudo install -d -o root -g ioesspie -m 0750 /etc/ioesspie
sudo install -d -o ioesspie -g ioesspie -m 0750 /var/lib/ioesspie /var/lib/ioesspie/uploads
sudo install -d -o ioesspie -g ioesspie -m 0700 /var/backups/ioesspie
```

All three paths in `ReadWritePaths=` / `ReadOnlyPaths=` (`/var/backups/ioesspie`, `/var/lib/ioesspie`, `/var/lib/ioesspie/uploads`) must already exist before starting `ioesspie-backup.service` (otherwise systemd aborts with `status=226/NAMESPACE`). Because `ioesspie-backup.service` sets `ProtectHome=true`, keep the repository (`/var/www/ioesspie/app`) and Node (`/usr/bin/node`) **outside `/home/`**. Ensure `/etc/ioesspie/portfolio.env` is `root:ioesspie 0640` (`sudo chown root:ioesspie /etc/ioesspie/portfolio.env && sudo chmod 0640 /etc/ioesspie/portfolio.env`).

**3.3 Test the tooling safely (uses only temporary folders, not your data):**

```bash
cd /var/www/ioesspie/app
sudo -u ioesspie env HOME=/tmp npm run test:backup
```

All tests must say `ok`. The tests use throw-away temporary folders only and call the server's own `tar`/`gzip`. (The test suite, systemd units, timer, and Polkit rule were also verified with synthetic data on an Ubuntu 26.04 ARM64 VM; running this on Oracle still confirms the Oracle host's own toolchain and permissions.)

**3.4 Install the units and retention settings:**

```bash
cd /var/www/ioesspie/app
sudo cp deploy/systemd/ioesspie.service deploy/systemd/ioesspie-backup.service deploy/systemd/ioesspie-backup.timer /etc/systemd/system/
sudo install -o root -g ioesspie -m 0640 deploy/backup.env.example /etc/ioesspie/backup.env
sudo systemctl daemon-reload
systemd-analyze verify /etc/systemd/system/ioesspie.service /etc/systemd/system/ioesspie-backup.service /etc/systemd/system/ioesspie-backup.timer
```

`systemd-analyze verify` should print nothing (or only harmless notes). Installing `deploy/backup.env.example` sets `BACKUP_REQUIRED_DESTINATIONS=none` and `BACKUP_LOCAL_KEEP=7` so staging disk usage stays bounded until Task 2 is deployed (if `/etc/ioesspie/backup.env` is omitted, the code defaults remain `oci` / `2`). `/etc/ioesspie/portfolio.env` must exist, be readable by `ioesspie`, and set `DB_PATH` and `UPLOADS_DIR` (section 2C). If your database/uploads are **not** under `/var/lib/ioesspie`, adjust `ReadWritePaths=` / `ReadOnlyPaths=` in the units (for `ioesspie-backup.service`, the database directory must be writable because SQLite needs the `-shm` file even to read a WAL database). Both unit templates intentionally omit `RestrictSUIDSGID=true` because systemd's seccomp filter for that option rejects `openat2()` with `ENOSYS`, which breaks GNU `tar` 1.35 on Ubuntu 26.04 / glibc 2.43 ARM64; `NoNewPrivileges=true`, `User=ioesspie`, `UMask`, and `ProtectSystem=strict` remain active.

**3.5 Run the first backup by hand, check it, then enable the timer:**

```bash
sudo systemctl start ioesspie-backup.service      # takes a few seconds; the website stays online
systemctl status ioesspie-backup.service --no-pager
sudo journalctl -u ioesspie-backup.service -n 30 --no-pager
BK=/var/www/ioesspie/app/scripts/backup/ioesspie-backup
sudo -u ioesspie "$BK" status
sudo -u ioesspie "$BK" validate --latest --deep
sudo systemctl enable --now ioesspie-backup.timer
systemctl list-timers ioesspie-backup.timer --no-pager
```

(If `sudo -u ioesspie` cannot find `node`, prefix with `env NODE=$(command -v node)`.)
Then do the isolated restore test in [11.1](#111-test-a-restore-in-an-isolated-directory-always-safe).

## 4. Scheduling

* `ioesspie-backup.timer` runs `ioesspie-backup.service` daily at **03:00 server-local time**. Check the zone with `timedatectl`. Oracle servers are normally UTC, so 03:00 is 05:00/06:00 in Romania. To pin a zone, change the timer to `OnCalendar=*-*-* 03:00:00 Europe/Bucharest`, then `sudo systemctl daemon-reload`.
* `Persistent=true`: if the server was off at 03:00, the missed run starts shortly after boot. `RandomizedDelaySec=300` spreads the start by up to 5 minutes.
* A lock file (`backup.lock`) prevents overlapping runs (timer vs. manual). The second one exits with code 75 and changes nothing. If the timer triggers `ioesspie-backup.service` while a manual CLI run holds the lock, systemd treats exit 75 as a unit failure (`systemctl is-failed` shows `failed`) even though nothing was corrupted. A lock left behind by a crash is detected (dead PID) and replaced.
* Resource use: `Nice=19`, idle I/O class, 50 % CPU quota, 512 MB memory cap, and the database is copied in a single read transaction.
* Failures make the unit `failed` (visible in `systemctl status` and `journalctl -p err`).

```bash
systemctl list-timers ioesspie-backup.timer --no-pager     # next/last run
systemctl is-failed ioesspie-backup.service                # prints "failed" if the last run failed
```

## 5. Retention

Final policy: **at most five valid backup sets at each external destination** (OCI Object Storage, your MacBook), enforced by Task 2. Task 1 implements the server-side staging rules:

* A set is **valid** only if it is in `sets/` and passes validation. `tmp/` leftovers and `failed/` records are never valid sets.
* Retention runs **only after a new set has been created and verified**. A failed or attempted run deletes nothing.
* The newest `BACKUP_LOCAL_KEEP` (code default `2`; `7` in `deploy/backup.env.example`) *valid* sets are always kept, so a valid copy is always on the server.
* An older set is deleted from staging **only if** every destination in `BACKUP_REQUIRED_DESTINATIONS` (code default `oci`) has a verified marker (written by Task 2 after reading the copy back and matching its `SHA256SUMS` digest). A set whose upload failed or has not happened yet is kept and retried.
* Until Task 2 exists, nothing is ever pruned with `oci` – by design (see below). `deploy/backup.env.example` therefore configures `BACKUP_REQUIRED_DESTINATIONS=none` and `BACKUP_LOCAL_KEEP=7` for server-only bounded retention until Task 2 is deployed.
* A set that fails validation is reported and never deleted automatically (and is not counted as a valid copy).

**`oci` versus `none` while no transfer step exists**

| | `BACKUP_REQUIRED_DESTINATIONS=oci` (code default) | `BACKUP_REQUIRED_DESTINATIONS=none` (`deploy/backup.env.example`) |
|---|---|---|
| Older sets | Deleted only after an `oci` marker exists. Nothing writes that marker yet, so **nothing is ever deleted**. | The newest `BACKUP_LOCAL_KEEP` valid sets (7 in the example) are kept; older valid sets are **deleted permanently** after each successful run. |
| Disk | Grows by one set per run (roughly the size of the uploads archive plus the database). The disk guard (section 10) eventually makes runs **fail** (deleting nothing) instead of filling the disk; once more than `BACKUP_PENDING_WARN` sets wait for verification a warning is logged and `status` flags a problem. | Bounded by `BACKUP_LOCAL_KEEP`. |
| Safety | Maximum history, **local-only** (no copy leaves the machine yet). | Bounded history, **local-only** (no copy leaves the machine yet). |
| `status` | Counts sets as "waiting for external verification"; reports a problem if `> BACKUP_PENDING_WARN`. | Reports 0 waiting. |

Both settings keep at least one valid set; a set that fails validation is never deleted automatically. `none` does **not** mean the sets are externally verified — it only means nothing external is awaited, so **all backups today exist only on the server**. When Task 2 is implemented, switch production to `BACKUP_REQUIRED_DESTINATIONS=oci` and `BACKUP_LOCAL_KEEP=2` so a set is deleted from staging only after a verified remote copy exists.

Preview what pruning would do: `sudo -u ioesspie "$BK" prune --dry-run`.

## 6. Validation

```bash
BK=/var/www/ioesspie/app/scripts/backup/ioesspie-backup
sudo -u ioesspie "$BK" validate --latest            # standard check
sudo -u ioesspie "$BK" validate --all --deep        # everything, including a scratch extraction
sudo -u ioesspie "$BK" validate 20261108T010000Z-3f9a1c7e --deep
```

| Check | Standard | `--deep` |
|---|---|---|
| exactly the 4 expected files, no extras (e.g. stray `-wal`) | ✔ | ✔ |
| manifest valid, version supported, ID = directory name | ✔ | ✔ |
| `SHA256SUMS` and manifest checksums match the real bytes | ✔ | ✔ |
| SQLite `integrity_check`, expected tables, row counts and schema fingerprint match the manifest | ✔ | ✔ |
| `gzip -t`, tar listing equals the manifest inventory | ✔ | ✔ |
| extract to scratch dir; every file's size + SHA-256 equals the manifest | | ✔ |

Exit code `0` = valid, `1` = invalid (reasons are printed). Creation always runs the deep check on the archive and the full standard check on the finished set.
You can also verify the raw checksums without the tool: `cd <set dir> && sha256sum -c SHA256SUMS`.

## 7. Inspect status

```bash
sudo -u ioesspie "$BK" status        # health summary; exit code 1 if there is a problem
sudo -u ioesspie "$BK" list
sudo ls -la /var/backups/ioesspie/sets /var/backups/ioesspie/failed
sudo cat /var/backups/ioesspie/status.json
```

`status` reports a problem if: no successful backup yet, the last success is older than `BACKUP_MAX_AGE_HOURS`, the last run failed, free disk space is below the reserve, or more than `BACKUP_PENDING_WARN` sets are waiting for external verification. Note: systemd-level start failures (e.g. `status=226/NAMESPACE`) or unreadable env files happen before `createBackup()` writes `status.json`, so check `systemctl is-failed ioesspie-backup.service` and `journalctl` as well.

## 8. Trigger a manual backup

```bash
sudo systemctl start ioesspie-backup.service      # recommended: same sandbox, same logging as the timer
sudo journalctl -u ioesspie-backup.service -n 30 --no-pager
```

It waits until finished and returns an error if the backup failed. It is safe at any time (even while someone is using the Admin GUI) and never restarts the website.

### 8A. Backup button in the admin dashboard

**Admin → Settings → Backup → Create Backup** starts one backup from the browser. The button is a thin trigger: the server runs the same `backup.js create` as the timer (same set format, validation, lock and retention), so a button backup is indistinguishable from a scheduled one. The set is stored in the same `BACKUP_DIR` (`/var/backups/ioesspie/sets/<ID>/` on the server).

* **What you see:** when opening **Settings**, the panel queries `GET /api/admin/backup/status` and shows whether dashboard backups are enabled, the mode (`systemd` or `local`), service availability, any backup currently running (including scheduled timer runs), the last run outcome/timestamp (plus backup ID in `local` mode), and any active cooldown seconds. While running, the button is disabled and shows "Backing up…" (up to a few minutes on large uploads; keep the page open), then displays a success message (with the backup ID in local mode) or a plain error/info message and refreshes the status line. Technical details never reach the browser; they are in the journal (`sudo journalctl -u ioesspie.service -g "\[backup\]"` for the web side and `-u ioesspie-backup.service` for the backup itself). Note that systemd only retains `ExecMain*` exit status/timestamps on `ioesspie-backup.service` across successful runs while it is pinned by `ioesspie-backup.timer` (`TriggeredBy=`); if the timer is not enabled yet, systemd garbage-collects finished inactive oneshot units and `status` shows only runs executed in the current Express process.
* **Already running & cooldown:** if the timer or another click already runs a backup, the button reports "A backup is already running" (HTTP 409) and starts nothing. Three layers enforce concurrency: the web process serves one button backup at a time; in production `ioesspie-backup.service` cannot run twice at once (the endpoint checks its `ActiveState` first); and `backup.js` itself holds `backup.lock` (atomic hard-link lock), so even a manual shell run exits with code 75 instead of overlapping. After a completed backup, the endpoint enforces a **60-second cooldown** (5 seconds after a failure) and answers HTTP `429` (`BACKUP_COOLDOWN`, with `Retry-After`) so repeated clicks cannot hammer disk I/O or fill staging space in a tight loop.
* **Timeouts (HTTP 504):** Express waits up to 15 minutes for a backup before returning HTTP `504` (`BACKUP_TIMEOUT`), and Nginx defaults to 60 seconds (`proxy_read_timeout`). If either times out, the backup continues running in the background and the UI displays an informational message telling you to check server status or logs instead of claiming the backup failed. Configure Nginx to match the 15-minute timeout (see step 5 below).
* **Security:** the endpoints under `/api/admin/backup` (`GET /status`, `GET /csrf`, `POST /`) sit under `/api/admin` (administrator session required, otherwise 401), and `POST /api/admin/backup` additionally needs the per-session CSRF token in the `X-CSRF-Token` header (missing or wrong token → 403). `POST /api/admin/backup` takes **no input**: no path, file name, command or option from the request is used. Neither `/status` nor `POST /` exposes filesystem paths, secrets, unit names, or command output. Archives are never served over HTTP; the backup directory is outside the web root.
* **It is a local backup.** The button creates a *locally valid* set on the server only. It is **not** an off-site or externally verified copy; no transfer to OCI or your MacBook is implemented (sections 5 and 14).

**Modes** (`ADMIN_BACKUP_MODE`, read by the web app; **unset = button disabled**, `GET /api/admin/backup/status` reports `enabled: false`, `POST /api/admin/backup` answers 503 and nothing runs):

| Value | Where | What it runs |
|---|---|---|
| `systemd` | production (`/etc/ioesspie/portfolio.env`) | `/usr/bin/systemctl start --no-ask-password ioesspie-backup.service`: the very unit the timer runs, under its own user, sandbox and limits. The web process never writes to the backup directory itself. |
| `local` | development (`.env`) | `scripts/backup/local.js create`, the launcher behind `npm run backup` (needs `.env.backup.local`, section 2B). The web app strips `.env` path variables and secrets before spawning it, so it always backs up according to `.env.backup.local`. |

**Production requirements (manual steps on Oracle — verified on an Ubuntu 26.04 ARM64 test VM, not yet deployed to Oracle):**

1. `ADMIN_BACKUP_MODE=systemd` in `/etc/ioesspie/portfolio.env`, then `sudo systemctl restart ioesspie.service`.
2. The web app's Linux user must be allowed to start that one unit. The repository provides a narrow polkit rule, `deploy/polkit/50-ioesspie-backup.rules` (only `start` of `ioesspie-backup.service`; no sudo, no shell, no other units). Find the user with `systemctl show -p User --value ioesspie.service` (empty = root), edit `subject.user` in the file if it is not `ioesspie`, then install with mode **`0644`** (required so the unprivileged `polkitd` daemon user can read it; `0600 root:root` silently fails, as confirmed on Ubuntu `polkitd`):
   `sudo install -m 0644 deploy/polkit/50-ioesspie-backup.rules /etc/polkit-1/rules.d/`
   (`polkitd` reloads rules automatically when rule files are added/updated; requires `polkitd` to be running: `systemctl status polkit`).
3. `ioesspie.service` must be able to talk to systemd over the system D-Bus (`/run/dbus/system_bus_socket`): `/usr/bin/systemctl` must exist, `RestrictAddressFamilies=` (if used) must include `AF_UNIX`, `PrivateUsers=true` must **not** be set, and `/run/dbus` must not be hidden. Its sandbox does **not** need access to `/var/backups/ioesspie` — `deploy/systemd/ioesspie.service` sets `ProtectSystem=strict` and `InaccessiblePaths=-/var/backups/ioesspie`, and keeping `/var/www/ioesspie/app` owned by `root:ioesspie` (`0755`/`0644`) prevents the web process from tampering with backup scripts or staged archives.
4. If Oracle already has a pre-existing `ioesspie.service` rather than `deploy/systemd/ioesspie.service`, inspect it with `systemctl cat ioesspie.service` and confirm its `User=` and sandbox directives satisfy step 3.
5. Raise Nginx timeouts for `/api/admin/backup` above the default 60 s to match the server's 15-minute timeout:

```nginx
location = /api/admin/backup {
    proxy_pass http://127.0.0.1:3000;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_read_timeout 900s;
    proxy_send_timeout 900s;
}
```

Check D-Bus and Polkit without creating a backup of production data first (`systemctl show` tests D-Bus read access; `sudo pkcheck` tests the Polkit rule itself — `pkcheck --detail` must be run via `sudo` because `polkitd` only accepts `--detail` from `uid 0`, while `--process` evaluates `subject.user` of the target PID):

```bash
sudo -u ioesspie systemctl show ioesspie-backup.service -p ActiveState
sudo pkcheck --action-id org.freedesktop.systemd1.manage-units --process "$(systemctl show -p MainPID --value ioesspie.service)" --detail unit ioesspie-backup.service --detail verb start && echo "POLKIT OK"
```

Both must succeed without asking for a password (if `ioesspie.service` is stopped, pass the PID of a temporary `sudo -u ioesspie sleep 30` process to `--process`). Starting the unit (`sudo -u ioesspie systemctl start --no-ask-password ioesspie-backup.service`) really runs a production backup; do that only when you want one.

The server-side failure mapping: busy → 409, cooldown → 429, backup failed → 500, service could not be started / disabled → 503, still running after 15 minutes → 504 (the backup itself keeps running).

## 9. Logs

```bash
sudo journalctl -u ioesspie-backup.service -n 100 --no-pager        # recent runs
sudo journalctl -u ioesspie-backup.service -p warning --since "7 days ago" --no-pager   # only warnings/errors
sudo journalctl -u ioesspie-backup.service -f                        # follow live
systemctl status ioesspie-backup.service ioesspie-backup.timer --no-pager
```

Success looks like: `BACKUP OK id=… db=…B uploads=…B files=… duration=…ms path=…`. Failure ends with `BACKUP FAILED: <reason>` and the unit shows `failed`.

## 10. Disk space

```bash
df -h /var/backups/ioesspie /var/lib/ioesspie /      # free space
sudo du -sh /var/backups/ioesspie/sets/* /var/backups/ioesspie/tmp
sudo du -sh /var/lib/ioesspie/uploads
```

Before each run the tool checks that `free space ≥ reserve (2 GiB) + 2 × (database + WAL) + 2 × uploads size`. If not, it **fails without deleting anything** and says so. In `oci` mode, this bounds staging growth while sets await external transfer. If it triggers: free space elsewhere or lower the reserve consciously — only remove old staged sets if you are using local-only retention or have verified external copies.

## 11. Restoring

**Golden rules:** never restore over production without a fresh safety backup; never restore an older backup over newer content without looking at the comparison (`plan`); never delete the old files – move them aside; restore the database **and** uploads from the **same backup ID**.

Set `BK` and pick the backup:

```bash
BK=/var/www/ioesspie/app/scripts/backup/ioesspie-backup
sudo -u ioesspie "$BK" list                       # IDs and timestamps (UTC), newest last
ID=20261108T010000Z-3f9a1c7e                      # <- put the ID you chose here
```

### 11.1 Test a restore in an isolated directory (always safe)

This validates the set, restores it into a brand-new folder (it **refuses** any folder that overlaps the live database, uploads or backup sets) and verifies everything:

```bash
TEST=/var/tmp/restore-test-$(date +%Y%m%d-%H%M%S)
sudo -u ioesspie "$BK" restore extract "$ID" --dest "$TEST"
```

Success ends with `RESTORE VERIFIED` and lists tables/row counts. It checked: SQLite `integrity_check`, database readable, expected tables and schema fingerprint, row counts per table, no `-wal`/`-shm`, uploads archive integrity, directory structure, file names, sizes and SHA-256 of every file (permission differences, if any, are warnings).
Look at the data yourself:

```bash
sudo -u ioesspie node -e "const D=require('/var/www/ioesspie/app/node_modules/better-sqlite3');const d=new D('$TEST/portfolio.db',{readonly:true});console.log(d.prepare('select id,title,status from films order by id desc limit 5').all());console.log(d.prepare('select count(*) n from projects').get())"
sudo ls -lR "$TEST/uploads" | head -30
```

Clean up when finished: `sudo rm -rf "$TEST"` (only this temporary folder; `restore extract` creates it with mode `0700` owned by `ioesspie`).

### 11.2 Production database restore (manual, with a short outage)

Use when the live database is lost or damaged. Allow ~10 minutes. The website will be unavailable (Nginx shows 502) between steps 3 and 7.

**1. Compare backup and live data (read-only):**

```bash
sudo -u ioesspie "$BK" restore plan "$ID"
```

It prints row counts and the newest content timestamps. If the live database is missing or corrupted, it prints `Live DB integrity: PROBLEM (...)` without crashing. If it says **WARNING: the LIVE database contains newer content** (exit code 3), restoring *will discard* those newer changes. Stop and think; choose a newer backup, or accept the loss knowingly.

**2. Make a safety backup of the current state** (skip only if the live database is too damaged to read):

```bash
sudo systemctl start ioesspie-backup.service
sudo -u ioesspie "$BK" list | tail -2             # note the new ID: this is your "pre-restore" set
```

**3. Stop the application** (this lets SQLite close cleanly and removes the WAL/SHM files):

```bash
sudo systemctl stop ioesspie.service
sudo ls -l /var/lib/ioesspie/                     # portfolio.db-wal / -shm should be gone now
```

**4. Move the current database aside – do not delete it** (moves `portfolio.db`, and any leftover `-wal`/`-shm`, together):

```bash
TS=$(date +%Y%m%d-%H%M%S)
sudo -u ioesspie mkdir -m 0700 /var/lib/ioesspie/pre-restore-$TS
sudo -u ioesspie sh -c "mv /var/lib/ioesspie/portfolio.db* /var/lib/ioesspie/pre-restore-$TS/"
sudo ls -l /var/lib/ioesspie/pre-restore-$TS/
```

An old `-wal` file next to a restored database would corrupt it or resurrect old data, which is why all three files move together.

**5. Install the validated snapshot** (copy to a temporary name, verify, then rename atomically):

```bash
SET=/var/backups/ioesspie/sets/$ID
sudo -u ioesspie "$BK" validate "$ID" --deep                       # must say VALID
sudo -u ioesspie cp "$SET/portfolio.db" /var/lib/ioesspie/portfolio.db.restoring
sudo -u ioesspie chmod 600 /var/lib/ioesspie/portfolio.db.restoring
sudo -u ioesspie node -e "const D=require('/var/www/ioesspie/app/node_modules/better-sqlite3');const d=new D('/var/lib/ioesspie/portfolio.db.restoring',{readonly:true});console.log('integrity:',d.pragma('integrity_check',{simple:true}))"
sudo -u ioesspie mv /var/lib/ioesspie/portfolio.db.restoring /var/lib/ioesspie/portfolio.db
sudo ls -l /var/lib/ioesspie/                                      # owner ioesspie; same mode as before
```

Must print `integrity: ok`. (If the old file had another owner/mode – see `ls -l /var/lib/ioesspie/pre-restore-$TS/` – match it with `sudo chown`/`chmod`.)

**6. Restore the matching uploads if needed** – see 11.3 (do it now, while the app is stopped, if uploads are lost too).

**7. Start and verify:**

```bash
sudo systemctl start ioesspie.service
systemctl status ioesspie.service --no-pager
sudo journalctl -u ioesspie.service -n 30 --no-pager
curl -s http://127.0.0.1:3000/api/films | head -c 300; echo
curl -sI http://127.0.0.1:3000/ | head -1
```

Then open the public site and log in to the Admin GUI; check a few reviews/tracks/projects and that images/audio load. (The restored database contains the sessions from backup time; if admin login is rejected simply log in again.)

**Rollback** (if the restored database is wrong): stop the app, put the previous files back, start:

```bash
sudo systemctl stop ioesspie.service
sudo -u ioesspie mkdir -m 0700 /var/lib/ioesspie/failed-restore-$TS
sudo -u ioesspie sh -c "mv /var/lib/ioesspie/portfolio.db* /var/lib/ioesspie/failed-restore-$TS/"
sudo -u ioesspie sh -c "mv /var/lib/ioesspie/pre-restore-$TS/portfolio.db* /var/lib/ioesspie/"
sudo systemctl start ioesspie.service
```

Keep `pre-restore-*` folders until you are sure everything is right; remove them manually afterwards.

### 11.3 Production uploads restore

Restoring the uploads of the **same backup ID** as the database keeps every database reference valid. Do this with the app stopped (3 above).

*Full replacement (uploads lost or damaged):* extract to a side folder, verify, then swap folders.

```bash
TS=${TS:-$(date +%Y%m%d-%H%M%S)}
sudo -u ioesspie mkdir -m 0700 /var/lib/ioesspie/uploads.restoring
sudo -u ioesspie tar -xzpf /var/backups/ioesspie/sets/$ID/uploads.tar.gz -C /var/lib/ioesspie/uploads.restoring --no-same-owner
sudo -u ioesspie "$BK" restore extract "$ID" --dest /var/tmp/uploads-check-$TS     # optional second verification (isolated)
# swap (the old folder is kept, not deleted):
sudo -u ioesspie mv /var/lib/ioesspie/uploads /var/lib/ioesspie/uploads.pre-restore-$TS
sudo -u ioesspie mv /var/lib/ioesspie/uploads.restoring /var/lib/ioesspie/uploads
sudo ls -l /var/lib/ioesspie/uploads
```

Uploads rollback: `mv uploads uploads.failed-$TS` then `mv uploads.pre-restore-$TS uploads`.

*Only some files are missing* (e.g. a few images deleted by mistake): add the missing files without touching existing ones (works while the app runs):

```bash
sudo -u ioesspie tar -xzpf /var/backups/ioesspie/sets/$ID/uploads.tar.gz -C /var/lib/ioesspie/uploads --no-same-owner --skip-old-files
```

Files uploaded after the backup are not in it; with this "add missing only" method they are left alone.

### 11.4 Verify a restore

* Database: `integrity: ok` (step 5), `restore plan` (11.2) shows no unexpected differences, site and Admin GUI work.
* Uploads: re-run `sudo -u ioesspie "$BK" restore extract "$ID" --dest /var/tmp/check-$(date +%s)` on the same ID and compare file counts with `find /var/lib/ioesspie/uploads -type f | wc -l` (expect the manifest's `file_count` plus anything uploaded since), and open some pages with images/audio.
* Logs: `sudo journalctl -u ioesspie.service -n 50 --no-pager` shows no errors.

## 12. Handling failures

| Symptom | Likely cause | What to do |
|---|---|---|
| `Cannot read env file … (EACCES)` / `(ENOENT)` | `/etc/ioesspie/portfolio.env` or `backup.env` missing or unreadable by `ioesspie` | Check `ls -la /etc/ioesspie`; fix with `sudo chown root:ioesspie /etc/ioesspie/portfolio.env && sudo chmod 0640 /etc/ioesspie/portfolio.env`. |
| `Database not found or inaccessible` | wrong `DB_PATH`, permissions | `ls -l /var/lib/ioesspie`; `systemctl cat ioesspie-backup.service`; check `DB_PATH` in `/etc/ioesspie/portfolio.env`. Nothing was created or changed. |
| `database disk image is malformed` / `integrity_check failed` | the live database (or the snapshot) is damaged | Do **not** stop or overwrite anything. The last valid set is still in `sets/`. Run `validate --all --deep`, then consider restore 11.2 from the newest valid set. |
| `missing expected table(s)` | `DB_PATH` points at an empty/wrong DB | Fix the path. |
| `Not enough free disk space` | disk almost full | Section 10. Nothing was deleted. |
| `Another backup/maintenance run is active` (exit 75) | a backup is already running | Wait; check `systemctl status`. A stale lock from a crash heals itself on the next run. |
| `Upload "…" is referenced by the database but was skipped` | a file was being uploaded exactly during the run | Just run again. |
| `status` says "last successful backup is N h old" | timer disabled/server was off/runs failing | `systemctl list-timers`, `journalctl -u ioesspie-backup -p err`. |
| Unit fails with `status=226/NAMESPACE` or `Failed to set up mount namespacing` | `/var/backups/ioesspie` missing or `ReadWritePaths` wrong | Step 3.2; check paths in the unit. |
| `tar: … Cannot stat: Function not implemented` | `RestrictSUIDSGID=true` blocking `openat2()` in newer systemd/glibc | Ensure `RestrictSUIDSGID=true` is omitted from `/etc/systemd/system/ioesspie-backup.service` (already omitted in `deploy/systemd/ioesspie-backup.service`), then `sudo systemctl daemon-reload`. |
| `EACCES` / permission denied | wrong owner of `/var/backups/ioesspie` | `sudo chown -R ioesspie:ioesspie /var/backups/ioesspie; sudo chmod 700 /var/backups/ioesspie` |
| A set in `sets/` shows INVALID | disk corruption or manual change | Do not delete it. `sudo -u ioesspie mv /var/backups/ioesspie/sets/<ID> /var/backups/ioesspie/quarantine/` after making sure another valid set exists (and, once Task 2 exists, that OCI/MacBook hold a good copy). |

Every failed backup run inside `createBackup()` leaves a small record in `failed/` and `status.json`, removes its temporary files and never removes an older valid set. (Configuration, permission, or systemd mount-namespace failures happen earlier and appear in `journalctl` / `systemctl status`.)

## 13. SQLite WAL considerations

* The app sets `journal_mode=WAL` (`server/db.js`). Committed data may live only in `portfolio.db-wal` until a checkpoint. **Copying `portfolio.db` alone while the app runs can lose recent changes or produce a torn file** – this is why the tool uses the Online Backup API and never `cp`.
* `-wal` and `-shm` belong to the live database only. Backups contain none of them (the snapshot is converted to `journal_mode=DELETE`); validation rejects a set that contains one.
* When restoring, **move `portfolio.db`, `-wal` and `-shm` away together** and never leave an old `-wal` beside a restored database (11.2 step 4).
* The backup opens the live database read-only, so it never checkpoints, truncates or resets the WAL. It does need write access to the database *directory* because SQLite must open the `-shm` file; the unit grants exactly that and nothing else.
* Offline copies are safe only if the app is stopped first (clean shutdown checkpoints the WAL) – and even then use the tool.

## 14. Task 2: Off-Site Backups (OCI & MacBook)

Task 2 is implemented in Git using a zero-dependency pure Node.js OCI Object Storage client (`scripts/backup/lib/oci.js`) — the `oci` CLI is **not** required on either Oracle or macOS:

* **Task 2A (`scripts/backup/transfer-oci.js`):** Uploads pending valid sets from `/var/backups/ioesspie/sets/` to OCI Object Storage (`<OCI_PREFIX>/<backup_id>/`) in strict order (`uploads.tar.gz` → `portfolio.db` → `manifest.json` → `SHA256SUMS` last), reads back `SHA256SUMS` + verifies `HEAD` size/Content-MD5 for all 4 objects, records `state/<id>.oci.json`, and enforces cloud retention (`OCI_KEEP_SETS=5`).
* **Task 2B (`scripts/backup/pull-macbook.js`):** Strictly **read-only** against OCI (`OCI_AUTH_MODE=api_key`, never calls `PUT`/`DELETE`). Lists complete remote sets, downloads missing sets into `tmp/<id>.partial/`, runs `validateSet(..., { deep: true })`, atomically renames to `sets/<id>/`, and enforces MacBook retention (`MACBOOK_KEEP_SETS=5`).

### 14.1 Manual OCI Console setup

Perform these steps once in the OCI Console (no credentials or OCIDs are ever committed to Git):

1. **Create a private Object Storage bucket:**
   * **Storage → Object Storage → Buckets → Create Bucket** (Standard tier, **Private** visibility, default OCI server-side encryption enabled).
   * Note your **Region** (e.g. `eu-frankfurt-1`), **Namespace**, and **Bucket Name**.
2. **Oracle VM authentication (Instance Principal — recommended, zero static keys on disk):**
   * Create a **Dynamic Group** (e.g. `ioesspie-vm-dg`) with matching rule:
     ```text
     instance.id = '<your-oracle-vm-instance-ocid>'
     ```
   * Create an **IAM Policy** in the compartment containing the bucket:
     ```text
     Allow dynamic-group ioesspie-vm-dg to manage objects in compartment <compartment> where all {target.bucket.name='<your-bucket>', any {request.permission='OBJECT_CREATE', request.permission='OBJECT_READ', request.permission='OBJECT_INSPECT', request.permission='OBJECT_DELETE', request.permission='OBJECT_OVERWRITE'}}
     ```
3. **MacBook authentication (read-only IAM user + API key):**
   * Create a dedicated IAM user (e.g. `ioesspie-backup-readonly`) and group (e.g. `ioesspie-backup-readers`).
   * Create an **IAM Policy** granting **read-only** access strictly to the backup bucket:
     ```text
     Allow group ioesspie-backup-readers to read objects in compartment <compartment> where all {target.bucket.name='<your-bucket>', any {request.permission='OBJECT_INSPECT', request.permission='OBJECT_READ'}}
     ```
   * Generate an **API Key** for `ioesspie-backup-readonly`, save the private key on your MacBook at `~/.oci/ioesspie_readonly.pem` (`chmod 0600`), and record the Tenancy OCID, User OCID, and Key Fingerprint.
4. **MacBook disk encryption:** Ensure **macOS FileVault** is enabled (System Settings → Privacy & Security → FileVault) to protect downloaded database and upload backups at rest.

### 14.2 Oracle VM transfer installation (manual)

After Task 1 (`ioesspie-backup.{service,timer}`) is installed on Oracle:

```bash
# 1. Install OCI transfer config (0640 root:ioesspie) and edit OCI_REGION, OCI_NAMESPACE, OCI_BUCKET
sudo install -o root -g ioesspie -m 0640 /var/www/ioesspie/app/deploy/oci-transfer.env.example /etc/ioesspie/oci-transfer.env
sudo nano /etc/ioesspie/oci-transfer.env

# 2. Install systemd transfer unit & timer (daily 03:20 UTC + every 6h retry)
sudo install -o root -g root -m 0644 /var/www/ioesspie/app/deploy/systemd/ioesspie-backup-transfer.service /etc/systemd/system/
sudo install -o root -g root -m 0644 /var/www/ioesspie/app/deploy/systemd/ioesspie-backup-transfer.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemd-analyze verify /etc/systemd/system/ioesspie-backup-transfer.service /etc/systemd/system/ioesspie-backup-transfer.timer

# 3. Dry-run and test a real upload before enabling staging pruning
sudo -u ioesspie /usr/bin/node /var/www/ioesspie/app/scripts/backup/transfer-oci.js \
  --require-env-from /etc/ioesspie/portfolio.env \
  --env-from /etc/ioesspie/backup.env \
  --require-env-from /etc/ioesspie/oci-transfer.env --dry-run
sudo systemctl start ioesspie-backup-transfer.service
sudo journalctl -u ioesspie-backup-transfer.service -n 50 --no-pager

# 4. Enable the transfer timer
sudo systemctl enable --now ioesspie-backup-transfer.timer
systemctl list-timers ioesspie-backup-transfer.timer --no-pager
```

5. **Switch `/etc/ioesspie/backup.env` to require OCI verification:** Once at least one transfer succeeds and `state/<id>.oci.json` is recorded, update `/etc/ioesspie/backup.env`:
   ```ini
   BACKUP_REQUIRED_DESTINATIONS=oci
   BACKUP_LOCAL_KEEP=2
   ```
   From that point on, local staging on Oracle retains the newest 2 valid sets and prunes older sets **only** after OCI verification succeeds.

### 14.3 MacBook `launchd` installation & verification (manual)

On your MacBook (requires Node.js `>=20` and `npm install` in the repository so `better-sqlite3` is available for `--deep` validation):

```bash
# 1. Create private config and fill in OCI_REGION, OCI_NAMESPACE, OCI_BUCKET, OCIDs, fingerprint, key path & MACBOOK_BACKUP_DIR
mkdir -p -m 0700 ~/.config/ioesspie ~/.oci
install -m 0600 deploy/macbook-pull.env.example ~/.config/ioesspie/macbook-pull.env
chmod 0600 ~/.oci/ioesspie_readonly.pem
nano ~/.config/ioesspie/macbook-pull.env

# 2. Verify with a dry-run, then run your first real pull
npm run backup:pull -- --dry-run
npm run backup:pull
npm run backup:pull:status

# 3. Install and load the macOS LaunchAgent (edit paths & `which node` first!)
cp deploy/launchd/com.ioesspie.backup-pull.plist ~/Library/LaunchAgents/com.ioesspie.backup-pull.plist
chmod 0644 ~/Library/LaunchAgents/com.ioesspie.backup-pull.plist
nano ~/Library/LaunchAgents/com.ioesspie.backup-pull.plist

launchctl bootstrap "gui/$(id -u)" ~/Library/LaunchAgents/com.ioesspie.backup-pull.plist
launchctl kickstart -k "gui/$(id -u)/com.ioesspie.backup-pull"
tail -n 50 ~/Library/Logs/ioesspie-backup-pull.log ~/Library/Logs/ioesspie-backup-pull.err.log
```

The LaunchAgent runs daily at `06:00` local time **and** on login (`RunAtLoad=true`) so missed runs while asleep catch up automatically. Concurrent runs are prevented by `pull-macbook.lock` (exit `75`).

### 14.4 Disaster Recovery Runbooks

#### Recovery A — Oracle VM lost, OCI Object Storage available

1. **Provision a replacement Ubuntu ARM64 VM** and install Node.js 22 LTS, Nginx, system user `ioesspie`, `/var/www/ioesspie/app` (`npm ci --omit=dev`), `/var/lib/ioesspie/`, `/etc/ioesspie/portfolio.env`, and `ioesspie.service` (keep `ioesspie.service` **stopped**).
2. **Download the latest complete set from OCI** to a temporary directory on the replacement VM (or pull on your MacBook with `npm run backup:pull` and `scp` it over; alternatively run `pull-macbook.js` on the VM with `MACBOOK_BACKUP_DIR=/var/tmp/oci-recovery` and an `api_key` env file):
   ```bash
   # Example on the replacement VM using an API-key env file pointing MACBOOK_BACKUP_DIR=/var/tmp/oci-recovery:
   node /var/www/ioesspie/app/scripts/backup/pull-macbook.js --require-env-from /tmp/recovery-pull.env
   ls -la /var/tmp/oci-recovery/sets/
   ```
3. **Deep-validate and isolated-extract the chosen `<ID>`:**
   ```bash
   ID=<backup_id>
   SET=/var/tmp/oci-recovery/sets/$ID
   node /var/www/ioesspie/app/scripts/backup/backup.js validate "$SET" --deep
   node /var/www/ioesspie/app/scripts/backup/restore.js extract "$SET" --dest /var/tmp/restore-verify
   ```
4. **Restore SQLite DB and uploads into `/var/lib/ioesspie/`:**
   ```bash
   sudo systemctl stop ioesspie.service || true
   sudo install -d -o ioesspie -g ioesspie -m 0750 /var/lib/ioesspie /var/lib/ioesspie/uploads
   sudo rm -f /var/lib/ioesspie/portfolio.db-wal /var/lib/ioesspie/portfolio.db-shm
   sudo install -o ioesspie -g ioesspie -m 0600 /var/tmp/restore-verify/portfolio.db /var/lib/ioesspie/portfolio.db
   sudo -u ioesspie tar -xzpf "$SET/uploads.tar.gz" -C /var/lib/ioesspie/uploads --no-same-owner
   ```
5. **Start and verify:**
   ```bash
   sudo systemctl start ioesspie.service
   systemctl status ioesspie.service --no-pager
   curl -s http://127.0.0.1:3000/api/films | head -c 300; echo
   curl -sI http://127.0.0.1:3000/ | head -1
   ```
   Open `https://iancujelea.com` and `/admin`, verify reviews, tracks, images, and audio, then remove `/var/tmp/oci-recovery` and `/var/tmp/restore-verify` and re-attach the replacement VM to the OCI Dynamic Group.

#### Recovery B — Oracle VM and OCI unavailable, MacBook available (fully offline)

Requires **zero** access to the original Oracle VM or OCI Object Storage.

1. **On your MacBook, choose and deep-validate the newest local set:**
   ```bash
   ls -la ~/Backups/ioesspie-portfolio-oci/sets/
   ID=<backup_id>
   SET=~/Backups/ioesspie-portfolio-oci/sets/$ID
   node scripts/backup/backup.js validate "$SET" --deep
   node scripts/backup/restore.js extract "$SET" --dest /tmp/mac-restore-check
   ```
2. **Transfer the validated set directory to the replacement server:**
   ```bash
   scp -r "$SET" ubuntu@<new-server-ip>:/var/tmp/
   ```
3. **On the replacement server (with `ioesspie.service` stopped), re-validate and restore:**
   ```bash
   ID=<backup_id>
   SET=/var/tmp/$ID
   node /var/www/ioesspie/app/scripts/backup/backup.js validate "$SET" --deep
   sudo install -d -o ioesspie -g ioesspie -m 0750 /var/lib/ioesspie /var/lib/ioesspie/uploads
   sudo rm -f /var/lib/ioesspie/portfolio.db-wal /var/lib/ioesspie/portfolio.db-shm
   sudo install -o ioesspie -g ioesspie -m 0600 "$SET/portfolio.db" /var/lib/ioesspie/portfolio.db
   sudo -u ioesspie tar -xzpf "$SET/uploads.tar.gz" -C /var/lib/ioesspie/uploads --no-same-owner
   sudo -u ioesspie node -e "const D=require('/var/www/ioesspie/app/node_modules/better-sqlite3');const d=new D('/var/lib/ioesspie/portfolio.db',{readonly:true});console.log('integrity:',d.pragma('integrity_check',{simple:true}))"
   ```
4. **Start `ioesspie.service` and verify** (same as Recovery A step 5), then clean up `/var/tmp/$ID` and `/tmp/mac-restore-check`.

## Appendix – quick command reference

Local macOS (project root):

```bash
npm run test:backup        # automated tests (Task 1 + Task 2A + Task 2B + route), temp folders only
npm run backup             # create a backup of the LOCAL database + uploads (requires .env.backup.local)
npm run backup:list
npm run backup:status
npm run backup:validate    # latest set; add -- --deep for a full check
npm run backup:pull        # pull missing complete sets from OCI to MacBook (requires ~/.config/ioesspie/macbook-pull.env)
npm run backup:pull:status # inspect MacBook pull status
```

Oracle server:

```bash
BK=/var/www/ioesspie/app/scripts/backup/ioesspie-backup
sudo systemctl start ioesspie-backup.service           # local backup now
sudo systemctl start ioesspie-backup-transfer.service  # OCI upload now
sudo -u ioesspie "$BK" status                          # local staging health
sudo -u ioesspie "$BK" list                            # local sets
sudo -u ioesspie "$BK" validate --all --deep           # verify everything
sudo -u ioesspie "$BK" restore extract "$ID" --dest /var/tmp/rt-test    # isolated restore test
sudo -u ioesspie "$BK" restore plan "$ID"              # backup vs live comparison
sudo -u ioesspie /usr/bin/node /var/www/ioesspie/app/scripts/backup/transfer-oci.js status \
  --require-env-from /etc/ioesspie/portfolio.env --env-from /etc/ioesspie/backup.env
sudo journalctl -u ioesspie-backup.service -u ioesspie-backup-transfer.service -n 50 --no-pager
```
