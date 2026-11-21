# Implementation Plan — Task 2: Off-Site Backups (OCI Object Storage & MacBook)

> **Status:** Implemented, deployed to production (Oracle VM + OCI Object Storage + MacBook `launchd`), and end-to-end verified (including offline restore). See [`../progress/task-2-offsite-backups.md`](../progress/task-2-offsite-backups.md).

## Objective

Extend the Task 1 server-side backup foundation (see [`../BACKUP_GUIDE.md`](../BACKUP_GUIDE.md) section 14) so completed backup sets are replicated off-site to **Oracle Cloud Infrastructure (OCI) Object Storage** and periodically pulled to the **owner's MacBook**, with end-to-end SHA-256 verification, interrupted-transfer recovery, and bounded retention of **at most 5 valid sets per remote destination**.

---

## 1. Relevant Existing Files

- [`../../scripts/backup/backup.js`](../../scripts/backup/backup.js) — Exposes Task 2 integration commands: `pending --destination <name> [--json]`, `path <id>`, `mark-transferred <id> --destination <name> --checksums-sha256 <hex> [--remote-ref <text>]`, `validate <id|path> --deep`, and `prune`.
- [`../../scripts/backup/restore.js`](../../scripts/backup/restore.js) — `extract <id|path> --dest <dir>` and `plan <id|path>` (works on any local set directory, including downloaded OCI/MacBook copies).
- [`../../scripts/backup/lib/config.js`](../../scripts/backup/lib/config.js) — Reads `DB_PATH`, `UPLOADS_DIR`, `BACKUP_*` via `--env-from` / `--require-env-from`.
- [`../../scripts/backup/lib/store.js`](../../scripts/backup/lib/store.js) — Manages `sets/`, `state/<id>.<dest>.json` verified markers, and `isVerifiedAt()`.
- [`../../scripts/backup/lib/validate.js`](../../scripts/backup/lib/validate.js) — Standard & `--deep` set validation.
- [`../../deploy/systemd/ioesspie-backup.service`](../../deploy/systemd/ioesspie-backup.service) & [`../../deploy/systemd/ioesspie-backup.timer`](../../deploy/systemd/ioesspie-backup.timer) — Existing daily backup unit/timer.
- [`../../deploy/backup.env.example`](../../deploy/backup.env.example) — Currently sets `BACKUP_REQUIRED_DESTINATIONS=none` and `BACKUP_LOCAL_KEEP=7` until Task 2 is deployed.

---

## 2. Expected New Files (Proposed)

- `scripts/backup/transfer-oci.js` (or `scripts/backup/sync-oci.js`) — Oracle VM uploader: queries `pending --destination oci --json`, uploads sets to OCI Object Storage, verifies remote objects, calls `mark-transferred`, and enforces 5-set OCI retention.
- `scripts/backup/pull-macbook.js` — MacBook downloader: lists remote OCI sets, downloads missing sets into a local MacBook archive directory, runs `validate --deep`, and enforces 5-set MacBook retention.
- `scripts/backup/lib/oci.js` — Thin OCI Object Storage client/wrapper (or OCI CLI / SDK adapter) with retry/backoff and checksum verification.
- `deploy/systemd/ioesspie-backup-transfer.service` & `deploy/systemd/ioesspie-backup-transfer.timer` — Separate systemd unit/timer on Oracle VM to upload pending sets after `ioesspie-backup.service` and retry failed/missed uploads independently.
- `deploy/launchd/com.ioesspie.backup-pull.plist` (or template) — macOS `launchd` LaunchAgent for periodic MacBook pulls.
- `deploy/oci-transfer.env.example` — Non-secret OCI bucket/namespace/prefix configuration template.
- `scripts/backup/test/transfer.test.js` — Mocked/local-object-store tests for upload, download, interrupted transfer recovery, SHA-256 mismatch rejection, and 5-set remote retention.
- `docs/progress/task-2-offsite-backups.md` — Layer 3 progress record upon completion.

---

## 3. Proposed Architectural Changes

### 3.1 Oracle VM → OCI Object Storage Upload
1. **Consume Task 1 contract:** Run `backup.js pending --destination oci --json` to get valid staged sets not yet verified in `oci`, oldest first. Never read `tmp/` and never modify files in `sets/`.
2. **Atomic/Ordered Upload per Set (`<id>/` prefix):**
   - Upload `uploads.tar.gz` and `portfolio.db` first.
   - Upload `manifest.json` and **`SHA256SUMS` last** — their presence signals a complete upload.
3. **Read-back & SHA-256 Verification:**
   - Download/read back `<id>/SHA256SUMS` from OCI, compute its SHA-256 digest, and verify remote object sizes/checksums (Content-MD5/SHA-256 or read-back) against `SHA256SUMS` and `manifest.json`.
   - Call `backup.js mark-transferred <id> --destination oci --checksums-sha256 <hex> --remote-ref <bucket/prefix>`. `backup.js` refuses (exit `1`) if the digest does not match the local set's `SHA256SUMS`.
