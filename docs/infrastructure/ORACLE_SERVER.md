# Oracle Cloud Infrastructure & Hosting Architecture — Ioesspie

This document explains the intended Oracle Cloud Infrastructure (OCI) hosting architecture, filesystem layout, systemd services, security model, networking, and operational/recovery procedures for the Ioesspie portfolio website.

> **Verification status:** Live production Oracle VM facts below (OS, Node.js, systemd, tar, disk, `ioesspie` user, `ioesspie.service`, `/etc/ioesspie/portfolio.env`, Nginx/SSL, and absence of `oci` CLI) and the **full Task 1 & Task 2 backup stack** (`ioesspie.service`, `ioesspie-backup.{service,timer}`, `ioesspie-backup-transfer.{service,timer}`, `50-ioesspie-backup.rules`, Nginx `900s` timeout on `/api/admin/backup`, OCI Instance Principal transfer, and MacBook `launchd` pull + offline restore) are **deployed and verified live**. Earlier Task 1 unit/Polkit integration tests were also verified on a separate UTM Ubuntu 26.04 ARM64 VM (Node.js 22.22.1, systemd 259).

---

## 1. Oracle Cloud VM Overview

| Attribute | Value / Observation | Status |
|---|---|---|
| **Provider** | Oracle Cloud Infrastructure (OCI) | Verified (live) |
| **Architecture / Shape** | `aarch64` (ARM64) — `VM.Standard.A1.Flex` (2 OCPUs, 12 GB RAM) | Architecture verified; shape intended |
| **Operating System** | Ubuntu 24.04.5 LTS (`aarch64`) | Verified (read-only SSH) |
| **Runtime & Core Tools** | `/usr/bin/node` v22.23.4, `systemd 255`, `GNU tar 1.35` | Verified (read-only SSH) |
| **Timezone** | `Etc/UTC` | Verified (read-only SSH) |
| **Disk & Live Data** | 45G total (~42G free); live uploads ~15M; live DB in WAL mode | Verified (read-only SSH) |
| **OCI CLI (`oci`)** | Not installed (pure Node.js client in `scripts/backup/lib/oci.js` used instead) | Verified (read-only SSH) |
| **Domain** | `iancujelea.com` | Verified (Nginx live) |
| **Dev/Test VM (for comparison)** | UTM Ubuntu 26.04 ARM64, Node.js 22.22.1, systemd 259 | Verified during Task 1 dev |

*(No OCIDs, IP addresses, hostnames, or SSH credentials are stored or invented in this repository.)*

---

## 2. Server Filesystem Architecture

Layout expected by [`deploy/systemd/ioesspie.service`](../../deploy/systemd/ioesspie.service), [`deploy/systemd/ioesspie-backup.service`](../../deploy/systemd/ioesspie-backup.service), [`deploy/backup.env.example`](../../deploy/backup.env.example), and [`docs/BACKUP_GUIDE.md`](../BACKUP_GUIDE.md):

| Path | Purpose | Owner:Group | Mode | Access by `ioesspie.service` |
|---|---|---|---|---|
| `/var/www/ioesspie/app` | Application source code (Git checkout) | `root:ioesspie` | `0755` dirs / `0644` files | Read/execute only (`ProtectSystem=strict`) |
| `/var/lib/ioesspie/portfolio.db` | Persistent SQLite database (+ `-wal`/`-shm`) | `ioesspie:ioesspie` | `0750` dir | Read/write (`ReadWritePaths=/var/lib/ioesspie`) |
| `/var/lib/ioesspie/uploads` | Uploaded images & audio | `ioesspie:ioesspie` | `0750` dir | Read/write (`ReadWritePaths=/var/lib/ioesspie`) |
| `/var/backups/ioesspie` | Local backup staging (`sets/`, `tmp/`, `state/`, `failed/`, `quarantine/`) | `ioesspie:ioesspie` | `0700` | **Hidden** (`InaccessiblePaths=-/var/backups/ioesspie`) |
| `/etc/ioesspie/` | Server config directory (outside Git) | `root:ioesspie` | `0750` | Read-only |
| `/etc/ioesspie/portfolio.env` | App secrets + `DB_PATH`, `UPLOADS_DIR`, `NODE_ENV`, `ADMIN_BACKUP_MODE` | `root:ioesspie` | `0640` | Read via systemd `EnvironmentFile=` |
| `/etc/ioesspie/backup.env` | Non-secret `BACKUP_*` overrides | `root:ioesspie` | `0640` | Not read by app; read by `backup.js` |

