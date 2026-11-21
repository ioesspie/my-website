#!/usr/bin/env bash
set -euo pipefail

# One-command safe production deploy to Oracle Cloud VM.
# Usage: npm run deploy:oracle -- [--dry-run] [--skip-tests] [--force-units] [--restart]

DEPLOY_HOST="${DEPLOY_HOST:-oracle}"
SITE_URL="https://iancujelea.com"

DRY_RUN=0
SKIP_TESTS=0
FORCE_UNITS=0
RESTART=0

usage() {
  cat <<'EOF'
Usage: scripts/deploy-oracle.sh [options]
       npm run deploy:oracle -- [options]

Safely deploys pushed `main` to the live Oracle Cloud VM via SSH.

Options:
  --dry-run       Read-only mode: run local pre-flight, fetch on Oracle, and
                  print what would happen without backing up, merging,
                  installing units, or restarting.
  --skip-tests    Skip local `npm test` and `npm run test:backup` pre-flight.
  --force-units   Reinstall systemd units and Polkit rule even if unchanged
                  (proceeds even when Oracle is already at origin/main).
  --restart       Restart ioesspie.service even when Oracle is already at
                  origin/main.
  -h, --help      Show this help message and exit.

Environment:
  DEPLOY_HOST     SSH host alias to deploy to (default: oracle).
EOF
}

step() {
  printf '\n==> %s\n' "$1"
}

die() {
  printf 'ERROR: %s\n' "$1" >&2
  exit 1
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run)
      DRY_RUN=1
      ;;
    --skip-tests)
      SKIP_TESTS=1
      ;;
    --force-units)
      FORCE_UNITS=1
      ;;
    --restart)
      RESTART=1
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      printf 'ERROR: Unknown option: %s\n\n' "$1" >&2
      usage >&2
      exit 2
      ;;
  esac
  shift
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
cd "${REPO_ROOT}"

# ---------------------------------------------------------------------------
# Local pre-flight checks
# ---------------------------------------------------------------------------
step "Local pre-flight checks"

if ! git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  die "Not inside a Git repository."
fi

if [[ -n "$(git status --porcelain)" ]]; then
  printf 'Local working tree is dirty:\n' >&2
  git status --short >&2
  die "Commit, stash, or clean local changes before deploying."
fi

git fetch origin main

LOCAL_MAIN="$(git rev-parse --verify refs/heads/main 2>/dev/null)" \
  || die "Local branch 'main' does not exist."
ORIGIN_MAIN="$(git rev-parse --verify refs/remotes/origin/main 2>/dev/null)" \
  || die "Remote-tracking branch 'origin/main' does not exist."

if [[ "${LOCAL_MAIN}" != "${ORIGIN_MAIN}" ]]; then
  die "Local main (${LOCAL_MAIN:0:12}) does not match origin/main (${ORIGIN_MAIN:0:12}). Push or pull main first."
fi

CURRENT_BRANCH="$(git rev-parse --abbrev-ref HEAD)"
if [[ "${CURRENT_BRANCH}" != "main" ]]; then
  printf 'Note: local HEAD is on branch "%s"; deploying pushed main (%s).\n' \
    "${CURRENT_BRANCH}" "${LOCAL_MAIN:0:12}"
else
  printf 'Local main matches origin/main (%s) and working tree is clean.\n' "${LOCAL_MAIN:0:12}"
fi

if [[ "${SKIP_TESTS}" -eq 0 ]]; then
  step "Running local test suites"
  npm test
  npm run test:backup
else
  printf 'Skipping local tests (--skip-tests).\n'
fi

# ---------------------------------------------------------------------------
# Remote deploy on Oracle
# ---------------------------------------------------------------------------
step "Connecting to ${DEPLOY_HOST}"

REMOTE_META="$(mktemp)"
trap 'rm -f "${REMOTE_META}"' EXIT

filter_remote_output() {
  local meta_file="$1"
  local line
  while IFS= read -r line || [[ -n "${line}" ]]; do
    if [[ "${line}" == __DEPLOY_META__* ]]; then
      printf '%s\n' "${line}" > "${meta_file}"
    else
      printf '%s\n' "${line}"
    fi
  done
}

