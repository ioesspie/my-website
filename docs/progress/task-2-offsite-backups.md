# Progress Record — Task 2: Off-Site Backups (OCI Object Storage & MacBook)

> **Status:** Completed, deployed to production (Oracle VM + OCI Object Storage + MacBook `launchd`), and end-to-end verified (including offline restore).
> **Operational & Recovery Guide:** [`../BACKUP_GUIDE.md`](../BACKUP_GUIDE.md) (Section 14) · **Original Plan:** [`../plans/task-2-offsite-backups.md`](../plans/task-2-offsite-backups.md)

---

## 1. What Was Implemented

Task 2 extends the Task 1 local backup foundation into a three-location backup architecture (**Oracle VM staging → OCI Object Storage → Personal MacBook**) with zero external npm dependencies and no `oci` CLI requirement:

### Task 2A — Pure Node.js OCI Client & Oracle VM Uploader
1. **OCI Object Storage Client (`scripts/backup/lib/oci.js`):**
   - Pure Node.js HTTP/HTTPS client using Node's built-in `crypto`, `http`, and `https` modules (no `oci` CLI or external SDK required; verified live that `oci` CLI is not installed on Oracle).
   - Supports **OCI Instance Principal** (`IMDSv2` → `X509 Federation` RPST token → `ST$<token>` HTTP Signature v1) and **API Key** (`<tenancy>/<user>/<fingerprint>` HTTP Signature v1, `rsa-sha256`).
   - Implements `putObject` (with `Content-MD5` and `x-content-sha256`), `getObject`, `headObject`, `listObjects` (paginated), `deleteObject`, transient error retries with exponential backoff, and secret redaction.
2. **Oracle VM Uploader & Cloud Retention (`scripts/backup/transfer-oci.js`):**
   - Loads only `DB_PATH`, `UPLOADS_DIR`, `BACKUP_*`, and `OCI_*` via `--require-env-from` / `--env-from`.
   - Acquires `BACKUP_DIR/transfer-oci.lock` (exit `75` if busy), discovers pending valid local sets, uploads in strict order (`uploads.tar.gz` → `portfolio.db` → `manifest.json` → `SHA256SUMS` last), reads back `SHA256SUMS` and verifies `HEAD` size + Content-MD5 for all 4 objects, and records `state/<id>.oci.json` under `backup.lock` (with bounded retries on lock contention).
   - Enforces OCI cloud retention (`OCI_KEEP_SETS=5`, deleting `SHA256SUMS` first) and cleans abandoned incomplete remote prefixes past `OCI_INCOMPLETE_MAX_AGE_HOURS=24` **only** when all uploads in the run succeed. Never deletes local `sets/`.
   - Writes sanitized `BACKUP_DIR/transfer-status.json`.
3. **Oracle VM Systemd & Config Templates:**
   - `deploy/oci-transfer.env.example`
   - `deploy/systemd/ioesspie-backup-transfer.service` & `deploy/systemd/ioesspie-backup-transfer.timer` (`03:20`, `09:20`, `15:20`, `21:20` UTC + `Persistent=true`)
   - Updated `scripts/backup/ioesspie-backup` wrapper with `transfer-oci` subcommand.

### Task 2B — MacBook Read-Only Sync, `launchd`, Recovery Runbooks & Docs
1. **MacBook Read-Only Pull Tool (`scripts/backup/pull-macbook.js`):**
   - Reuses `scripts/backup/lib/oci.js` strictly in **`OCI_AUTH_MODE=api_key`** mode (read-only IAM user) wrapped in a read-only proxy (`listObjects`, `headObject`, `getObject` only — never calls `putObject` or `deleteObject`).
   - Loads only `OCI_*` and `MACBOOK_*` keys via `--require-env-from` / `--env-from`.
   - Enforces explicit absolute `MACBOOK_BACKUP_DIR` outside the repository and never pointing into `/var/lib/ioesspie`, `/var/backups/ioesspie`, or `/etc/ioesspie`. Enforces `0700` dirs / `0600` files.
   - Acquires `MACBOOK_BACKUP_DIR/pull-macbook.lock` (exit `75` if busy), cleans stale `tmp/*.partial` and `tmp/*.deleting` leftovers, lists complete remote sets (all 4 files present; ignores incomplete prefixes), skips already-present local sets, checks free disk space (`MACBOOK_BACKUP_MIN_FREE_MB=1024`), downloads missing sets into `tmp/<id>.partial/`, runs `validateSet(partialDir, { deep: true, tmpBase: os.tmpdir() })`, and atomically renames `tmp/<id>.partial` → `sets/<id>`.
   - Applies MacBook local retention (`MACBOOK_KEEP_SETS=5`, min `1`) only when no download failed in the run; never deletes the last remaining valid set.
   - Writes sanitized `MACBOOK_BACKUP_DIR/pull-status.json` and supports `sync` (default), `list`, `status`, `--dry-run`, and `--json`.
2. **macOS `launchd` & Config Templates:**
   - `deploy/macbook-pull.env.example` (placeholder template; no real OCIDs or credentials).
   - `deploy/launchd/com.ioesspie.backup-pull.plist` (daily `06:00` local time + `RunAtLoad=true` sleep/wake catch-up + logs in `~/Library/Logs/`).
   - Convenience npm scripts in `package.json`: `backup:pull` and `backup:pull:status`.
