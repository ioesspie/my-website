# Backup & Recovery Guide (server-side foundation, "Task 1")

This guide covers creating, validating, inspecting and restoring backups **on the Oracle server**.
Copying backups to OCI Object Storage and to your MacBook is "Task 2" (see [section 14](#14-interface-for-task-2)).

> **Two kinds of steps.** Everything in Git (scripts, unit files, this guide) is **A – local project changes**.
> Nothing in Git is active on the server until **you** run the **B – manual commands on Oracle** below.

Contents: [1 Architecture](#1-architecture) · [2 Locations](#2-directory-locations) · [3 Installing](#3-installing-on-oracle-manual) · [4 Scheduling](#4-scheduling) · [5 Retention](#5-retention) · [6 Validation](#6-validation) · [7 Status](#7-inspect-status) · [8 Manual backup](#8-trigger-a-manual-backup) · [9 Logs](#9-logs) · [10 Disk](#10-disk-space) · [11 Restore](#11-restoring) · [12 Failures](#12-handling-failures) · [13 WAL](#13-sqlite-wal-considerations) · [14 Task 2](#14-interface-for-task-2)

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
| `…/tmp/` | Work in progress (`<ID>.partial`) | Emptied at the start of every run. Never counted as a backup. |
| `…/failed/*.json` | One small record per failed run | Newest 30 kept. No data inside. |
| `…/quarantine/` | Sets you moved aside after they failed validation | Manual. |
| `…/state/` | Per-destination "verified" markers written by Task 2 | |
| `…/status.json`, `…/backup.lock` | Last run summary, run lock | |
| `/etc/ioesspie/portfolio.env` | Existing production env (secrets) | Never committed. The backup reads only `DB_PATH` and `UPLOADS_DIR` from it. |
| `/etc/ioesspie/backup.env` | Optional non-secret backup settings | Template: `deploy/backup.env.example`. |
| `/etc/systemd/system/ioesspie-backup.{service,timer}` | Installed units | Templates in `deploy/systemd/`. |

Settings (all optional, shown with defaults): `BACKUP_DIR=/var/backups/ioesspie`, `BACKUP_REQUIRED_DESTINATIONS=oci`, `BACKUP_LOCAL_KEEP=2`, `BACKUP_MIN_FREE_MB=2048`, `BACKUP_MAX_AGE_HOURS=30`.
The tool refuses to start if `BACKUP_DIR` is inside the uploads directory, inside `public/`, or inside the app directory.

## 3. Installing on Oracle (manual)

> You run these on the server (`ssh` in). Nothing here touches the database or uploads. Do it after this branch has been deployed with your normal process (so `/var/www/ioesspie/app/scripts/backup/` exists).

**3.1 Look before you change anything** (read-only):

```bash
timedatectl                              # server timezone (Oracle images are usually UTC)
command -v node && node -v               # path of node (the unit uses /usr/bin/node)
systemctl cat ioesspie.service           # how the app is started; compare node path / User=
ls -ld /var/lib/ioesspie /var/lib/ioesspie/uploads /etc/ioesspie
ls -l /var/lib/ioesspie /etc/ioesspie
sqlite3 /var/lib/ioesspie/portfolio.db 'PRAGMA journal_mode;' 2>/dev/null || echo "sqlite3 CLI not installed (not needed)"
df -h /var/lib/ioesspie /var
```

If `command -v node` is not `/usr/bin/node`, edit `ExecStart=` in the unit file after copying (step 3.3).

**3.2 Create the private staging directory:**

```bash
sudo install -d -o ioesspie -g ioesspie -m 0700 /var/backups/ioesspie
```

**3.3 Test the tooling safely (uses only temporary folders, not your data):**

```bash
cd /var/www/ioesspie/app
sudo -u ioesspie npm run test:backup
```

All tests must say `ok`. This also proves GNU `tar`/`gzip` on Ubuntu behave as expected.

**3.4 Install the units and (optional) settings:**

```bash
cd /var/www/ioesspie/app
sudo cp deploy/systemd/ioesspie-backup.service deploy/systemd/ioesspie-backup.timer /etc/systemd/system/
sudo install -m 0644 deploy/backup.env.example /etc/ioesspie/backup.env     # optional
sudo systemctl daemon-reload
systemd-analyze verify /etc/systemd/system/ioesspie-backup.service /etc/systemd/system/ioesspie-backup.timer
```

`systemd-analyze verify` should print nothing (or only harmless notes). If `/etc/ioesspie/portfolio.env` sets `DB_PATH`/`UPLOADS_DIR` they override the unit defaults. If your database/uploads are **not** under `/var/lib/ioesspie`, adjust `ReadWritePaths=` / `ReadOnlyPaths=` in the unit (the database directory must be writable: SQLite needs the `-shm` file even to read a WAL database).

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
* A lock file (`backup.lock`) prevents overlapping runs (timer vs. manual). The second one exits with code 75 and changes nothing. A lock left behind by a crash is detected (dead PID) and replaced.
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
* The newest `BACKUP_LOCAL_KEEP` (default 2) *valid* sets are always kept, so a valid copy is always on the server.
* An older set is deleted from staging **only if** every destination in `BACKUP_REQUIRED_DESTINATIONS` (default `oci`) has a verified marker (written by Task 2 after reading the copy back and matching its `SHA256SUMS` digest). A set whose upload failed or has not happened yet is kept and retried.
* Until Task 2 exists nothing is ever pruned – by design. Each set is only a few MB for this site; the disk-space guard (section 10) stops runs before the disk can fill. If you want server-only retention meanwhile, put `BACKUP_REQUIRED_DESTINATIONS=none` and `BACKUP_LOCAL_KEEP=5` in `/etc/ioesspie/backup.env`.
* A set that fails validation is reported and never deleted automatically (and is not counted as a valid copy).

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

`status` reports a problem if: no successful backup yet, the last success is older than `BACKUP_MAX_AGE_HOURS`, the last run failed, or free disk space is below the reserve.

## 8. Trigger a manual backup

```bash
sudo systemctl start ioesspie-backup.service      # recommended: same sandbox, same logging as the timer
sudo journalctl -u ioesspie-backup.service -n 30 --no-pager
```

It waits until finished and returns an error if the backup failed. It is safe at any time (even while someone is using the Admin GUI) and never restarts the website.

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

Before each run the tool checks that `free space ≥ reserve (2 GiB) + 2 × (database + WAL) + 2 × uploads size`. If not, it **fails without deleting anything** and says so. This is what bounds staging growth while sets are waiting for Task 2. If it triggers: free space elsewhere or lower the reserve consciously – do not delete sets that have not been verified at OCI.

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

Clean up when finished: `rm -rf "$TEST"` (only this temporary folder).

### 11.2 Production database restore (manual, with a short outage)

Use when the live database is lost or damaged. Allow ~10 minutes. The website will be unavailable (Nginx shows 502) between steps 3 and 7.

**1. Compare backup and live data (read-only):**

```bash
sudo -u ioesspie "$BK" restore plan "$ID"
```

It prints row counts and the newest content timestamps. If it says **WARNING: the LIVE database contains newer content** (exit code 3), restoring *will discard* those newer changes. Stop and think; choose a newer backup, or accept the loss knowingly.

**2. Make a safety backup of the current state** (skip only if the live database is too damaged to read):

```bash
sudo systemctl start ioesspie-backup.service
sudo -u ioesspie "$BK" list | tail -2             # note the new ID: this is your "pre-restore" set
```

**3. Stop the application** (this lets SQLite close cleanly and removes the WAL/SHM files):

```bash
sudo systemctl stop ioesspie.service
ls -l /var/lib/ioesspie/                          # portfolio.db-wal / -shm should be gone now
```

**4. Move the current database aside – do not delete it** (moves `portfolio.db`, and any leftover `-wal`/`-shm`, together):

```bash
TS=$(date +%Y%m%d-%H%M%S)
sudo -u ioesspie mkdir -m 0700 /var/lib/ioesspie/pre-restore-$TS
sudo -u ioesspie sh -c "mv /var/lib/ioesspie/portfolio.db* /var/lib/ioesspie/pre-restore-$TS/"
ls -l /var/lib/ioesspie/pre-restore-$TS/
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
ls -l /var/lib/ioesspie/                                           # owner ioesspie; same mode as before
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
sudo -u ioesspie mkdir -m 0700 /var/lib/ioesspie/uploads.restoring
sudo -u ioesspie tar -xzpf /var/backups/ioesspie/sets/$ID/uploads.tar.gz -C /var/lib/ioesspie/uploads.restoring --no-same-owner
sudo -u ioesspie "$BK" restore extract "$ID" --dest /var/tmp/uploads-check-$TS     # optional second verification (isolated)
# swap (the old folder is kept, not deleted):
sudo -u ioesspie mv /var/lib/ioesspie/uploads /var/lib/ioesspie/uploads.pre-restore-$TS
sudo -u ioesspie mv /var/lib/ioesspie/uploads.restoring /var/lib/ioesspie/uploads
ls -l /var/lib/ioesspie/uploads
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
| `Database not found or inaccessible` | wrong `DB_PATH`, permissions | `ls -l /var/lib/ioesspie`; `systemctl cat ioesspie-backup.service`; check `DB_PATH` in `/etc/ioesspie/portfolio.env`. Nothing was created or changed. |
| `database disk image is malformed` / `integrity_check failed` | the live database (or the snapshot) is damaged | Do **not** stop or overwrite anything. The last valid set is still in `sets/`. Run `validate --all --deep`, then consider restore 11.2 from the newest valid set. |
| `missing expected table(s)` | `DB_PATH` points at an empty/wrong DB | Fix the path. |
| `Not enough free disk space` | disk almost full | Section 10. Nothing was deleted. |
| `Another backup/maintenance run is active` (exit 75) | a backup is already running | Wait; check `systemctl status`. A stale lock from a crash heals itself on the next run. |
| `Upload "…" is referenced by the database but was skipped` | a file was being uploaded exactly during the run | Just run again. |
| `status` says "last successful backup is N h old" | timer disabled/server was off/runs failing | `systemctl list-timers`, `journalctl -u ioesspie-backup -p err`. |
| Unit fails with `status=226/NAMESPACE` or `Failed to set up mount namespacing` | `/var/backups/ioesspie` missing or `ReadWritePaths` wrong | Step 3.2; check paths in the unit. |
| `EACCES` / permission denied | wrong owner of `/var/backups/ioesspie` | `sudo chown -R ioesspie:ioesspie /var/backups/ioesspie; sudo chmod 700 /var/backups/ioesspie` |
| A set in `sets/` shows INVALID | disk corruption or manual change | Do not delete it. `sudo -u ioesspie mv /var/backups/ioesspie/sets/<ID> /var/backups/ioesspie/quarantine/` after making sure another valid set exists (and, once Task 2 exists, that OCI/MacBook hold a good copy). |

Every failed run leaves a small record in `failed/` and `status.json`, removes its temporary files and never removes an older valid set.

## 13. SQLite WAL considerations

* The app sets `journal_mode=WAL` (`server/db.js`). Committed data may live only in `portfolio.db-wal` until a checkpoint. **Copying `portfolio.db` alone while the app runs can lose recent changes or produce a torn file** – this is why the tool uses the Online Backup API and never `cp`.
* `-wal` and `-shm` belong to the live database only. Backups contain none of them (the snapshot is converted to `journal_mode=DELETE`); validation rejects a set that contains one.
* When restoring, **move `portfolio.db`, `-wal` and `-shm` away together** and never leave an old `-wal` beside a restored database (11.2 step 4).
* The backup opens the live database read-only, so it never checkpoints, truncates or resets the WAL. It does need write access to the database *directory* because SQLite must open the `-shm` file; the unit grants exactly that and nothing else.
* Offline copies are safe only if the app is stopped first (clean shutdown checkpoints the WAL) – and even then use the tool.

## 14. Interface for Task 2

Task 2 must **reuse** the set format and CLI below and must not invent another format.

**Sets to transfer:** `sudo -u ioesspie "$BK" pending --destination oci [--json]` – valid sets not yet verified at that destination, oldest first (`--json` gives `id`, `dir`, `created_at_utc`). Destination names: `[a-z0-9_-]{1,32}`, use `oci` (and e.g. `macbook` if tracked on the server).
**Locate a set:** `"$BK" path <id>` → `/var/backups/ioesspie/sets/<id>`.

**Recommended transfer procedure (per set):**

1. Upload the files of the set directory under one object prefix `<id>/`: `uploads.tar.gz`, `portfolio.db`, then **`manifest.json` and `SHA256SUMS` last** (their presence means the upload finished).
2. Read back `<id>/SHA256SUMS` from OCI, compute its SHA-256 (`sha256sum`), and verify the remote objects' sizes/checksums against it.
3. Only then record it: `"$BK" mark-transferred <id> --destination oci --checksums-sha256 <sha256 of the SHA256SUMS you read back> [--remote-ref <bucket/prefix>]`. The command refuses (exit 1) if the digest does not equal the local set's, so a marker always proves a byte-identical remote copy.
4. A successful `create` (or `prune`) then removes older staged sets that are verified everywhere required. Never delete staged sets from Task 2 yourself.

**Verify a downloaded/remote copy independently** (e.g. on the MacBook, before trusting it): put the four files in a folder named like the ID and run
`node scripts/backup/backup.js validate /path/to/<id> --deep` (needs `npm install`; the tool works on any set directory) and
`node scripts/backup/restore.js extract /path/to/<id> --dest <empty dir>` for a full restore test.

**Rules for Task 2:** read sets only from `sets/` (never `tmp/`); don't modify files inside a set; OCI and MacBook retention (max 5 valid sets each, delete the oldest only after a newer set is verified there) is Task 2's job; to integrate into the schedule use a separate transfer unit that runs after `ioesspie-backup.service` (e.g. `OnSuccess=` or a wrapper) **and** also retries `pending` sets when the day's backup failed; exit codes: `backup.js` 0 ok · 1 failure · 2 usage · 75 locked (retry later). `mark-transferred`/`prune` take the same lock as `create`, so run them sequentially.

## Appendix – quick command reference

```bash
BK=/var/www/ioesspie/app/scripts/backup/ioesspie-backup
sudo systemctl start ioesspie-backup.service           # backup now
sudo -u ioesspie "$BK" status                          # health
sudo -u ioesspie "$BK" list                            # sets
sudo -u ioesspie "$BK" validate --all --deep           # verify everything
sudo -u ioesspie "$BK" restore extract "$ID" --dest /var/tmp/rt-test    # isolated restore test
sudo -u ioesspie "$BK" restore plan "$ID"              # backup vs live comparison
sudo journalctl -u ioesspie-backup.service -n 50 --no-pager
```