rc=0
ssh "${DEPLOY_HOST}" bash -s -- "${DRY_RUN}" "${FORCE_UNITS}" "${RESTART}" <<'REMOTE_EOF' | filter_remote_output "${REMOTE_META}" || rc=$?
set -euo pipefail

DRY_RUN="$1"
FORCE_UNITS="$2"
RESTART="$3"

APP_DIR="/var/www/ioesspie/app"
SYSTEMD_UNITS=(
  "ioesspie.service"
  "ioesspie-backup.service"
  "ioesspie-backup.timer"
  "ioesspie-backup-transfer.service"
  "ioesspie-backup-transfer.timer"
)
POLKIT_RULE="50-ioesspie-backup.rules"

step() {
  printf '\n==> [remote] %s\n' "$1"
}

die() {
  printf 'ERROR [remote]: %s\n' "$1" >&2
  exit 1
}

# /var/www/ioesspie is 0750 ioesspie:ioesspie, so the SSH user cannot cd into
# it or expand globs inside it. Always run repo commands as ioesspie.
run_as_app() {
  sudo -n -u ioesspie sh -c 'cd /var/www/ioesspie/app && "$@"' _ "$@"
}

install_units() {
  local unit
  local verify_paths=()
  for unit in "${SYSTEMD_UNITS[@]}"; do
    sudo -n install -o root -g root -m 0644 \
      "${APP_DIR}/deploy/systemd/${unit}" \
      "/etc/systemd/system/${unit}"
    verify_paths+=("/etc/systemd/system/${unit}")
  done
  sudo -n install -o root -g root -m 0644 \
    "${APP_DIR}/deploy/polkit/${POLKIT_RULE}" \
    "/etc/polkit-1/rules.d/${POLKIT_RULE}"
  sudo -n systemctl daemon-reload
  sudo -n systemd-analyze verify "${verify_paths[@]}"
}

health_check() {
  local attempt root_code settings_code
  for attempt in $(seq 1 15); do
    if sudo -n systemctl is-active --quiet ioesspie.service; then
      root_code="$(curl -fsS --max-time 3 -o /dev/null -w '%{http_code}' http://127.0.0.1:3000/ 2>/dev/null || true)"
      settings_code="$(curl -fsS --max-time 3 -o /dev/null -w '%{http_code}' http://127.0.0.1:3000/api/settings 2>/dev/null || true)"
      if [[ "${root_code}" == "200" && "${settings_code}" == "200" ]]; then
        printf 'Health check passed on attempt %d/15 (service=active, /=200, /api/settings=200).\n' "${attempt}"
        return 0
      fi
    fi
    sleep 1
  done
  return 1
}

rollback() {
  printf '\n!!! Health check failed. Showing last 40 lines of ioesspie.service logs:\n' >&2
  sudo -n journalctl -u ioesspie.service -n 40 --no-pager >&2 || true

  printf '\n!!! Rolling back to %s...\n' "${OLD_HEAD:0:12}" >&2
  if [[ "${OLD_HEAD}" != "${NEW_HEAD}" ]]; then
    run_as_app git reset --hard "${OLD_HEAD}"
  fi
  if [[ "${DEPS_CHANGED}" -eq 1 ]]; then
    printf 'Reinstalling previous dependencies (npm ci --omit=dev)...\n' >&2
    run_as_app env HOME=/tmp npm ci --omit=dev
  fi
  if [[ "${UNITS_CHANGED}" -eq 1 ]]; then
    printf 'Reinstalling previous systemd units and Polkit rule...\n' >&2
    install_units
  fi
  sudo -n systemctl restart ioesspie.service || true

  if health_check; then
    printf 'Rollback succeeded: ioesspie.service is active and healthy at %s.\n' "${OLD_HEAD:0:12}" >&2
  else
    printf 'CRITICAL: ioesspie.service is STILL unhealthy after rollback to %s!\n' "${OLD_HEAD:0:12}" >&2
    sudo -n journalctl -u ioesspie.service -n 40 --no-pager >&2 || true
  fi

  printf '\nREMINDER: This script never restores the SQLite database automatically.\n' >&2
  printf 'If a migration modified or damaged data, restore manually using docs/BACKUP_GUIDE.md §11.2.\n' >&2
  printf 'Pre-deploy backup: %s\n' "${PRE_DEPLOY_BACKUP:-unknown}" >&2
  exit 1
}

