# Oracle Cloud Infrastructure & Hosting Architecture — Ioesspie

This document explains the intended Oracle Cloud Infrastructure (OCI) hosting architecture, filesystem layout, systemd services, security model, networking, and operational/recovery procedures for the Ioesspie portfolio website.

> **Verification boundary:** The live production Oracle VM has **not** been inspected or modified from this repository. The `deploy/` templates, `systemd` units, timer, and Polkit rule were verified on a separate **UTM Ubuntu 26.04 ARM64** virtual machine (Node.js 22.22.1, systemd 259) on the owner's MacBook — **not** the live Oracle VM. Do not assume any production setting below is already active on Oracle until verified directly on the server.

---

## 1. Oracle Cloud VM Overview

| Attribute | Value / Intention | Status |
|---|---|---|
| **Provider** | Oracle Cloud Infrastructure (OCI) | Intended |
| **Compute Shape** | `VM.Standard.A1.Flex` (ARM64 / AArch64) | Intended |
| **Resources** | 2 OCPUs, 12 GB RAM | Intended |
| **Operating System** | Ubuntu 24.04 Minimal ARM64 | Intended (originally selected) |
| **Networking** | Public subnet, Internet Gateway, Public IP | Intended |
| **Domain** | `iancujelea.com` | Intended |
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

- **Runtime:** Node.js `>=20` (22 LTS recommended; `/usr/bin/node` in unit templates).
- **Process:** `server/index.js` running Express + `better-sqlite3` (SQLite WAL mode) + `express-session` (`SQLiteSessionStore`).
- **Service user:** Unprivileged system account `ioesspie` (`--no-create-home --shell /usr/sbin/nologin`), never `root`.
- **Working directory:** `/var/www/ioesspie/app`.
- **Listening address:** `HOST=127.0.0.1`, `PORT=3000` (loopback only, behind Nginx).
- **Environment loading:** `ioesspie.service` loads `/etc/ioesspie/portfolio.env` via `EnvironmentFile=`. *(Note: CLI maintenance scripts `server/seed.js`, `server/importDefaults.js`, and `server/setPassword.js` load `<project>/.env` by default; on Oracle, pass `DB_PATH=/var/lib/ioesspie/portfolio.db` explicitly when running them.)*
- **Supervision & logging:** `Restart=on-failure` (`RestartSec=5`, `TimeoutStopSec=15`), logs to `journald` with `SyslogIdentifier=ioesspie`.

---

## 4. Systemd Architecture

Unit templates live in `deploy/systemd/` and are **not active on Oracle until manually installed**.

### `ioesspie.service` ([template](../../deploy/systemd/ioesspie.service))
- Runs the Express web app (`Type=simple`) as `ioesspie:ioesspie`.
- `After=network.target local-fs.target dbus.service polkit.service` (D-Bus + Polkit needed for dashboard-triggered backups).
- `ReadWritePaths=/var/lib/ioesspie`, `InaccessiblePaths=-/var/backups/ioesspie`.

### `ioesspie-backup.service` ([template](../../deploy/systemd/ioesspie-backup.service))
- `Type=oneshot` running `scripts/backup/backup.js --require-env-from /etc/ioesspie/portfolio.env --env-from /etc/ioesspie/backup.env create`.
- Deliberately **not** tied to `ioesspie.service` (backups must still work if the web app is down, and backups never stop/restart the web app).
- Resource limits: `Nice=19`, `IOSchedulingClass=idle`, `CPUQuota=50%`, `MemoryHigh=384M`, `MemoryMax=512M`, `TimeoutStartSec=1h`.
- `ReadWritePaths=/var/backups/ioesspie /var/lib/ioesspie` (DB dir needs write access for SQLite `-shm` even on a read-only connection) and `ReadOnlyPaths=/var/lib/ioesspie/uploads`.
- `backup.js` reads **only** `DB_PATH`, `UPLOADS_DIR`, and `BACKUP_*` from the env files; app secrets never enter its environment.

### `ioesspie-backup.timer` ([template](../../deploy/systemd/ioesspie-backup.timer))
- Triggers `ioesspie-backup.service` daily at `03:00` server-local time (`OnCalendar=*-*-* 03:00:00`; Oracle images are typically UTC).
- `Persistent=true` (catches up missed runs after downtime), `RandomizedDelaySec=300` (5-minute jitter), `AccuracySec=1min`.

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