**Key isolation rules:**
- Persistent data (`/var/lib/ioesspie`) lives outside `/var/www/ioesspie/app` so code updates never touch the database or uploads.
- Both `server/db.js` and `server/routes/upload.js` default to `./data/portfolio.db` and `./uploads` if `DB_PATH` / `UPLOADS_DIR` are unset, so `/etc/ioesspie/portfolio.env` **must** set both explicitly in production.
- `/var/backups/ioesspie` is outside the web root, never served by Nginx, and hidden from the web app process.

---

## 3. Application Runtime

- **Runtime:** `/usr/bin/node` v22.23.4 on Ubuntu 24.04.5 LTS (`aarch64`), `systemd 255`, `GNU tar 1.35`, timezone `Etc/UTC` (verified via read-only SSH).
- **Process:** `server/index.js` running Express + `better-sqlite3` (SQLite WAL mode, verified live) + `express-session` (`SQLiteSessionStore`).
- **Service user:** Unprivileged system account `ioesspie` (`uid=107`, verified live; `--no-create-home --shell /usr/sbin/nologin`), never `root`.
- **Service status:** `ioesspie.service` is active on Oracle; `/etc/ioesspie/portfolio.env` (`0640 root:ioesspie`) already sets `DB_PATH=/var/lib/ioesspie/portfolio.db` and `UPLOADS_DIR=/var/lib/ioesspie/uploads` (verified via read-only SSH).
- **Working directory:** `/var/www/ioesspie/app`.
- **Listening address:** `HOST=127.0.0.1`, `PORT=3000` (loopback only, behind Nginx).
- **Environment loading:** `ioesspie.service` loads `/etc/ioesspie/portfolio.env` via `EnvironmentFile=`. *(Note: CLI maintenance scripts `server/seed.js`, `server/importDefaults.js`, and `server/setPassword.js` load `<project>/.env` by default; on Oracle, pass `DB_PATH=/var/lib/ioesspie/portfolio.db` explicitly when running them.)*
- **Supervision & logging:** `Restart=on-failure` (`RestartSec=5`, `TimeoutStopSec=15`), logs to `journald` with `SyslogIdentifier=ioesspie`.

---

## 4. Systemd Architecture

All five units/timers from `deploy/systemd/` are **installed, enabled, and verified live on Oracle**.

### `ioesspie.service` ([template](../../deploy/systemd/ioesspie.service)) — *deployed & active*
- Runs the Express web app (`Type=simple`) as `ioesspie:ioesspie` with D-Bus/Polkit access and `/var/backups/ioesspie` hidden.
- `After=network.target local-fs.target dbus.service polkit.service` (D-Bus + Polkit needed for dashboard-triggered backups).
- `ReadWritePaths=/var/lib/ioesspie`, `InaccessiblePaths=-/var/backups/ioesspie`.

### `ioesspie-backup.service` ([template](../../deploy/systemd/ioesspie-backup.service)) — *deployed & verified*
- `Type=oneshot` running `scripts/backup/backup.js --require-env-from /etc/ioesspie/portfolio.env --env-from /etc/ioesspie/backup.env create`.
- Deliberately **not** tied to `ioesspie.service` (backups must still work if the web app is down, and backups never stop/restart the web app).
- Resource limits: `Nice=19`, `IOSchedulingClass=idle`, `CPUQuota=50%`, `MemoryHigh=384M`, `MemoryMax=512M`, `TimeoutStartSec=1h`.
- `ReadWritePaths=/var/backups/ioesspie /var/lib/ioesspie` (DB dir needs write access for SQLite `-shm` even on a read-only connection) and `ReadOnlyPaths=/var/lib/ioesspie/uploads`.
- `backup.js` reads **only** `DB_PATH`, `UPLOADS_DIR`, and `BACKUP_*` from the env files; app secrets never enter its environment.