# Verify non-interactive sudo works before starting
sudo -n true || die "Passwordless sudo (sudo -n) is required on the remote host."

# Step 1: Verify remote checkout is clean and on main
step "Checking remote checkout state"
REMOTE_BRANCH="$(run_as_app git rev-parse --abbrev-ref HEAD)"
if [[ "${REMOTE_BRANCH}" != "main" ]]; then
  die "Remote checkout is on branch '${REMOTE_BRANCH}', expected 'main'."
fi

REMOTE_STATUS="$(run_as_app git status --porcelain)"
if [[ -n "${REMOTE_STATUS}" ]]; then
  printf '%s\n' "${REMOTE_STATUS}" >&2
  die "Remote checkout at ${APP_DIR} is dirty."
fi

# Step 2: Record OLD_HEAD, fetch, and compute NEW_HEAD
step "Fetching origin/main on Oracle"
OLD_HEAD="$(run_as_app git rev-parse HEAD)"
run_as_app git fetch origin main
NEW_HEAD="$(run_as_app git rev-parse origin/main)"

if [[ "${OLD_HEAD}" == "${NEW_HEAD}" && "${FORCE_UNITS}" -eq 0 && "${RESTART}" -eq 0 ]]; then
  printf 'Already up to date (%s).\n' "${OLD_HEAD:0:12}"
  exit 10
fi

# Step 3: Summarize incoming commits and changed files
step "Inspecting changes (${OLD_HEAD:0:12} -> ${NEW_HEAD:0:12})"
CHANGED_FILES=""
DEPS_CHANGED=0
UNITS_CHANGED=0
MIGRATIONS_CHANGED=0

if [[ "${OLD_HEAD}" != "${NEW_HEAD}" ]]; then
  if ! run_as_app git merge-base --is-ancestor "${OLD_HEAD}" "${NEW_HEAD}"; then
    die "Remote HEAD (${OLD_HEAD:0:12}) is not an ancestor of origin/main (${NEW_HEAD:0:12}); refusing non-fast-forward deploy."
  fi

  printf 'Commits to deploy:\n'
  run_as_app git log --oneline "${OLD_HEAD}..${NEW_HEAD}"

  CHANGED_FILES="$(run_as_app git diff --name-only "${OLD_HEAD}..${NEW_HEAD}")"
  printf '\nChanged files:\n%s\n' "${CHANGED_FILES}"

  if printf '%s\n' "${CHANGED_FILES}" | grep -qxE 'package\.json|package-lock\.json'; then
    DEPS_CHANGED=1
  fi
  if printf '%s\n' "${CHANGED_FILES}" | grep -qE '^deploy/(systemd|polkit)/'; then
    UNITS_CHANGED=1
  fi
  if printf '%s\n' "${CHANGED_FILES}" | grep -qE '^migrations/'; then
    MIGRATIONS_CHANGED=1
  fi
else
  printf 'No new commits (HEAD is already %s); continuing due to --force-units / --restart.\n' "${OLD_HEAD:0:12}"
fi

if [[ "${FORCE_UNITS}" -eq 1 ]]; then
  UNITS_CHANGED=1
fi

DEPS_YN="no"
[[ "${DEPS_CHANGED}" -eq 1 ]] && DEPS_YN="yes"
UNITS_YN="no"
[[ "${UNITS_CHANGED}" -eq 1 ]] && UNITS_YN="yes"

if [[ "${MIGRATIONS_CHANGED}" -eq 1 ]]; then
  printf '\nNote: New database migration file(s) detected; migrations run automatically on service start.\n'
fi