4. **Staging Pruning:** Task 1's `create` or `prune` deletes older staged sets once `BACKUP_REQUIRED_DESTINATIONS=oci` and `BACKUP_LOCAL_KEEP=2` are enabled in `/etc/ioesspie/backup.env`. The transfer script never deletes local staged sets directly.

### 3.2 Interrupted Transfer Handling & Retries
- **Upload:** If an upload is interrupted before `SHA256SUMS` is written, no `state/<id>.oci.json` marker is created; the next scheduled run sees the set in `pending --destination oci` and retries/overwrites incomplete objects (or aborts/cleans stale multipart uploads).
- **Download (MacBook):** Download into a staging directory (`<macbook_backup_dir>/tmp/<id>.partial/`), verify `SHA256SUMS` and run `validateSet(..., { deep: true })`, and only then atomically `rename` to `<macbook_backup_dir>/sets/<id>/`. Incomplete `.partial` directories are cleaned on the next run.
- **Transient network errors:** Exponential backoff retries per object/request, plus a dedicated systemd retry timer on Oracle so a failed upload is retried even if the next day's backup fails.

### 3.3 Remote Retention (Max 5 Valid Sets per Destination)
- **OCI Object Storage:** After at least one newer set is uploaded and verified, list complete remote sets (prefixes containing `SHA256SUMS` & `manifest.json`), keep the newest **5** valid sets, and delete older prefixes (`uploads.tar.gz`, `portfolio.db`, `manifest.json`, `SHA256SUMS`). Never delete the last remaining valid set if fewer than 5 exist.
- **MacBook:** After downloading and `--deep` validating a newer set, keep the newest **5** valid sets in `<macbook_backup_dir>/sets/` and prune older ones.

### 3.4 Authentication, Encryption & Security
- **Oracle VM:** Use OCI Instance Principal authentication (preferred on OCI Compute) or a dedicated least-privilege OCI IAM user/API key stored outside the app's `.env` and `backup.env` (e.g. `/etc/ioesspie/oci.key` owned by `root:ioesspie 0640`). Permissions scoped strictly to the backup bucket (`OBJECT_CREATE`, `OBJECT_READ`, `OBJECT_INSPECT`, `OBJECT_DELETE`, `OBJECT_OVERWRITE`).
- **MacBook:** Read-only OCI IAM user/API key (`OBJECT_READ`, `OBJECT_INSPECT` only — MacBook does not need write/delete permissions on OCI) stored in `~/.oci/` (`0600`) or macOS Keychain.
- **Encryption & Storage Security:** Keep the OCI bucket private, use HTTPS/TLS in transit, leverage OCI server-side encryption at rest, evaluate whether optional client-side encryption is warranted (and document key recovery if added), and protect MacBook backups with restrictive filesystem permissions (`0700`/`0600`) and macOS FileVault.
- **Secrets isolation:** Application secrets (`SESSION_SECRET`, `RESEND_API_KEY`, etc.) remain isolated from backup/transfer processes and are never logged.

### 3.5 Scheduling, Failure Handling & Status Reporting
- **Oracle VM:** `ioesspie-backup-transfer.service` triggered via `OnSuccess=ioesspie-backup-transfer.service` (or `ioesspie-backup-transfer.timer` shortly after `03:00` + periodic retry timer) with sequential `mark-transferred` lock handling (retry on exit `75`).
- **MacBook:** `launchd` LaunchAgent (`StartCalendarInterval` daily or `StartInterval`, with `RunAtLoad=true` for sleep/wake catch-up and lock-file concurrency prevention).
- **Failure isolation:** Local backup success, OCI upload success, and MacBook sync success must be tracked and reported independently. A failed OCI upload or MacBook sync must never corrupt or invalidate an existing valid local backup, and must never trigger deletion of valid backups.
- **Admin status visibility:** Consider exposing sanitized remote transfer status (without exposing paths or secrets) via `GET /api/admin/backup/status`.

### 3.6 Disaster Recovery Paths
- **Recovery A — Oracle VM lost, OCI available:** Provision replacement VM → install Node.js, Nginx, system user, and app code → configure `/etc/ioesspie/portfolio.env` → download latest complete set from OCI → run `backup.js validate <dir> --deep` → restore SQLite DB and `uploads/` per [`../BACKUP_GUIDE.md`](../BACKUP_GUIDE.md) §11 → verify permissions/integrity → start `ioesspie.service` → verify public site & `/admin`.
- **Recovery B — Oracle VM and OCI unavailable, MacBook available:** Provision replacement VM → validate local MacBook set with `backup.js validate <dir> --deep` → transfer set to replacement VM (e.g., `scp`/`rsync`) → restore SQLite DB and `uploads/` → verify application. Must not require access to the original VM or OCI.

