# Ioesspie Portfolio — Project Architecture & Technical Reference

This document is the authoritative source of truth for the Ioesspie portfolio website's architecture, conventions, data model, APIs, and operational design. See [`docs/README.md`](docs/README.md) for the full documentation index.

---

## 1. Project Overview

**Ioesspie** is a personal retro vinyl-themed portfolio, film review publication, and analog sound lounge web application.

- **Core functionality:**
  - **Public site (`/`, `/iancu.html`):** Interactive vinyl turntable audio player (custom uploaded tracks + Web Audio vinyl crackle), published film reviews with ratings/stills/metadata, portfolio projects with multiple labeled links, About Me profile, and a Cloudflare Turnstile-protected contact form delivered via Resend.
  - **Admin dashboard (`/admin`, `/admin.html`):** Session-authenticated studio UI for managing film reviews (draft/publish, posters, stills, positioning/zoom, optional TMDB import), music tracks (upload audio/artwork, set current track), projects, About Me profile, site settings (crackle), and manual local/systemd backups.
- **Main technologies & dependencies (`package.json`):**
  - **Runtime:** Node.js (`>=20`, 22 LTS recommended), CommonJS modules.
  - **Backend:** `express` (`^4.21.0`), `express-session` (`^1.18.1`), `better-sqlite3` (`^12.0.0`), `multer` (`^2.0.0`), `dotenv` (`^16.4.5`).
  - **Frontend:** Vanilla HTML5, CSS3 (`mainStyle.css`, `admin.css`), and vanilla JavaScript (`iancu.js`, `admin.js`), plus Tailwind CSS CDN, Font Awesome CDN, Google Fonts, and Cloudflare Turnstile widget.
  - **External APIs (server-side):** Resend HTTP API (contact email), Cloudflare Turnstile Siteverify API (CAPTCHA), TMDB v3/v4 API (optional movie lookup).
  - **Testing:** Node.js built-in test runner (`node --test`).

---

## 2. Repository Structure