### `ioesspie-backup.timer` ([template](../../deploy/systemd/ioesspie-backup.timer)) — *deployed & enabled*
- Triggers `ioesspie-backup.service` daily at `03:00` UTC (`OnCalendar=*-*-* 03:00:00`; server timezone verified as `Etc/UTC`).
- `Persistent=true` (catches up missed runs after downtime), `RandomizedDelaySec=300` (5-minute jitter), `AccuracySec=1min`.

### `ioesspie-backup-transfer.service` & `ioesspie-backup-transfer.timer` ([service](../../deploy/systemd/ioesspie-backup-transfer.service) · [timer](../../deploy/systemd/ioesspie-backup-transfer.timer)) — *deployed, enabled & verified*
- `Type=oneshot` running `scripts/backup/transfer-oci.js` as `ioesspie:ioesspie` with `--require-env-from /etc/ioesspie/portfolio.env --env-from /etc/ioesspie/backup.env --require-env-from /etc/ioesspie/oci-transfer.env`.
- Uses pure Node.js OCI Instance Principal authentication (`scripts/backup/lib/oci.js`); does not require the `oci` CLI (verified not installed on Oracle).
- Timer runs at `03:20`, `09:20`, `15:20`, `21:20` UTC (`Persistent=true`, `RandomizedDelaySec=120`) to upload after daily backups and retry failed transfers independently.

---

## 5. Security Architecture

- **Linux users & permissions:** Dedicated `ioesspie` user; app code owned by `root:ioesspie` (`0755`/`0644`) so a compromised web process cannot overwrite `server/` or `scripts/backup/`; `/var/backups/ioesspie` is `0700` owned by `ioesspie`.
- **Systemd sandboxing:** Both services use `NoNewPrivileges=true`, `PrivateTmp=true`, `ProtectSystem=strict`, `ProtectHome=true`, `PrivateDevices=true`, `ProtectKernelTunables=true`, `ProtectControlGroups=true`, `LockPersonality=true`.
  - **Compatibility finding (`RestrictSUIDSGID=true`):** Omitted from both unit templates because testing on Ubuntu 26.04 ARM64 / glibc 2.43 showed systemd's seccomp filter under `RestrictSUIDSGID=true` rejects `openat2()` with `ENOSYS`, breaking GNU `tar` 1.35.
  - **`PrivateUsers=true` omitted in `ioesspie.service`:** Required so `polkitd` sees the real `subject.user === "ioesspie"`.
- **Polkit ([`deploy/polkit/50-ioesspie-backup.rules`](../../deploy/polkit/50-ioesspie-backup.rules)):**
  - Grants `ioesspie` permission to `start` **only** `ioesspie-backup.service` over system D-Bus (no sudo, no shell, no other units, no stop/restart).
  - Must be installed at `/etc/polkit-1/rules.d/50-ioesspie-backup.rules` with mode **`0644`** (on Ubuntu, `polkitd` runs unprivileged and silently ignores `0600 root:root` rules).
- **Secrets:** Stored only in `/etc/ioesspie/portfolio.env` (`0640 root:ioesspie`), never in Git or `backup.env`.

---

## 6. Nginx & Networking

**Live traffic flow:** `Internet → Cloudflare (DNS / Proxy / HTTPS) → Oracle Public IP → Nginx → 127.0.0.1:3000 (Express)`

- **Node.js binding:** `HOST=127.0.0.1`, `PORT=3000`, `NODE_ENV=production` (enables `app.set('trust proxy', 1)` and `Secure` cookies).
- **Nginx configuration (verified via read-only SSH):**
  - Live on `iancujelea.com` with Cloudflare Origin SSL (`/etc/ssl/cloudflare/iancujelea.pem`) and `client_max_body_size 25M` (accommodates 20 MB audio uploads + multipart overhead).
  - Reverse proxies to `http://127.0.0.1:3000` with `Host`, `X-Real-IP`, `X-Forwarded-For`, `X-Forwarded-Proto`.
  - `location = /api/admin/backup` configured with `proxy_read_timeout 900s` and `proxy_send_timeout 900s` (deployed & `nginx -t` verified).