3. **Documentation & Runbooks:**
   - [`../BACKUP_GUIDE.md`](../BACKUP_GUIDE.md): Added Section 14 (OCI Console setup, Oracle transfer install, MacBook `launchd` install, Recovery A [OCI available], and Recovery B [fully offline from MacBook]).
   - [`../infrastructure/ORACLE_SERVER.md`](../infrastructure/ORACLE_SERVER.md): Recorded live Oracle VM facts verified via read-only SSH while clearly distinguishing Git-only Task 1 & Task 2 units not yet deployed.
   - [`../../PROJECT.md`](../../PROJECT.md) & [`../README.md`](../README.md): Updated backup architecture and documentation index.

---

## 2. Files Created and Modified

- **Task 2A:**
  - Created: `scripts/backup/lib/oci.js`, `scripts/backup/transfer-oci.js`, `scripts/backup/test/transfer.test.js`, `deploy/oci-transfer.env.example`, `deploy/systemd/ioesspie-backup-transfer.service`, `deploy/systemd/ioesspie-backup-transfer.timer`
  - Modified: `scripts/backup/ioesspie-backup`, `package.json`
- **Task 2B:**
  - Created: `scripts/backup/pull-macbook.js`, `scripts/backup/test/pull-macbook.test.js`, `deploy/macbook-pull.env.example`, `deploy/launchd/com.ioesspie.backup-pull.plist`, `docs/progress/task-2-offsite-backups.md`
  - Modified: `package.json`, `docs/BACKUP_GUIDE.md`, `docs/infrastructure/ORACLE_SERVER.md`, `PROJECT.md`, `docs/README.md`

---

## 3. Security Model

- **Zero static keys on Oracle:** Default `OCI_AUTH_MODE=instance_principal` uses OCI IMDSv2 + Dynamic Group IAM policy scoped strictly to the private backup bucket.
- **Strictly read-only MacBook credentials:** MacBook pull requires `OCI_AUTH_MODE=api_key` (dedicated IAM user with `OBJECT_INSPECT` and `OBJECT_READ` only) and enforces read-only OCI calls in code (verified with zero `PUT`/`DELETE` requests in automated tests).
- **Secrets isolation:** Application secrets (`SESSION_SECRET`, `RESEND_API_KEY`, `TURNSTILE_SECRET_KEY`, `TMDB_API_KEY`) are never read into `transfer-oci.js` or `pull-macbook.js` environments; PEM keys, tokens, and `Authorization` headers are redacted from error messages and never written to status files.
- **At-rest & filesystem protection:** Private OCI bucket with server-side encryption, restrictive `0700`/`0600` permissions on local MacBook backup directories/files, and macOS FileVault recommended.

---

## 4. Verification & Test Results

Executed locally on macOS (`Node.js` built-in test runner, offline temp dirs and in-process mock OCI HTTP servers):

- `npm run test:backup`: **57 passed, 0 failed**
  - `scripts/backup/test/backup.test.js`: 23 passed
  - `scripts/backup/test/transfer.test.js`: 8 passed
  - `scripts/backup/test/pull-macbook.test.js`: 8 passed (including config safety, zero `PUT`/`DELETE` assertion, incomplete remote set filtering, idempotency, corrupt/interrupted rejection, 5-set MacBook retention, lock exit `75`, and fully offline disaster recovery via `restore.js extract` after shutting down mock OCI)
  - `server/backup-route.test.js`: 18 passed
- `npm test`: **48 passed, 0 failed** (`server/test.js`)
- `git diff --check`: **passed** (0 whitespace/conflict issues)
- Relative Markdown link check across `docs/` and root `.md` files: **passed** (0 broken links)

---

## 5. Production Deployment & Live End-to-End Verification

Completed and verified on live Oracle VM (`Ubuntu 24.04.5 LTS aarch64`, Node.js `v22.23.4`, `systemd 255`), private OCI Object Storage bucket (`eu-frankfurt-1`), and personal MacBook:

- **Oracle VM native test run:** `npm run test:backup` on Oracle VM — **57 passed, 0 failed**.
- **Oracle VM deployment:** Deployed `ioesspie.service`, `ioesspie-backup.{service,timer}`, `ioesspie-backup-transfer.{service,timer}`, `50-ioesspie-backup.rules` (`0644`, verified `POLKIT OK`), `/etc/ioesspie/backup.env` (`BACKUP_REQUIRED_DESTINATIONS=oci`, `BACKUP_LOCAL_KEEP=2`), `/etc/ioesspie/oci-transfer.env`, `ADMIN_BACKUP_MODE=systemd`, and Nginx `900s` timeout on `/api/admin/backup` (`nginx -t` OK; `https://iancujelea.com` → `HTTP/2 200`).
- **Live backup & OCI transfer (Instance Principal):** `ioesspie-backup.service` created and verified set `20261120T233420Z-3ae8b106` (WAL DB + uploads); `ioesspie-backup-transfer.service` uploaded via Instance Principal, verified SHA-256 read-back, and recorded `verified_at={"oci":true}` (`HEALTH: OK`).
- **Live MacBook pull & `launchd`:** Configured `~/.config/ioesspie/macbook-pull.env` (`0600`) with read-only IAM API key; `npm run backup:pull` downloaded & `--deep` verified the set into `~/Backups/ioesspie-portfolio-oci/sets/`; `~/Library/LaunchAgents/com.ioesspie.backup-pull.plist` bootstrapped and verified (`last exit code = 0`).
- **Offline Disaster Recovery test:** `node scripts/backup/restore.js extract` on the MacBook copy passed (`RESTORE VERIFIED`, `integrity_check=ok`, all 10 tables & all 7 uploaded files matched manifest SHA-256).
