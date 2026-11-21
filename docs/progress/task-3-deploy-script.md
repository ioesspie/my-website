# Task 3 Progress — One-Command Safe Production Deploy & Orphaned Upload Media Cleanup

## What Was Built

### 1. One-Command Safe Production Deploy (`npm run deploy:oracle`)
- **[`scripts/deploy-oracle.sh`](../../scripts/deploy-oracle.sh)** (`0755`, `#!/usr/bin/env bash`, `set -euo pipefail`):
  - **Local pre-flight:** Verifies clean local working tree, fetches `origin main`, confirms local `main` equals `origin/main`, and runs `npm test` + `npm run test:backup` (skippable with `--skip-tests`).
  - **Remote safety & deploy over `ssh "${DEPLOY_HOST:-oracle}"`:**
    1. Verifies passwordless `sudo -n`, checks `/var/www/ioesspie/app` is on `main` and clean (`git status --porcelain`).
    2. Records `OLD_HEAD`, fetches `origin main`, computes `NEW_HEAD`, verifies fast-forward ancestry, and exits `0` ("Already up to date") when nothing changed unless `--force-units` or `--restart` is passed.
    3. Prints `git log --oneline OLD_HEAD..NEW_HEAD` and changed files; notes when `migrations/` changed.
    4. Takes a pre-deploy safety backup via `sudo -n systemctl start ioesspie-backup.service` (aborts deploy on failure) and records the latest backup ID from `ioesspie-backup list | tail -n 1`.
    5. Fast-forwards `origin/main` as `ioesspie`.
    6. Conditionally runs `env HOME=/tmp npm ci --omit=dev` as `ioesspie` only if `package.json` or `package-lock.json` changed.
    7. Conditionally installs the 5 explicit systemd unit files (`ioesspie.service`, `ioesspie-backup.service`, `ioesspie-backup.timer`, `ioesspie-backup-transfer.service`, `ioesspie-backup-transfer.timer`) and `50-ioesspie-backup.rules` with `sudo -n install -o root -g root -m 0644`, then runs `systemctl daemon-reload` and `systemd-analyze verify` without altering timer enablement.
    8. Restarts `ioesspie.service` and runs a 15-attempt (~15 s) health check verifying `systemctl is-active`, `http://127.0.0.1:3000/` (`200`), and `http://127.0.0.1:3000/api/settings` (`200`).
    9. **Automatic rollback on failed restart/health check:** Prints `journalctl -u ioesspie.service -n 40 --no-pager`, runs `git reset --hard OLD_HEAD`, re-runs `npm ci --omit=dev` and unit reinstalls if they had changed, restarts, re-checks health, reminds the owner to restore the pre-deploy backup manually via [`docs/BACKUP_GUIDE.md`](../BACKUP_GUIDE.md) §11.2 if a migration damaged data (never restores DB automatically), and exits non-zero.
    10. Verifies `https://iancujelea.com` returns HTTP `200` from the MacBook and prints a compact summary (old → new commit, deps reinstalled, units reinstalled, pre-deploy backup ID).
  - **Flags:** `--dry-run`, `--skip-tests`, `--force-units`, `--restart`, `-h`/`--help`.
- **[`package.json`](../../package.json):** Added `"deploy:oracle": "bash scripts/deploy-oracle.sh"`.
- **Documentation updates:**
  - [`docs/infrastructure/ORACLE_SERVER.md`](../infrastructure/ORACLE_SERVER.md) §9 updated with the `npm run deploy:oracle` workflow, flags, rollback behavior, and untouched paths.
  - [`PROJECT.md`](../../PROJECT.md) §§2, 7, 10 updated with `npm run deploy:oracle`, `server/mediaCleanup.js`, and `npm run clean-uploads`.
  - [`docs/README.md`](../README.md) updated with a "Deploy to production" quick-navigation link and Task 3 progress entry.