- **Firewall:** Only SSH (22) and HTTP/HTTPS (80/443) exposed publicly; port 3000 stays bound to loopback.

---

## 7. DNS, Domain & External Services

- **Domain:** `iancujelea.com` (intended).
- **Cloudflare:** Intended for DNS, proxying, HTTPS, and planned Email Routing.
- **Resend (`RESEND_API_KEY`):** Server-side HTTP API used by `POST /api/contact` to deliver contact form submissions to `CONTACT_TO_EMAIL`.
- **Cloudflare Turnstile (`TURNSTILE_SITE_KEY`, `TURNSTILE_SECRET_KEY`):** Managed CAPTCHA protecting `/api/contact`.
- **TMDB (`TMDB_API_KEY`):** Optional server-side movie lookup in Admin → New review.

*(Specific DNS records — SPF, DKIM, DMARC, MX, CNAME, A/AAAA — are not stored in this repository and must be verified in the Cloudflare / Resend dashboards.)*

---

## 8. Backup & Disaster-Recovery Architecture

- **Deployed and live-verified on Oracle VM, OCI Object Storage, and MacBook:**
  - **Task 1 (Local Server Staging):** SQLite Online Backup API (`db.backup()`, read-only, WAL-safe), `uploads.tar.gz` with `mtime` cutoff, `manifest.json` (v1), `SHA256SUMS`, `--deep` validation, atomic `backup.lock`, staging retention, `restore.js` (`extract` & `plan`), systemd timer, and Admin dashboard trigger. See [`../progress/task-1-server-backups.md`](../progress/task-1-server-backups.md).
  - **Task 2 (Off-Site Three-Location Strategy — OCI Object Storage & MacBook):** Pure Node.js OCI client (`scripts/backup/lib/oci.js`, no `oci` CLI needed), Oracle VM → OCI uploader (`scripts/backup/transfer-oci.js` + `ioesspie-backup-transfer.{service,timer}`), read-only OCI → MacBook puller (`scripts/backup/pull-macbook.js` + `deploy/launchd/com.ioesspie.backup-pull.plist`), 5-set retention per remote destination, and Recovery A / Recovery B runbooks. See [`../BACKUP_GUIDE.md`](../BACKUP_GUIDE.md) §14 and [`../progress/task-2-offsite-backups.md`](../progress/task-2-offsite-backups.md).

---

## 9. Deployment & Maintenance Commands

### Production Deploy (`npm run deploy:oracle`)

Routine updates to the live Oracle VM are automated by [`scripts/deploy-oracle.sh`](../../scripts/deploy-oracle.sh) (run locally from the MacBook over SSH alias `oracle`, overridable via `DEPLOY_HOST`). Initial one-time VM provisioning is documented in [`../BACKUP_GUIDE.md`](../BACKUP_GUIDE.md) §3.

**Normal workflow:**
1. Develop and commit on `development`.
2. Merge `development` into `main` and push `main` to `origin`.
3. Preview or deploy from the MacBook:
   ```bash
   npm run deploy:oracle -- --dry-run   # read-only preview
   npm run deploy:oracle                # live deploy
   ```

**What the script does:**
1. **Local pre-flight:** Refuses if the local working tree is dirty or local `main` does not match `origin/main` after `git fetch`; runs `npm test` and `npm run test:backup` (unless `--skip-tests`).
2. **Remote state check:** Refuses if `/var/www/ioesspie/app` is dirty, not on `main`, or diverged from `origin/main`. Exits cleanly if already up to date (unless `--force-units` or `--restart`).
3. **Pre-deploy safety backup:** Starts `ioesspie-backup.service` and aborts if it fails.
4. **Update & conditional installs:** Fast-forwards `origin/main` as `ioesspie`, runs `npm ci --omit=dev` (with `HOME=/tmp`) only if `package.json` or `package-lock.json` changed, and reinstalls explicit `deploy/systemd/*` + `deploy/polkit/50-ioesspie-backup.rules` (`0644 root:root`) + `systemctl daemon-reload` + `systemd-analyze verify` only if those files changed (or `--force-units`).
5. **Restart & health checks:** Restarts `ioesspie.service`, retries for ~15 s until `systemctl is-active`, `http://127.0.0.1:3000/`, and `http://127.0.0.1:3000/api/settings` all return `200`, then verifies `https://iancujelea.com` returns `200` from the MacBook.