```text
.
├── server/                     # Express application, DB, auth, middleware, routes, tests
│   ├── index.js                # App entry point, middleware, static whitelist, route mounting, graceful shutdown
│   ├── db.js                   # SQLite connection (WAL + FK), migration runner, closeDb()
│   ├── sessionStore.js         # Custom SQLiteSessionStore for express-session
│   ├── password.js             # Node crypto.scrypt password hashing & timing-safe verification
│   ├── validate.js             # Shared input normalizers & schema validation helpers
│   ├── mediaCleanup.js         # Reference-checked uploaded media deletion & orphan sweep helpers
│   ├── backupTrigger.js        # Admin backup runners (systemd & local modes)
│   ├── seed.js                 # CLI: run migrations, create admin, seed 4 sample films if empty
│   ├── importDefaults.js       # CLI: idempotent importer from server/default-content/*.json
│   ├── setPassword.js          # CLI: create/update admin password & clear sessions
│   ├── cleanUploads.js         # CLI: scan & prune orphaned uploaded files (--dry-run, --all)
│   ├── test.js                 # Integration tests for API routes (temp DB & uploads)
│   ├── backup-route.test.js    # Unit/integration tests for /api/admin/backup & backupTrigger
│   ├── middleware/
│   │   ├── requireAdmin.js     # Session auth guard (401 if unauthenticated)
│   │   └── csrf.js             # Per-session synchronizer CSRF token (getToken, requireCsrf)
│   ├── routes/                 # Modular Express routers (publicRouter / adminRouter)
│   │   ├── auth.js             # Login (rate-limited), logout, session check
│   │   ├── films.js            # Film reviews + film_images CRUD & publish/unpublish
│   │   ├── projects.js         # Projects + project_links CRUD & publish/unpublish
│   │   ├── about.js            # Single-row About Me profile (id = 1)
│   │   ├── tracks.js           # Music tracks CRUD & set-current
│   │   ├── settings.js         # Whitelisted site settings (crackle_enabled, crackle_volume)
│   │   ├── upload.js           # Multer image (5 MB) & audio (20 MB) upload endpoints
│   │   ├── contact.js          # Turnstile config, rate-limited contact submission via Resend
│   │   ├── tmdb.js             # Optional TMDB search & movie detail mapper (read-only)
│   │   └── backup.js           # /api/admin/backup (status, csrf, POST trigger)
│   └── default-content/        # Git-tracked JSON defaults for importDefaults.js
├── migrations/                 # Append-only numbered SQL migrations (001–005)
├── scripts/backup/             # Task 1 & Task 2 backup, off-site sync & restore CLI tooling
│   ├── backup.js               # Main CLI: create, validate, list, status, pending, path, mark-transferred, prune
│   ├── transfer-oci.js         # Task 2A: Oracle VM -> OCI Object Storage uploader, verifier & cloud retention
│   ├── pull-macbook.js         # Task 2B: Read-only OCI -> MacBook sync, --deep validation & local retention
│   ├── restore.js              # Safe restore helper: extract, plan (never overwrites live data)
│   ├── local.js                # Guarded macOS/dev launcher reading .env.backup.local
│   ├── ioesspie-backup         # Production shell wrapper (--require-env-from /etc/ioesspie/portfolio.env --env-from /etc/ioesspie/backup.env)
│   ├── lib/                    # Modular backup & OCI internals (config, create, validate, sqlite, uploads, store, lock, prune, restore, fsutil, format, log, oci)
│   └── test/                   # Offline temp/mock test suites (backup.test.js, transfer.test.js, pull-macbook.test.js)
├── deploy/                     # Production & MacBook templates (manual install)
│   ├── backup.env.example      # Non-secret local staging backup config template
│   ├── oci-transfer.env.example # Non-secret Oracle -> OCI transfer config template
│   ├── macbook-pull.env.example # Placeholder MacBook read-only OCI pull config template
│   ├── systemd/                # ioesspie.service, ioesspie-backup.{service,timer}, ioesspie-backup-transfer.{service,timer}
│   ├── launchd/                # com.ioesspie.backup-pull.plist (macOS LaunchAgent)
│   └── polkit/                 # 50-ioesspie-backup.rules (allows ioesspie user to start backup unit)
├── docs/                       # Detailed operational guides, plans, and progress logs
│   ├── BACKUP_GUIDE.md         # Comprehensive Task 1 backup & recovery manual
│   ├── plans/                  # Layer 2: Implementation plans for upcoming features
│   └── progress/               # Layer 3: Completed implementation records & verification
├── public/                     # Static public assets (favicons, manifest, /public/images/*)
├── iancu.html, iancu.js, mainStyle.css   # Public portfolio frontend
├── iancu-films.html            # Standalone film reviews HTML shell
├── admin.html, admin.js, admin.css       # Admin dashboard frontend
├── data/                       # Runtime SQLite DB (git-ignored; default ./data/portfolio.db)
└── uploads/                    # Runtime user uploads (git-ignored; images/ & audio/)
```

---

## 3. Architecture and Data Flow

- **Frontend–Backend communication:**
  - The public frontend (`iancu.js`) and admin dashboard (`admin.js`) are served by Express and communicate exclusively via JSON `fetch()` calls to `/api/*` (with `cache: 'no-store'` on API responses).
  - Admin mutations use the `hifi.sid` HttpOnly session cookie (`credentials: 'same-origin'`).
