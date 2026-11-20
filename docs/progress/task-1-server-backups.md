# Progress Record — Task 1: Server-Side Backup Foundation

> **Status:** Completed (commits `b3ac329` and `170a55b` on branch `development`).
> **Operational Guide:** [`../BACKUP_GUIDE.md`](../BACKUP_GUIDE.md)

---

## 1. What Was Implemented

Task 1 established the complete server-side and local-development backup, validation, retention, and restoration foundation:

1. **Backup CLI (`scripts/backup/backup.js` & `scripts/backup/lib/*`):**
   - `create`: Acquires an atomic hard-link lock (`backup.lock` with stale-PID recovery), checks free disk space (`BACKUP_MIN_FREE_MB` + `2*(db+wal) + 2*uploads`), snapshots SQLite via `better-sqlite3` `db.backup()` on a read-only connection (WAL-safe, converts snapshot to `journal_mode=DELETE`), archives `uploads/` with an `mtime` cutoff before snapshot start, generates `manifest.json` (format v1) and `SHA256SUMS`, runs full validation (including deep archive extraction and dangling DB reference checks), and atomically renames `tmp/<ID>.partial` to `sets/<ID>/`.
   - `validate`: Standard and `--deep` (scratch extraction + per-file SHA-256) verification for `<id|path>`, `--latest`, or `--all`.
   - `list`, `status`, `prune`: Staging inspection, health reporting (exit `1` on problems), and retention pruning.
   - Task 2 interface commands: `pending --destination <name> [--json]`, `path <id>`, and `mark-transferred <id> --destination <name> --checksums-sha256 <hex> [--remote-ref <text>]`.
2. **Safe Restore Helper (`scripts/backup/restore.js`):**
   - `extract <id|path> --dest <dir>`: Validates (`--deep`) and restores into an empty isolated directory (refuses to overlap live data or sets).
   - `plan <id|path>`: Read-only comparison of backup vs. live DB row counts and latest content timestamps (exits `3` if live DB is newer).
3. **Local macOS Development Launcher (`scripts/backup/local.js`):**
   - Guarded wrapper for `npm run backup*` requiring `.env.backup.local`, explicitly refusing production paths (`/var/lib/ioesspie`, `/var/backups/ioesspie`, `/etc/ioesspie`), and sanitizing child environments.
4. **Systemd & Polkit Integration (`deploy/`):**
   - `deploy/systemd/ioesspie.service`, `ioesspie-backup.service`, `ioesspie-backup.timer` (daily `03:00`, `Persistent=true`), `deploy/backup.env.example`, and `deploy/polkit/50-ioesspie-backup.rules`.
   - Production shell wrapper `scripts/backup/ioesspie-backup` reading `--require-env-from /etc/ioesspie/portfolio.env --env-from /etc/ioesspie/backup.env`.
5. **Admin Dashboard Backup Button:**
   - `server/routes/backup.js` (`GET /api/admin/backup/csrf`, `GET /api/admin/backup/status`, `POST /api/admin/backup`), `server/middleware/csrf.js` (per-session synchronizer token), `server/backupTrigger.js` (`systemd` and `local` runners with 15-min timeout, concurrency guard, and 60s/5s cooldown), and UI integration in `admin.js`.

---

## 2. Important Architectural Decisions

- **Read-only SQLite Online Backup API:** Chosen over raw file copying so live WAL writes continue uninterrupted without stopping Express or checkpointing/modifying the live database.
- **Strict environment isolation:** `backup.js` parses only `DB_PATH`, `UPLOADS_DIR`, and `BACKUP_*` from `--env-from` / `--require-env-from` files; application secrets never enter the backup process environment.
- **Omitted `RestrictSUIDSGID=true` in systemd units:** Removed from `deploy/systemd/ioesspie.service` and `ioesspie-backup.service` because systemd's seccomp filter under that directive blocks `openat2()` with `ENOSYS`, breaking GNU `tar` 1.35 on Ubuntu 26.04 / glibc 2.43 ARM64.
- **Omitted `PrivateUsers=true` in `ioesspie.service`:** Required so `polkitd` sees the real `subject.user === "ioesspie"` when evaluating `50-ioesspie-backup.rules` (`0644`).
- **Temporary local-only retention default in `deploy/backup.env.example`:** Set `BACKUP_REQUIRED_DESTINATIONS=none` and `BACKUP_LOCAL_KEEP=7` so staging disk usage stays bounded until Task 2 is implemented (code defaults remain `oci` / `2`).