**Intended traffic flow:** `Internet → Cloudflare (DNS / Proxy / HTTPS) → Oracle Public IP → Nginx → 127.0.0.1:3000 (Express)`

- **Node.js binding:** `HOST=127.0.0.1`, `PORT=3000`, `NODE_ENV=production` (enables `app.set('trust proxy', 1)` and `Secure` cookies).
- **Nginx requirements (intended, not yet verified on live Oracle VM):**
  - Reverse proxy to `http://127.0.0.1:3000` with `Host`, `X-Real-IP`, `X-Forwarded-For`, `X-Forwarded-Proto`.
  - `client_max_body_size` ≥ `25M` (to accommodate 20 MB audio uploads + multipart overhead).
  - `proxy_read_timeout 900s` and `proxy_send_timeout 900s` on `location = /api/admin/backup` to match Express's 15-minute backup trigger timeout (documented in [`../BACKUP_GUIDE.md`](../BACKUP_GUIDE.md) section 8A; not yet verified in live production).
  - HTTP → HTTPS redirect / TLS termination (alongside Cloudflare Full/Strict SSL).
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

- **Implemented (Task 1 — Local Server Staging):**
  - SQLite Online Backup API (`db.backup()`, read-only, WAL-safe), `uploads.tar.gz` with `mtime` cutoff, `manifest.json` (v1), `SHA256SUMS`, `--deep` validation, atomic `backup.lock`, staging retention, `restore.js` (`extract` & `plan`), systemd timer, and Admin dashboard trigger.
  - See [`../BACKUP_GUIDE.md`](../BACKUP_GUIDE.md) and [`../progress/task-1-server-backups.md`](../progress/task-1-server-backups.md).
- **Planned (Task 2 — Off-Site Three-Location Strategy, NOT yet implemented):**
  - Oracle VM → OCI Object Storage upload + verification (`BACKUP_REQUIRED_DESTINATIONS=oci`, `BACKUP_LOCAL_KEEP=2`).
  - Periodic OCI → Personal MacBook pull via `launchd` (5 valid sets per remote destination).
  - See [`../plans/task-2-offsite-backups.md`](../plans/task-2-offsite-backups.md).

---

## 9. Deployment & Maintenance Commands

**Intended installation steps** (detailed in [`../BACKUP_GUIDE.md`](../BACKUP_GUIDE.md) section 3):
1. Install Node.js 22 LTS, Nginx, and system dependencies; create `ioesspie` system user.
2. Deploy code to `/var/www/ioesspie/app` and run `npm ci --omit=dev` (or `npm install --production`).
3. Create `/var/lib/ioesspie`, `/var/lib/ioesspie/uploads`, `/var/backups/ioesspie`, and `/etc/ioesspie/`.
4. Create `/etc/ioesspie/portfolio.env` (`0640 root:ioesspie`) and `/etc/ioesspie/backup.env`.
5. Install `deploy/systemd/*.service` and `*.timer` to `/etc/systemd/system/`, `systemctl daemon-reload`, `systemd-analyze verify`.
6. Install `deploy/polkit/50-ioesspie-backup.rules` (`0644`) to `/etc/polkit-1/rules.d/`.
7. Configure Nginx reverse proxy (including `client_max_body_size` and `/api/admin/backup` 900s timeouts) and HTTPS.
8. Enable and start `ioesspie.service` and `ioesspie-backup.timer`.

*(Note: No automated Git/CI-CD push-to-production pipeline exists in this repository yet.)*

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
| **App process crash** | `systemd` auto-restarts (`Restart=on-failure`) | Yes (once unit installed) |
| **Full server reboot** | `ioesspie.service` & `ioesspie-backup.timer` start on boot (`Persistent=true` catches up missed backups) | Yes (once units enabled) |
| **Database corruption** | Stop app, move `portfolio.db*` aside, restore validated snapshot via [`../BACKUP_GUIDE.md`](../BACKUP_GUIDE.md) §11.2 | Yes (from local `sets/`) |
| **Lost uploads** | Restore `uploads.tar.gz` from matching backup ID (§11.3) | Yes (from local `sets/`) |
| **Disk exhaustion** | Backup disk guard refuses new runs without deleting existing sets; inspect `du -sh /var/backups/ioesspie/*` | Yes |
| **Failed backup run** | Logged to `journald` and `failed/*.json`; existing valid sets untouched | Yes |
| **Total loss of Oracle VM** | Provision replacement VM, restore from **OCI Object Storage** (Recovery A) or **MacBook** (Recovery B) | **No — requires Task 2** |