- **Express pipeline (`server/index.js`):**
  1. Validates `SESSION_SECRET` at startup (exits if missing, `< 16` chars, or starts with `change-me`).
  2. Runs `runMigrations()` synchronously on startup.
  3. Applies security headers (`X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: strict-origin-when-cross-origin`), `express.json({ limit: '100kb' })`, and `express-session` backed by `SQLiteSessionStore`.
  4. Serves an **explicit whitelist** of root HTML/JS/CSS files (`PUBLIC_FILES`, `/`, `/admin`), `public/` static assets, `/images` from `public/images`, and `/uploads` from `UPLOADS_DIR` (`dotfiles: 'deny'`, `index: false`). The repository root is **never** served directly so `.env`, `data/`, and `server/` remain unreachable.
  5. Mounts public `/api/*` routers, applies `requireAdmin` to `/api/admin`, then mounts all `/api/admin/*` routers.
  6. Handles graceful shutdown on `SIGTERM`/`SIGINT` (closes idle keep-alive sockets, closes HTTP server with 10s force-exit timeout, closes SQLite connection).
- **Database access:** Synchronous `better-sqlite3` prepared statements and transactions (`db.transaction(...)`) shared via `server/db.js`.

---

## 4. Database

- **Technology:** SQLite via `better-sqlite3` (`journal_mode = WAL`, `foreign_keys = ON`).
- **Location:** `DB_PATH` env var, defaulting to `./data/portfolio.db`.
- **Migrations:** Numbered `.sql` files in `migrations/` run automatically in filename order inside transactions on `npm start`, `npm run seed`, `npm run import-defaults`, and `npm run set-password`. Applied filenames are tracked in `_migrations`. **Migrations are append-only — never edit an applied migration.**

### Schema (from `migrations/001`–`005` & `sessionStore.js`)

| Table | Purpose | Key Columns, Constraints & Indexes |
|---|---|---|
| `_migrations` | Migration tracking | `id` PK, `filename` UNIQUE NOT NULL, `applied_at` |
| `admins` | Admin accounts | `id` PK, `username` UNIQUE NOT NULL, `password_hash` NOT NULL, `created_at` |
| `sessions` | Express sessions (created by `SQLiteSessionStore`) | `sid` PK, `sess` NOT NULL, `expired_at` INTEGER NOT NULL |
| `films` | Film reviews | `id` PK, `title` NOT NULL, `year`, `director`, `genre` (comma-separated), `cast_members` (comma-separated), `rating` (0–10 half-stars, CHECK 0–10), `teaser`, `review`, `poster_path`, `poster_position` (JSON), `letterboxd_url`, `status` (`draft`\|`published`), `metadata` (JSON), `created_at`, `updated_at`. Indexes: `idx_films_status`, `idx_films_genre`, `idx_films_updated_at`. |
| `film_images` | Additional film stills | `id` PK, `film_id` FK → `films(id) ON DELETE CASCADE`, `image_path` NOT NULL, `image_position` (JSON), `caption`, `sort_order`. Index: `idx_film_images_film_id`. |
| `projects` | Portfolio projects | `id` PK, `title` NOT NULL, `description`, `tech_stack`, `source_url`, `live_url`, `image_path`, `image_position` (JSON), `status` (`draft`\|`published`, default `published`), `sort_order`, `created_at`, `updated_at`. Indexes: `idx_projects_status`, `idx_projects_sort`. |
| `project_links` | Labeled links per project | `id` PK, `project_id` FK → `projects(id) ON DELETE CASCADE`, `title` NOT NULL, `url` NOT NULL, `sort_order`, `created_at`. Index: `idx_project_links_project_id`. |
| `about` | Single-row About Me profile | `id` PK CHECK (`id = 1`), `name` NOT NULL, `headline`, `location`, `bio` NOT NULL, `skills`, `avatar_path`, `avatar_position` (JSON), `updated_at`. |
| `tracks` | Music library | `id` PK, `title` NOT NULL, `artist`, `album`, `album_art_path`, `album_art_position` (JSON), `audio_path`, `audio_format`, `is_current` (0/1), `created_at`. Indexes: `idx_tracks_is_current`, `idx_tracks_single_current` (UNIQUE WHERE `is_current = 1`). |
| `settings` | Site key/value settings | `key` PK, `value` NOT NULL, `updated_at`. Seeded defaults: `crackle_enabled` (`false`), `crackle_volume` (`0.5`). |