### 2. Reference-Checked Orphaned Upload Media Cleanup (`server/mediaCleanup.js` & `server/cleanUploads.js`)
- **[`server/mediaCleanup.js`](../../server/mediaCleanup.js):**
  - `resolveUploadFilePath`: Strictly accepts local paths matching `/^\/uploads\/(images|audio)\/[a-f0-9]{16}\.[a-z0-9]{2,5}$/` and verifies the resolved path is a direct child of `UPLOADS_DIR/images` or `UPLOADS_DIR/audio` (never touches `/images/...` static assets or external `https://...` URLs).
  - `isMediaReferenced` & `deleteMediaIfUnreferenced`: Checks all 6 upload-bearing columns (`films.poster_path`, `film_images.image_path`, `projects.image_path`, `about.avatar_path`, `tracks.album_art_path`, `tracks.audio_path`) and unlinks unreferenced files when tracks, films, stills, projects, or about avatars are updated (`PUT`) or deleted (`DELETE`).
  - `pruneOrphanedUploads`: Scans `UPLOADS_DIR/images` and `UPLOADS_DIR/audio`, skips files younger than `minAgeMs` (default 1 hour) and dotfiles, and removes unreferenced files.
- **[`server/cleanUploads.js`](../../server/cleanUploads.js) (`npm run clean-uploads`):** CLI orphan sweep supporting `--dry-run` and `--all` (`minAgeMs = 0`).
- **Admin routes & tests:** Wired into `server/routes/tracks.js`, `films.js`, `projects.js`, `about.js`, with full integration tests added in `server/test.js`.

## Key Design Decisions

- **Permission-safe repo execution:** Because `/var/www/ioesspie` is `0750 ioesspie:ioesspie`, all remote repo commands execute via `sudo -n -u ioesspie sh -c 'cd /var/www/ioesspie/app && "$@"' _ "$@"` and all unit/Polkit installs use explicit file arrays — never shell globs inside `/var/www/ioesspie`.
- **Single SSH session with live streaming:** Remote steps run in one `ssh` session (`bash -s -- ... <<'REMOTE_EOF'`) piped through a local `filter_remote_output` helper so step output streams in real time while structured summary metadata is captured for the final Mac-side summary after the public HTTPS check.
- **No automatic DB restore:** Failed deploys roll back code, dependencies, and unit files automatically, but never touch `/var/lib/ioesspie/portfolio.db`; the operator decides whether to restore the pre-deploy backup using §11.2.
- **Zero secret exposure & strict boundaries:** Never reads/prints env files and never modifies `/etc/ioesspie/*`, `/var/lib/ioesspie/*`, `/var/backups/ioesspie/*` contents, Nginx configs, or systemd timer enablement.

## Verification

All local checks were run on macOS without SSHing to Oracle (live `--dry-run` and first real deploy deferred to the operator):

| Check | Result |
|---|---|
| `chmod 755 scripts/deploy-oracle.sh` | Mode `-rwxr-xr-x` |
| `bash -n scripts/deploy-oracle.sh` (plus `bash -n` on extracted remote heredoc) | Passed (exit 0) |
| `shellcheck scripts/deploy-oracle.sh` | Not installed on host (`command -v shellcheck` absent) |
| `bash scripts/deploy-oracle.sh --help` | Passed (exit 0, printed usage) |
| `npm test` | Passed (`44/44` suite entries / all media-cleanup & API tests, `0` failed) |
| `npm run test:backup` | Passed (`57/57` tests, `0` failed) |
| `git diff --check` | Passed (exit 0, no whitespace errors) |

### Live Production Rollout & Orphan Cleanup Verification
- `npm run deploy:oracle -- --dry-run --skip-tests`: Verified read-only pre-flight and remote diff preview (`a9ebd063b0ee -> ddeb9fcf9ccc`).
- `npm run deploy:oracle -- --skip-tests`: Deployed `ddeb9fc` live to Oracle VM (took pre-deploy backup `20261121T005216Z-57c4155d`, fast-forwarded `main`, ran `npm ci --omit=dev`, restarted `ioesspie.service`, passed health checks on attempt 2/15, and verified `https://iancujelea.com` HTTP `200`).
- Live one-time orphan sweep on Oracle (`cleanUploads.js --all`): Removed 7 orphaned files (4 old images + 3 old audio files) while preserving the 2 active referenced files.
- Post-cleanup live backup (`20261121T005323Z-ad19d6e5`): `uploads.tar.gz` shrank from `21.5 MiB` (9 files) down to `2.8 MiB` (2 active files), uploaded & verified in OCI Object Storage, and pulled & `--deep` verified on the MacBook.