---

## 4. Implementation Steps (Logical Order)

1. Finalize unresolved decisions (OCI SDK vs. OCI CLI, Instance Principal vs. API key, MacBook destination path).
2. Implement `scripts/backup/lib/oci.js` (upload, download, list, head/verify, delete, retry/backoff).
3. Implement `scripts/backup/transfer-oci.js` (consume `pending`, ordered upload, read-back verification, `mark-transferred`, 5-set OCI retention).
4. Implement `scripts/backup/pull-macbook.js` (list OCI sets, atomic `.partial` download, `--deep` validation, 5-set local MacBook retention).
5. Add systemd transfer unit/timer templates (`deploy/systemd/ioesspie-backup-transfer.*`) and macOS `launchd` plist template (`deploy/launchd/`).
6. Update `deploy/backup.env.example` / `docs/BACKUP_GUIDE.md` with Task 2 instructions (`BACKUP_REQUIRED_DESTINATIONS=oci`, `BACKUP_LOCAL_KEEP=2`).
7. Write automated tests (`scripts/backup/test/transfer.test.js`) using a local filesystem/HTTP mock of OCI Object Storage.
8. Verify on Ubuntu ARM64 / macOS, update [`../../PROJECT.md`](../../PROJECT.md), and record results in `docs/progress/task-2-offsite-backups.md`.

---

## 5. Dependencies & External Configuration Requirements

- **OCI Infrastructure (manual setup):** OCI Object Storage bucket (Standard tier, private, versioning/lifecycle optional), OCI IAM policies for Oracle VM (read/write/delete on bucket) and MacBook (read-only on bucket).
- **Node dependencies or CLI:** Either `oci-sdk` / `@aws-sdk/client-s3` (OCI S3-compatibility API) or the `oci` CLI / native `fetch` with OCI Request Signing (HTTP Signature). Native `fetch` + Node `crypto` HTTP signing avoids heavy SDK dependencies if kept minimal.
- **MacBook:** Node.js `>=20`, `npm install` in repo (for `better-sqlite3` used by `validate --deep` and `restore.js`), `launchd` plist loaded via `launchctl`.

---

## 6. Testing Strategy

- **Unit & Integration Tests (automated, temp/mocked):**
  - Mock OCI backend verifying upload order (`SHA256SUMS` uploaded last).
  - Simulated mid-upload failure → no `state/<id>.oci.json` marker written → next run retries and succeeds.
  - Simulated remote checksum tampering → `mark-transferred` / verification rejects with non-zero exit.
  - Remote retention test: 7 sets uploaded → oldest 2 pruned, newest 5 retained; never prunes if fewer than 5 or if newest upload failed.
  - MacBook pull test: downloads only missing sets, validates `--deep`, rejects corrupted downloads without moving out of `tmp/`, prunes to 5 sets.
  - Lock contention (exit `75`) handling when `create` and `mark-transferred` overlap.
- **Manual End-to-End Verification:**
  - Upload a real set from Oracle VM to OCI, verify `status` and `prune`, pull to MacBook via `launchd`, run `validate --deep` and `restore.js extract` on the MacBook copy.

---

## 7. Acceptance Criteria

- [ ] Oracle VM automatically uploads completed sets to OCI Object Storage and records verified markers via `mark-transferred`.
- [ ] `BACKUP_REQUIRED_DESTINATIONS=oci` and `BACKUP_LOCAL_KEEP=2` prune staging only after OCI verification.
- [ ] Interrupted uploads/downloads do not corrupt existing remote/local sets and recover automatically on retry.
- [ ] OCI Object Storage retains at most 5 valid backup sets.
- [ ] MacBook `launchd` job periodically downloads, `--deep` validates, and retains at most 5 valid backup sets.
- [ ] Full restore (`restore.js extract`) succeeds from both an OCI-downloaded set and a MacBook-stored set.
- [ ] No OCI credentials or app secrets are committed to Git or leaked into logs/process environments.

---

## 8. Unresolved Decisions

1. **OCI Transport:** Native Node.js HTTP requests with OCI Signature v1 (zero new npm deps) vs. OCI S3-Compatibility API vs. `oci` CLI wrapper.
2. **Oracle Auth Method:** OCI Instance Principal (no static key on disk) vs. IAM API key file.
3. **MacBook Backup Path & Repo Dependency:** Where the MacBook stores pulled sets (e.g. `~/Backups/ioesspie-portfolio-oci/`) and whether `pull-macbook.js` runs directly from the local repo clone.
4. **Notification/Alerting:** Whether failed OCI transfers or stale MacBook pulls should only log to `journalctl`/macOS logs or also trigger an alert.