**Database vs. Filesystem:** Relational content, metadata, image positioning JSON, settings, admin credentials, and sessions live in SQLite. Uploaded binary media files live on the filesystem under `UPLOADS_DIR` (`images/`, `audio/`), referenced by `/uploads/...` path strings in SQLite.

---

## 5. API Reference

All `/api/*` responses include `Cache-Control: no-store`. All `/api/admin/*` routes are protected by `requireAdmin` (returning `401` if unauthenticated).

### Public Content & Contact (No Auth)
| Method | Path | Behavior |
|---|---|---|
| `GET` | `/api/films` | List published films (`?genre=` optional filter). |
| `GET` | `/api/films/genres` | Sorted distinct genres across published films. |
| `GET` | `/api/films/:id` | Single published film + `images`. |
| `GET` | `/api/projects` | List published projects + `links` (ordered by `sort_order`). |
| `GET` | `/api/projects/:id` | Single published project + `links`. |
| `GET` | `/api/about` | Site-wide About Me profile (`id = 1`). |
| `GET` | `/api/tracks` | All tracks (newest first). |
| `GET` | `/api/tracks/current` | Currently active track (`is_current = 1`), or `404`. |
| `GET` | `/api/settings` | Whitelisted settings (`crackle_enabled`, `crackle_volume`). |
| `GET` | `/api/contact/config` | Returns `{ siteKey }` for Cloudflare Turnstile. |
| `POST` | `/api/contact` | Validates input + honeypot, rate-limits (5/IP/15m), verifies Turnstile token, sends email via Resend. |

### Authentication
| Method | Path | Behavior |
|---|---|---|
| `POST` | `/api/auth/login` | `{ username, password }`. Rate-limited (5 fails/IP/15m). Regenerates session ID and sets `hifi.sid`. |
| `POST` | `/api/auth/logout` | Destroys session and clears `hifi.sid`. |
| `GET` | `/api/auth/check` | Requires `requireAdmin`. Returns `{ authenticated: true, username }`. |

### Admin Content Management (`requireAdmin`)
| Group | Endpoints | Notes |
|---|---|---|
| **Films** | `GET /api/admin/films`, `GET /api/admin/films/:id`, `POST /api/admin/films`, `PUT /api/admin/films/:id`, `POST /api/admin/films/:id/publish`, `POST /api/admin/films/:id/unpublish`, `DELETE /api/admin/films/:id` | Includes drafts. `POST` defaults to `draft`. `PUT` is partial update. `DELETE` cascades to `film_images`. |
| **Film Stills** | `POST /api/admin/films/:id/images`, `PUT /api/admin/films/images/:imageId`, `DELETE /api/admin/films/images/:imageId` | Attach, update caption/position/sort_order, or remove stills. |
| **Projects** | `GET /api/admin/projects`, `GET /api/admin/projects/:id`, `POST /api/admin/projects`, `PUT /api/admin/projects/:id`, `POST /api/admin/projects/:id/publish`, `POST /api/admin/projects/:id/unpublish`, `DELETE /api/admin/projects/:id` | Includes drafts. `POST` defaults to `published`. Syncs `project_links` with `source_url`/`live_url` in transactions. |
| **About** | `GET /api/admin/about`, `PUT /api/admin/about` | Reads/updates the single `about` row (`id = 1`). |
| **Tracks** | `POST /api/admin/tracks`, `PUT /api/admin/tracks/:id`, `PUT /api/admin/tracks/:id/set-current`, `DELETE /api/admin/tracks/:id` | `audio_format` derived server-side from extension. `set-current` atomically swaps `is_current`. |
| **Settings** | `PUT /api/admin/settings` | Upserts whitelisted keys (`crackle_enabled`, `crackle_volume`). |
| **Uploads** | `POST /api/admin/upload/image`, `POST /api/admin/upload/audio` | Multipart field `file`. Returns `{ path, ... }`. |
| **TMDB** | `GET /api/admin/movies/search?q=`, `GET /api/admin/movies/:id` | Read-only TMDB proxy with 10-min in-memory cache; requires `TMDB_API_KEY`. |
| **Backup** | `GET /api/admin/backup/csrf`, `GET /api/admin/backup/status`, `POST /api/admin/backup` | `POST` requires `X-CSRF-Token` header, takes no input, triggers `backupTrigger.js`. Returns `503` if `ADMIN_BACKUP_MODE` is unset. |