if [[ "${DRY_RUN}" -eq 1 ]]; then
  step "Dry-run plan (no changes made)"
  printf '  Commits:           %s -> %s\n' "${OLD_HEAD:0:12}" "${NEW_HEAD:0:12}"
  printf '  Pre-deploy backup: yes (ioesspie-backup.service)\n'
  printf '  Fast-forward pull: %s\n' "$( [[ "${OLD_HEAD}" != "${NEW_HEAD}" ]] && echo yes || echo no )"
  printf '  Reinstall deps:    %s\n' "${DEPS_YN}"
  printf '  Reinstall units:   %s\n' "${UNITS_YN}"
  printf '  Restart & verify:  yes (ioesspie.service + 127.0.0.1:3000 + https://iancujelea.com)\n'
  exit 10
fi

# Step 4: Pre-deploy safety backup
step "Running pre-deploy safety backup (ioesspie-backup.service)"
sudo -n systemctl start ioesspie-backup.service
PRE_DEPLOY_BACKUP="$(run_as_app ./scripts/backup/ioesspie-backup list | tail -n 1 || true)"
printf 'Pre-deploy backup complete: %s\n' "${PRE_DEPLOY_BACKUP:-unknown}"

# Step 5: Fast-forward merge origin/main
if [[ "${OLD_HEAD}" != "${NEW_HEAD}" ]]; then
  step "Fast-forwarding checkout to origin/main"
  run_as_app git merge --ff-only origin/main
fi

# Step 6: Reinstall dependencies if package.json or package-lock.json changed
if [[ "${DEPS_CHANGED}" -eq 1 ]]; then
  step "Dependencies changed; running npm ci --omit=dev"
  run_as_app env HOME=/tmp npm ci --omit=dev
fi

# Step 7: Reinstall systemd units and Polkit rule if changed or --force-units
if [[ "${UNITS_CHANGED}" -eq 1 ]]; then
  step "Installing systemd units and Polkit rule"
  install_units
fi

# Step 8 & 9: Restart service and health-check (rollback automatically on failure)
step "Restarting ioesspie.service and running health checks"
if ! sudo -n systemctl restart ioesspie.service || ! health_check; then
  rollback
fi

printf '__DEPLOY_META__|%s|%s|%s|%s|%s\n' \
  "${OLD_HEAD:0:12}" "${NEW_HEAD:0:12}" \
  "${DEPS_YN}" "${UNITS_YN}" "${PRE_DEPLOY_BACKUP:-unknown}"
REMOTE_EOF

if [[ "${rc}" -eq 10 ]]; then
  exit 0
fi
if [[ "${rc}" -ne 0 ]]; then
  exit "${rc}"
fi

# ---------------------------------------------------------------------------
# Step 10: Public HTTPS check from Mac + summary
# ---------------------------------------------------------------------------
step "Verifying public site from Mac (${SITE_URL})"

PUBLIC_OK=0
PUBLIC_CODE="000"
for attempt in 1 2 3; do
  PUBLIC_CODE="$(curl -fsSI --max-time 15 -o /dev/null -w '%{http_code}' "${SITE_URL}" 2>/dev/null || true)"
  if [[ "${PUBLIC_CODE}" == "200" ]]; then
    PUBLIC_OK=1
    break
  fi
  sleep 2
done

if [[ "${PUBLIC_OK}" -ne 1 ]]; then
  die "Public check failed: ${SITE_URL} returned HTTP ${PUBLIC_CODE:-000} (expected 200). Local service on Oracle is active; check Nginx/Cloudflare."
fi

META_LINE="$(cat "${REMOTE_META}" 2>/dev/null || true)"
IFS='|' read -r _ META_OLD META_NEW META_DEPS META_UNITS META_BACKUP <<< "${META_LINE}"

step "Deploy succeeded"
printf '  Commits:           %s -> %s\n' "${META_OLD:-unknown}" "${META_NEW:-unknown}"
printf '  Deps reinstalled:  %s\n' "${META_DEPS:-unknown}"
printf '  Units reinstalled: %s\n' "${META_UNITS:-unknown}"
printf '  Pre-deploy backup: %s\n' "${META_BACKUP:-unknown}"
printf '  Public HTTPS:      %s (HTTP 200)\n' "${SITE_URL}"