**Flags:**
- `--dry-run` — Read-only pre-flight + remote fetch + planned actions; makes no changes.
- `--skip-tests` — Skip local `npm test` and `npm run test:backup`.
- `--force-units` — Reinstall systemd units and Polkit rule even if unchanged.
- `--restart` — Restart `ioesspie.service` even if no new commits exist.
- `-h` / `--help` — Print usage.

**Automatic rollback:**
- If `ioesspie.service` fails to restart or fails the ~15 s health check, the script prints the last 40 `journalctl` lines, resets the checkout back to the previous commit, re-runs `npm ci --omit=dev` and unit reinstalls if they had changed, restarts, re-checks health, and exits non-zero.
- **Database safety:** The script **never** restores SQLite automatically. If a new migration in `migrations/` modified or damaged live data, restore the pre-deploy backup ID printed by the script using [`../BACKUP_GUIDE.md`](../BACKUP_GUIDE.md) §11.2.

**Never touched by the script:**
- Server config outside Git: `/etc/ioesspie/portfolio.env`, `/etc/ioesspie/backup.env`, `/etc/ioesspie/oci-transfer.env`.
- Persistent data and backup storage: `/var/lib/ioesspie/` (live DB & uploads) and `/var/backups/ioesspie/` (except triggering `ioesspie-backup.service`).
- Nginx configuration (`/etc/nginx/sites-available/ioesspie`) and systemd timer enablement.

**Operational commands (on Oracle):**
```bash
# App status & logs
systemctl status ioesspie.service --no-pager
sudo journalctl -u ioesspie.service -n 50 --no-pager
sudo systemctl restart ioesspie.service

# Backup timer, status & logs
systemctl list-timers ioesspie-backup.timer --no-pager
sudo journalctl -u ioesspie-backup.service -n 50 --no-pager
sudo -u ioesspie /var/www/ioesspie/app/scripts/backup/ioesspie-backup status
sudo -u ioesspie /var/www/ioesspie/app/scripts/backup/ioesspie-backup list

# Disk, Nginx & listening ports
df -h /var/lib/ioesspie /var/backups/ioesspie /
sudo nginx -t
ss -tlnp | grep -E ':(80|443|3000)\b'
```

---

## 10. Recovery & Disaster Scenarios

| Scenario | Recovery Mechanism | Available Today? |
|---|---|---|
| **App process crash** | `systemd` auto-restarts (`Restart=on-failure`) | Yes (live) |
| **Full server reboot** | `ioesspie.service` & `ioesspie-backup.timer` start on boot (`Persistent=true` catches up missed backups) | Yes (live) |
| **Database corruption** | Stop app, move `portfolio.db*` aside, restore validated snapshot via [`../BACKUP_GUIDE.md`](../BACKUP_GUIDE.md) §11.2 | Yes (from local `sets/`) |
| **Lost uploads** | Restore `uploads.tar.gz` from matching backup ID (§11.3) | Yes (from local `sets/`) |
| **Disk exhaustion** | Backup disk guard refuses new runs without deleting existing sets; inspect `du -sh /var/backups/ioesspie/*` | Yes |
| **Failed backup run** | Logged to `journald` and `failed/*.json`; existing valid sets untouched | Yes |
| **Total loss of Oracle VM** | Provision replacement VM, restore from **OCI Object Storage** (Recovery A) or **MacBook** (Recovery B) per [`../BACKUP_GUIDE.md`](../BACKUP_GUIDE.md) §14.4 | Yes (live & offline restore verified) |