---

## 3. Files Created and Modified

Based on repository commits `b3ac329` and `170a55b`:

- **Created:**
  - `scripts/backup/backup.js`, `scripts/backup/restore.js`, `scripts/backup/local.js`, `scripts/backup/ioesspie-backup`
  - `scripts/backup/lib/` (`config.js`, `create.js`, `format.js`, `fsutil.js`, `lock.js`, `log.js`, `prune.js`, `restore.js`, `sqlite.js`, `store.js`, `uploads.js`, `validate.js`)
  - `scripts/backup/test/backup.test.js`
  - `server/backupTrigger.js`, `server/routes/backup.js`, `server/middleware/csrf.js`, `server/backup-route.test.js`
  - `deploy/backup.env.example`, `deploy/polkit/50-ioesspie-backup.rules`, `deploy/systemd/ioesspie.service`, `deploy/systemd/ioesspie-backup.service`, `deploy/systemd/ioesspie-backup.timer`
  - `docs/BACKUP_GUIDE.md`
- **Modified:**
  - `package.json`, `.env.example`, `.gitignore`, `README.md`, `server/index.js`, `admin.js`, `mainStyle.css`, `server/test.js`, `.DS_Store`

---

## 4. Verification & Test Results

### Reported by Previous Implementation Agent (Ubuntu ARM64)
The following results were reported at the completion of Task 1 (not re-executed on Ubuntu ARM64 during this documentation task):
- `npm run test:backup` (Ubuntu ARM64): **41 passed**.
- `npm test` (Ubuntu ARM64): **48 passed**.
- `git diff --check`: **passed**.
- Systemd units, timer, and Polkit rule integration tested on Ubuntu ARM64 test VM.
- Backup creation, validation, retention, and restoration tested.

### Executed During This Documentation Task
- No application tests were modified or re-run on macOS as part of this documentation-only task; `git diff --check` was run to verify documentation formatting.

---

## 5. Important Security Considerations

- `/var/backups/ioesspie` is `0700` owned by `ioesspie` and explicitly hidden from `ioesspie.service` via `InaccessiblePaths=-/var/backups/ioesspie`.
- `POST /api/admin/backup` requires both an authenticated admin session (`requireAdmin`) and a per-session `X-CSRF-Token` header (`timingSafeEqual`), accepts no user input/arguments, and returns fixed sanitized messages (no paths, env vars, or command output).
- `50-ioesspie-backup.rules` must be installed with mode `0644` (not `0600`) so `polkitd` can read it, and grants only `start` on `ioesspie-backup.service`.

---

## 6. Known Limitations

- **Local-only backups:** No off-site copy leaves the server yet; all sets currently reside on the same host/disk.
- **Manual Oracle VM installation:** Templates in `deploy/` are not active on the production Oracle VM until manually installed per [`../BACKUP_GUIDE.md`](../BACKUP_GUIDE.md) section 3.
- **Nginx timeout:** Default Nginx `proxy_read_timeout` (60s) will time out long dashboard-triggered backups in the browser (though the backup continues in the background) unless raised to `900s` for `/api/admin/backup`.

---

## 7. What Remains for Task 2

See [`../plans/task-2-offsite-backups.md`](../plans/task-2-offsite-backups.md):
- Implement Oracle VM → OCI Object Storage upload using `pending` / `path` / `mark-transferred`.
- Implement MacBook periodic pull from OCI with `launchd` scheduling and `--deep` validation.
- Enforce remote retention of 5 valid sets per destination (`oci` and MacBook).
- Switch production `/etc/ioesspie/backup.env` to `BACKUP_REQUIRED_DESTINATIONS=oci` and `BACKUP_LOCAL_KEEP=2`.