---

## 6. Authentication and Security

- **Password hashing:** Node's built-in `crypto.scrypt` (`N=16384, r=8, p=1`, 16-byte random salt, 64-byte key) with `crypto.timingSafeEqual` verification and dummy-hash timing equalization on unknown usernames (`server/password.js`, `server/routes/auth.js`).
- **Sessions:** `express-session` with `SQLiteSessionStore` (`sessions` table, 15-min expired cleanup). Cookie `hifi.sid` uses `httpOnly: true`, `sameSite: 'lax'`, `secure: NODE_ENV === 'production'`, `maxAge: 24h`. Session ID is regenerated on login; all sessions are wiped on `npm run set-password`.
- **CSRF protection:** `SameSite=Lax` session cookie across all admin endpoints, plus an explicit per-session synchronizer token (`X-CSRF-Token` verified with `timingSafeEqual`) on `POST /api/admin/backup` (`server/middleware/csrf.js`).
- **Contact & login abuse protection:** In-memory per-IP rate limiters (5 failed logins per 15 min; 5 contact submissions per 15 min), hidden honeypot field, and Cloudflare Turnstile verification.
- **Process isolation (backups):** `backup.js` parses only `DB_PATH`, `UPLOADS_DIR`, and `BACKUP_*` from `--env-from` / `--require-env-from` files; application secrets (`SESSION_SECRET`, API keys) are never injected into backup child environments.

---

## 7. File Uploads and Storage

- Handled by `server/routes/upload.js` using `multer.diskStorage`.
- **Storage path:** `UPLOADS_DIR` env var, defaulting to `./uploads` (`images/` and `audio/`).
- **Naming:** Server-generated 16-character random hex string + lowercase original extension (`<16-hex>.<ext>`). Client filenames are never used on disk.
- **Validation:** Both file extension and MIME type must match:
  - **Images (`<= 5 MB`):** `.jpg`/`.jpeg` (`image/jpeg`), `.png` (`image/png`), `.webp` (`image/webp`).
  - **Audio (`<= 20 MB`):** `.mp3`, `.ogg`, `.wav`, `.flac`, `.m4a`.
- **Serving:** Mounted at `/uploads` via `express.static(UPLOADS_DIR, { dotfiles: 'deny', index: false })` with `X-Content-Type-Options: nosniff`.
- **Flow:** Upload file first via `/api/admin/upload/*`, then pass returned `/uploads/...` path when creating/updating films, stills, projects, about, or tracks.
- **Lifecycle & Orphan Cleanup (`server/mediaCleanup.js`, `server/cleanUploads.js`):**
  - When a track, film, film still, project, or About profile is updated with a new media path or deleted, `deleteMediaIfUnreferenced(db, oldPath)` checks all 6 upload columns (`films.poster_path`, `film_images.image_path`, `projects.image_path`, `about.avatar_path`, `tracks.album_art_path`, `tracks.audio_path`) and unlinks the file from `UPLOADS_DIR` if no row references it.
  - Only strict `/uploads/(images|audio)/<16-hex>.<ext>` paths inside `UPLOADS_DIR` are ever unlinked; static `/images/...` assets and external `https://...` URLs are never touched.
  - `npm run clean-uploads` (`node server/cleanUploads.js [--dry-run] [--all]`) scans `UPLOADS_DIR` and prunes orphaned uploads older than 1 hour (or immediately with `--all`).

