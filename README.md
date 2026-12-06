# Ioesspie — Hi-Fi Vinyl Portfolio & Film Review Studio

**Live website:** [https://iancujelea.com](https://iancujelea.com)

**Ioesspie** is a personal retro vinyl-themed portfolio, film review publication, and analog sound lounge built with **Node.js, Express, SQLite, and vanilla JavaScript**. It pairs an interactive turntable listening experience with a self-hosted CMS for managing film reviews, software projects, music tracks, and site settings.

---

## What the Website Does

### Public Site (`/`)
- **Interactive Vinyl Turntable Player:** Stream custom-uploaded audio tracks with album artwork, turntable playback controls, and optional synthesized vinyl crackle ambience powered by the Web Audio API.
- **Film Reviews:** Browse published reviews with half-star ratings (0–10), genre filtering, posters, curated still galleries, detailed metadata, and Letterboxd links.
- **Portfolio Projects:** Showcase projects with descriptions, tech stacks, cover imagery, and multiple labeled links (live demos, repositories, articles).
- **About Me:** Personal profile with headline, location, bio, skills, and portrait.
- **Contact Form:** Retro-styled transmission form protected by Cloudflare Turnstile (managed CAPTCHA), a hidden honeypot field, and per-IP rate limiting, with email delivery via Resend.

### Admin Studio (`/admin`)
- **Session-Authenticated Dashboard:** Manage all site content from a single interface backed by HttpOnly session cookies.
- **Film Review Editor:** Create drafts, publish/unpublish reviews, upload posters and stills with focal-point positioning/zoom, and optionally pull movie metadata from **TMDB** (title, year, director, genres, cast, poster, runtime, crew, and synopsis).
- **Music Library:** Upload audio files and album artwork, edit track metadata, and switch the active turntable track.
- **Projects, About & Settings:** Full CRUD for projects and links, About Me profile updates, vinyl crackle defaults, and an on-demand backup trigger.

---

## Tech Stack

| Layer | Technologies |
|---|---|
| **Backend** | Node.js (`>=20`, 22 LTS recommended), Express, SQLite (`better-sqlite3` in WAL mode), `express-session`, `multer` |
| **Frontend** | Vanilla HTML5, CSS3, Vanilla JavaScript, Tailwind CSS, Font Awesome, Web Audio API |
| **External Services** | Resend (contact email), Cloudflare Turnstile (CAPTCHA), TMDB API (optional movie lookup) |
| **Testing** | Node.js built-in test runner (`node --test`) |
| **Production & Ops** | Oracle Cloud ARM64 VM (Ubuntu, Nginx HTTPS reverse proxy, `systemd`, Polkit) + automated 3-tier backup pipeline (Oracle VM → OCI Object Storage → MacBook `launchd` read-only sync) |

---

## Architecture & Security Highlights

- **Strict Static Whitelist:** Only explicitly permitted public files and `/uploads` are served; the repository root, `.env`, `data/`, and `server/` are never exposed over HTTP.
- **Authentication & Protection:** `crypto.scrypt` password hashing with timing-safe verification, SQLite-backed `HttpOnly` `SameSite=Lax` sessions, per-session CSRF token verification on backup triggers, and per-IP rate limiting on login and contact endpoints.
- **Safe Media Lifecycle:** Uploaded images (`<= 5 MB`) and audio (`<= 20 MB`) are validated by extension and MIME type, stored under random hex filenames, and automatically cleaned up when no longer referenced in the database.
- **Zero-Downtime Backups:** Uses SQLite's online backup API (`db.backup()`) on a read-only connection alongside timestamp-filtered upload archives, checksum verification, off-site OCI Object Storage replication, and read-only MacBook sync.

---

## Quick Start (Local Development)

### Requirements
- **Node.js 20 or newer** (22 LTS recommended)

### Setup
```bash
git clone <repository-url>
cd "my website"
npm install
cp .env.example .env    # edit SESSION_SECRET, ADMIN_PASSWORD, and optional API keys
npm run seed            # runs migrations, creates admin user, seeds sample films if empty
npm start               # starts server at http://localhost:3000
```

Open **http://localhost:3000** for the public site and **http://localhost:3000/admin** for the admin studio.

> **Note:** Always access the site through the Express server (`http://localhost:3000`), not by opening `iancu.html` via `file://`, since the frontend loads content from `/api/*`.

---

## Useful Commands

| Command | Description |
|---|---|
| `npm start` | Start the production/local server (auto-applies SQLite migrations) |
| `npm run dev` | Start the server with auto-reload (`node --watch`) |
| `npm run seed` | Run migrations, create the admin account if missing, and seed sample reviews if empty |
| `npm run import-defaults` | Idempotently import default content from `server/default-content/*.json` |
| `npm run set-password -- <user> <pass>` | Create or update an admin password (min 10 chars) and invalidate all active sessions |
| `npm run clean-uploads -- [--dry-run] [--all]` | Remove orphaned files in `uploads/` no longer referenced by the database |
| `npm test` | Run API integration tests against a temporary database and uploads directory |
| `npm run test:backup` | Run backup, OCI transfer, MacBook pull, and backup-route test suites |
| `npm run backup` / `backup:status` | Create or inspect local macOS backups (requires `.env.backup.local`) |
| `npm run deploy:oracle` | Deploy pushed `main` to the Oracle Cloud VM (see deployment docs) |

---

## Environment Configuration

Copy [`.env.example`](.env.example) to `.env` for local development. Key variables:

| Variable | Required | Purpose |
|---|---|---|
| `SESSION_SECRET` | Yes | Random string (`>= 16` chars) used to sign session cookies |
| `ADMIN_USERNAME` / `ADMIN_PASSWORD` | For `seed` | Initial admin credentials created by `npm run seed` |
| `HOST` / `PORT` / `NODE_ENV` | Optional | Server bind address (default `127.0.0.1:3000`) and environment mode |
| `DB_PATH` / `UPLOADS_DIR` | Optional | Override default `./data/portfolio.db` and `./uploads` paths |
| `RESEND_API_KEY` | For contact | Secret Resend API key for delivering contact form emails |
| `CONTACT_FROM_EMAIL` / `CONTACT_TO_EMAIL` | Optional | Sender and recipient addresses for contact transmissions |
| `TURNSTILE_SITE_KEY` / `TURNSTILE_SECRET_KEY` | Optional | Cloudflare Turnstile keys (defaults to Cloudflare's test pass keys locally) |
| `TMDB_API_KEY` | Optional | Enables movie search & metadata import in the Admin review editor |
| `ADMIN_BACKUP_MODE` | Optional | Enables the Admin "Create Backup" button (`systemd` in prod, `local` in dev) |

---

## Project Structure

```text
.
├── server/               # Express app, SQLite DB, auth, middleware, API routes & tests
├── migrations/           # Append-only numbered SQL schema migrations (auto-applied)
├── scripts/backup/       # Backup, validation, OCI off-site sync, MacBook pull & restore CLIs
├── deploy/               # systemd units, Polkit rules, launchd plist & env templates
├── docs/                 # Infrastructure, backup runbooks, plans & progress logs
├── public/               # Static public assets (favicons, manifest, images)
├── iancu.html / .js / mainStyle.css   # Public portfolio frontend
└── admin.html / .js / admin.css       # Admin studio frontend
```

Runtime data (`data/portfolio.db`, `uploads/`, and `.env`) is git-ignored.

---

## Documentation

- **Architecture, Schema & Full API Reference:** [`PROJECT.md`](PROJECT.md)
- **Documentation Hub:** [`docs/README.md`](docs/README.md)
- **Oracle Cloud Deployment & Operations:** [`docs/infrastructure/ORACLE_SERVER.md`](docs/infrastructure/ORACLE_SERVER.md)
- **Backup & Disaster Recovery Manual:** [`docs/BACKUP_GUIDE.md`](docs/BACKUP_GUIDE.md)

---

## Notices

- **TMDB Attribution:** This product uses the TMDB API but is not endorsed or certified by TMDB.
- **Audio Hosting & Licensing:** The turntable player supports uploaded audio files (MP3, OGG, WAV, FLAC, M4A) and direct audio file URLs. Streaming platform page URLs (YouTube, Spotify, SoundCloud, Apple Music) are rejected. Only host audio you have the right to stream publicly.