---

## 8. Backup Architecture (Task 1 & Task 2 Live in Production)

Full operational details and disaster recovery runbooks live in [`docs/BACKUP_GUIDE.md`](docs/BACKUP_GUIDE.md). *(Both Task 1 and Task 2 are deployed and live-verified across Oracle VM, private OCI Object Storage, and MacBook `launchd`, including an offline restore verification.)*

### Implemented (Task 1 — Server-Side & Local Foundation)
- **Creation (`scripts/backup/backup.js create`):**
  1. Acquires atomic hard-link lock (`BACKUP_DIR/backup.lock`) with stale-PID recovery (exits `75` if another run is active).
  2. Checks free disk space (`>= BACKUP_MIN_FREE_MB + 2*(db + wal) + 2*uploads`).
  3. Snapshots SQLite using `better-sqlite3` `db.backup()` on a **read-only** connection (captures WAL data without stopping Express or checkpointing/modifying the live DB; converts snapshot to `journal_mode=DELETE`).
  4. Archives `UPLOADS_DIR` into `uploads.tar.gz`, including only files with `mtime` before the DB snapshot started (skipping in-flight uploads).
  5. Writes `manifest.json` (format version `1`) and `SHA256SUMS`.
  6. Runs full validation (including deep archive extraction to scratch dir and dangling DB reference check) before atomically renaming `tmp/<ID>.partial` to `sets/<ID>/`.
- **Validation & Restoration (`restore.js`):**
  - `backup.js validate <id|path>|--all|--latest [--deep]` verifies exact 4-file structure, checksums, SQLite `integrity_check`, schema fingerprint, row counts, and (with `--deep`) full extraction hash verification.
  - `restore.js extract <id|path> --dest <dir>` restores and verifies into an empty isolated directory (never touches live data).
  - `restore.js plan <id|path>` compares backup vs. live DB row counts and timestamps (exit `3` if live DB is newer).
- **Retention & Locking:** `prune` keeps the newest `BACKUP_LOCAL_KEEP` (default `2`, `7` in `deploy/backup.env.example`) valid sets and deletes older sets only if every destination in `BACKUP_REQUIRED_DESTINATIONS` (default `oci`; `none` in `deploy/backup.env.example` until OCI transfer is enabled) has a verified marker in `state/<id>.<dest>.json`.
- **Integration:**
  - `deploy/systemd/ioesspie-backup.timer` (daily `03:00` + `Persistent=true`) → `ioesspie-backup.service`.
  - Admin dashboard button (`ADMIN_BACKUP_MODE=systemd|local`) via `POST /api/admin/backup` (`server/backupTrigger.js`, `deploy/polkit/50-ioesspie-backup.rules`).
  - Local macOS wrapper: `npm run backup*` → `scripts/backup/local.js` (requires `.env.backup.local`, refuses production paths).

### Implemented (Task 2 — Off-Site Backups: OCI Object Storage & MacBook)
- **Zero-dependency OCI client (`scripts/backup/lib/oci.js`):** Pure Node.js OCI Object Storage v2 client supporting `instance_principal` (IMDSv2 + X509 Federation RPST) and `api_key` HTTP Signature v1 (`rsa-sha256`), Content-MD5 / `x-content-sha256`, exponential backoff retries, pagination, and secret redaction. No `oci` CLI required.
- **Task 2A — Oracle VM → OCI Upload (`scripts/backup/transfer-oci.js`):**
  - Acquires `transfer-oci.lock` (exit `75` if busy), discovers pending valid local sets, uploads in strict order (`uploads.tar.gz` → `portfolio.db` → `manifest.json` → `SHA256SUMS` last), reads back `SHA256SUMS` + verifies `HEAD` size/Content-MD5 for all 4 objects, writes `state/<id>.oci.json` under `backup.lock` (with bounded retries on lock contention), and enforces OCI cloud retention (`OCI_KEEP_SETS=5`, plus abandoned incomplete prefix cleanup after `OCI_INCOMPLETE_MAX_AGE_HOURS=24`) only when all uploads succeed.
  - Systemd templates: `deploy/systemd/ioesspie-backup-transfer.{service,timer}` (`03:20`, `09:20`, `15:20`, `21:20` UTC) and `deploy/oci-transfer.env.example`.
- **Task 2B — OCI → MacBook Pull (`scripts/backup/pull-macbook.js`):**
  - Strictly **read-only** against OCI (`OCI_AUTH_MODE=api_key`, never calls `putObject`/`deleteObject`). Enforces explicit absolute `MACBOOK_BACKUP_DIR` outside the repo and production paths, restrictive permissions (`0700`/`0600`), `pull-macbook.lock` (exit `75`), free-space check (`MACBOOK_BACKUP_MIN_FREE_MB=1024`), atomic `tmp/<id>.partial` download + `validateSet(..., { deep: true })` → `sets/<id>`, and local retention (`MACBOOK_KEEP_SETS=5`, only when no download failed).
  - macOS templates: `deploy/macbook-pull.env.example` and `deploy/launchd/com.ioesspie.backup-pull.plist` (daily + `RunAtLoad=true`).
  - See [`docs/progress/task-2-offsite-backups.md`](docs/progress/task-2-offsite-backups.md) and [`docs/BACKUP_GUIDE.md`](docs/BACKUP_GUIDE.md) §14.

---

## 9. Deployment Architecture

For full Oracle Cloud VM, systemd, Nginx, Polkit, DNS, and recovery documentation, see [`docs/infrastructure/ORACLE_SERVER.md`](docs/infrastructure/ORACLE_SERVER.md).

**Intended Oracle Cloud Deployment (from `deploy/` templates & `docs/BACKUP_GUIDE.md`):**
- **Target OS / Runtime:** Ubuntu ARM64, Node.js `>=20` (`/usr/bin/node`), system user `ioesspie` (`--no-create-home`, `/usr/sbin/nologin`).
- **Filesystem layout (template conventions):**
  - App code: `/var/www/ioesspie/app` (recommended `root:ioesspie`, `0755`/`0644`).
  - Persistent data: `/var/lib/ioesspie/portfolio.db` and `/var/lib/ioesspie/uploads/` (`ioesspie:ioesspie`, `0750`).
  - Config: `/etc/ioesspie/portfolio.env` (secrets + `DB_PATH`, `UPLOADS_DIR`, `NODE_ENV=production`, `ADMIN_BACKUP_MODE=systemd`; `root:ioesspie 0640`) and `/etc/ioesspie/backup.env` (non-secret `BACKUP_*` overrides).
  - Backups: `/var/backups/ioesspie/` (`ioesspie:ioesspie 0700`, outside web root, hidden from `ioesspie.service` via `InaccessiblePaths=-/var/backups/ioesspie`).
- **Services & Proxy:**
  - `deploy/systemd/ioesspie.service` runs `server/index.js` on `127.0.0.1:3000` behind Nginx HTTPS reverse proxy (`trust proxy = 1` in production).
  - Nginx requires `proxy_read_timeout 900s` / `proxy_send_timeout 900s` on `location = /api/admin/backup` to match Express's 15-minute runner timeout.
  - `deploy/polkit/50-ioesspie-backup.rules` (mode `0644`) grants `ioesspie` permission to `start` `ioesspie-backup.service` over D-Bus.

> **Verification status:** Live Oracle VM facts (Ubuntu 24.04.5 LTS `aarch64`, Node.js v22.23.4, `systemd 255`, `GNU tar 1.35`, `Etc/UTC`, `ioesspie` `uid=107`, active `ioesspie.service`, Nginx with Cloudflare Origin SSL & `/api/admin/backup` `900s` timeout) and all Task 1 & Task 2 backup units, Polkit rule (`POLKIT OK`), OCI Instance Principal transfer, and MacBook `launchd` pull + offline restore are **deployed and live-verified** (see [`docs/infrastructure/ORACLE_SERVER.md`](docs/infrastructure/ORACLE_SERVER.md)).

---

## 10. Development Conventions & Commands

- **Style:** CommonJS (`'use strict'` in backup scripts), modular Express routers (`publicRouter`/`adminRouter`), centralized validation in `server/validate.js`.
- **Adding features:**
  - Schema changes: add a new numbered `.sql` file in `migrations/` (never modify applied migrations).
  - Routes: add/update router in `server/routes/`, mount in `server/index.js` (under `/api/admin` if authenticated), validate inputs with `server/validate.js`.
- **Commands:**
  - `npm start` / `npm run dev` — Run server (auto-applies migrations).
  - `npm run seed` — Run migrations, create admin from `.env`, seed 4 sample films if `films` is empty.
  - `npm run import-defaults` — Idempotently import `server/default-content/*.json`.
  - `npm run set-password -- <user> <pass>` — Update/create admin password (min 10 chars) and clear all sessions.
  - `npm run clean-uploads -- [--dry-run] [--all]` — Prune unreferenced uploaded files in `UPLOADS_DIR` (skips files `< 1h` old unless `--all` is passed).
  - `npm test` — Run API integration tests (`server/test.js`, temp DB/uploads).
  - `npm run test:backup` — Run backup, OCI transfer, MacBook pull & route tests (`scripts/backup/test/{backup,transfer,pull-macbook}.test.js` + `server/backup-route.test.js`, temp dirs & in-process mock HTTP).
  - `npm run backup` / `backup:list` / `backup:status` / `backup:validate` — Local macOS backup commands (requires `.env.backup.local`).
  - `npm run backup:pull` / `backup:pull:status` — MacBook read-only pull from OCI Object Storage (requires `~/.config/ioesspie/macbook-pull.env` or `MACBOOK_PULL_ENV`).
  - `npm run deploy:oracle` — Safe one-command production deploy of pushed `main` to Oracle via `scripts/deploy-oracle.sh` (supports `--dry-run`, `--skip-tests`, `--force-units`, `--restart`).

---

## 11. Architectural Decisions, Constraints & Technical Debt

- **SQLite WAL + Online Backup API:** Live DB uses WAL; raw file copies are unsafe. `backup.js` uses `db.backup()` read-only. `ioesspie-backup.service` needs `ReadWritePaths` on the DB directory so SQLite can access `-shm`.
- **Systemd `RestrictSUIDSGID=true` omitted:** Deliberately omitted in `deploy/systemd/*.service` because systemd's seccomp filter blocks `openat2()` with `ENOSYS`, breaking GNU `tar` 1.35 on Ubuntu 26.04 / glibc 2.43 ARM64.
- **No root static serving:** Root directory contains `.env`, `passwords.txt`, `data/`, and `server/`; static serving is strictly whitelisted in `server/index.js`.
- **Known technical debt / planned fixes (tracked in `to-do.txt`):**
  - `server/seed.js`, `server/importDefaults.js`, and `server/setPassword.js` currently load `<project>/.env` directly instead of supporting external production env files (e.g. `/etc/ioesspie/portfolio.env`).
  - `server/seed.js` combines admin creation with sample film seeding.
  - `server/importDefaults.js` deletes/replaces existing `project_links` for matching project titles during import.
  - `.DS_Store` is currently tracked in Git.
  - `README.md` still mentions stopping the server or `sqlite3 .backup` for quick local copies alongside pointing to `docs/BACKUP_GUIDE.md`.
