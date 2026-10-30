# Ioesspie's Hi-Fi Portfolio — backend

Vinyl-themed portfolio served by a small **Node.js + Express + SQLite** backend with
session-based admin authentication and local file uploads.

## Requirements

- **Node.js 20 or newer** (22 LTS recommended) — https://nodejs.org

## First-time setup

```bash
cd "my website"
npm install
cp .env.example .env        # skip if .env already exists; then edit the values
npm run seed                # creates DB, admin account, and the 4 sample reviews
npm start                   # → http://localhost:3000
```

Open **http://localhost:3000** — not the HTML file directly. Opening `iancu.html`
via `file://` shows the page shell but reviews/music can't load, because the
browser can't call the API from a `file://` page.

| Command | What it does |
|---|---|
| `npm start` | Run the server |
| `npm run dev` | Run with auto-restart on file changes |
| `npm run seed` | Apply migrations, create admin (if missing), seed sample reviews (only if the films table is empty). Safe to re-run. |
| `npm run set-password -- admin <new-password>` | Change the admin password (logs out all sessions) |
| `npm test` | Integration tests against a temporary DB (never touches your real data) |

## Admin dashboard

Open **http://localhost:3000/admin** and sign in with your admin account.
It manages film reviews (create, edit, publish/unpublish, delete, poster + stills, metadata),
the music library (upload audio/artwork, choose the current track) and site settings
(vinyl-crackle default). It uses only the API below; login is the server's HttpOnly session cookie.
The `/admin` page itself is just a login shell — all data and actions are enforced server-side.

## Where data lives

| What | Where | In git? |
|---|---|---|
| Database (reviews, tracks, settings, admin, sessions) | `data/portfolio.db` | No |
| Uploaded images / audio | `uploads/images/`, `uploads/audio/` | No |
| Secrets | `.env` | No |
| Schema | `migrations/*.sql` | Yes |

**Backup** = copy `data/` and `uploads/` (stop the server first, or use `sqlite3 data/portfolio.db ".backup backup.db"`).

## Schema changes

Migrations in `migrations/` run automatically, in filename order, on `npm start`/`npm run seed`.
Applied files are recorded in the `_migrations` table and each runs in a transaction.
**Never edit an applied migration** — add a new file, e.g. `003_add_watch_date.sql`.

## API

Public (read-only, no login): only published reviews are returned.

| Method | Path |
|---|---|
| GET | `/api/films` (optional `?genre=Drama`) |
| GET | `/api/films/genres` |
| GET | `/api/films/:id` |
| GET | `/api/projects` |
| GET | `/api/projects/:id` |
| GET | `/api/about` |
| GET | `/api/tracks` |
| GET | `/api/tracks/current` |
| GET | `/api/settings` |
| POST | `/api/contact` (`{ "name", "email", "message" }`) |

Auth:

| Method | Path | Body |
|---|---|---|
| POST | `/api/auth/login` | `{ "username", "password" }` → sets `hifi.sid` HttpOnly cookie |
| POST | `/api/auth/logout` | |
| GET | `/api/auth/check` | |

Admin (session cookie required; otherwise `401`):

| Method | Path | Notes |
|---|---|---|
| GET | `/api/admin/films`, `/api/admin/films/:id` | includes drafts |
| POST | `/api/admin/films` | create (defaults to `draft`) |
| PUT | `/api/admin/films/:id` | partial update |
| POST | `/api/admin/films/:id/publish` · `/unpublish` | |
| DELETE | `/api/admin/films/:id` | stills are deleted too |
| POST | `/api/admin/films/:id/images` | `{ image_path, caption?, sort_order? }` |
| DELETE | `/api/admin/films/images/:imageId` | |
| GET | `/api/admin/projects`, `/api/admin/projects/:id` | includes drafts |
| POST | `/api/admin/projects` | create (defaults to `published`) |
| PUT | `/api/admin/projects/:id` | partial update |
| POST | `/api/admin/projects/:id/publish` · `/unpublish` | |
| DELETE | `/api/admin/projects/:id` | |
| GET | `/api/admin/about` | read site-wide About Me profile |
| PUT | `/api/admin/about` | update `{ name, headline?, location?, bio, skills?, avatar_path? }` |
| POST | `/api/admin/tracks` | `{ title, audio_path, artist?, album?, album_art_path? }` |
| PUT | `/api/admin/tracks/:id` | partial update |
| PUT | `/api/admin/tracks/:id/set-current` | |
| DELETE | `/api/admin/tracks/:id` | |
| PUT | `/api/admin/settings` | `{ crackle_enabled?: bool, crackle_volume?: 0–1 }` |
| POST | `/api/admin/upload/image` | multipart field `file`; jpg/png/webp ≤ 5 MB → `{ path }` |
| POST | `/api/admin/upload/audio` | multipart field `file`; mp3/ogg/wav/flac/m4a ≤ 20 MB → `{ path }` |

Film fields: `title` (required), `year` ("1984"), `director`, `genre` and `cast_members`
(array or comma-separated string), `rating` (integer **0–10 half-stars**: 7 = ★★★½),
`teaser`, `review`, `poster_path`, `letterboxd_url` (letterboxd.com / boxd.it),
`status` (`draft`/`published`), `metadata` (any JSON object).

Upload flow: upload the file first → use the returned `path` as `poster_path`,
`image_path`, `album_art_path` or `audio_path`.

## Audio sources & licensing

- **Playable:** files you upload (MP3 is the safest choice; OGG, WAV, FLAC, M4A/AAC
  work in all current major browsers), or a direct `https://` link to an audio file.
- **Not playable:** YouTube, Spotify, SoundCloud, Apple Music page URLs. These are web pages,
  not audio files, and those platforms' terms forbid extracting their audio. The API rejects them.
- **Licensing:** only host music you have the right to publish — your own work,
  Creative Commons / royalty-free music (follow attribution terms), or tracks whose license
  explicitly allows web streaming. Buying a track for personal listening usually does **not**
  grant the right to stream it to the public.
- Browsers block audio until the visitor interacts with the page; playback starts when the
  turntable is started/cued.

## Trying the admin API without a dashboard (curl)

```bash
# log in (stores the session cookie in cookies.txt)
curl -c cookies.txt -H 'Content-Type: application/json' \
  -d '{"username":"admin","password":"YOUR_PASSWORD"}' http://localhost:3000/api/auth/login

# create a draft review
curl -b cookies.txt -H 'Content-Type: application/json' \
  -d '{"title":"Paris, Texas","year":"1984","director":"Wim Wenders","genre":"Drama","rating":9}' \
  http://localhost:3000/api/admin/films

# publish it (use the id returned above)
curl -b cookies.txt -X POST http://localhost:3000/api/admin/films/5/publish

# upload a song, add it as a track, make it current
curl -b cookies.txt -F file=@song.mp3 http://localhost:3000/api/admin/upload/audio
curl -b cookies.txt -H 'Content-Type: application/json' \
  -d '{"title":"My Song","artist":"Me","audio_path":"/uploads/audio/<returned-name>.mp3"}' \
  http://localhost:3000/api/admin/tracks
curl -b cookies.txt -X PUT http://localhost:3000/api/admin/tracks/1/set-current
```

## Contact form email delivery (Resend)

The contact form on the portfolio submits `POST /api/contact` to the Express backend, which
validates the visitor's name, email, and message, enforces rate limiting and honeypot anti-spam
checks, and sends the email via the [Resend](https://resend.com) HTTP API.

Configure these variables in `.env` (or your hosting provider's environment settings):

| Variable | Required | Default | Description |
|---|---|---|---|
| `RESEND_API_KEY` | Yes | — | Your secret Resend API key (`re_...`). Never expose this in frontend code or Git. |
| `CONTACT_FROM_EMAIL` | Optional | `Portfolio Contact <onboarding@resend.dev>` | Sender address authorized in your Resend account (either `onboarding@resend.dev` for testing to your own Resend account email, or an address on your verified custom domain). |
| `CONTACT_TO_EMAIL` | Optional | `ianculjelea@gmail.com` | Fixed recipient email address where contact messages are delivered. |

## Deploying later

Any host that runs Node and has a **persistent disk** (Render, Railway, Fly.io, a VPS).
Set `NODE_ENV=production`, a fresh `SESSION_SECRET`, `RESEND_API_KEY`, `CONTACT_FROM_EMAIL`,
and `CONTACT_TO_EMAIL`, serve over HTTPS, and mount the persistent disk for `data/` and `uploads/`
(or point `DB_PATH` / `UPLOADS_DIR` at it).
Hosts with ephemeral filesystems (e.g. free tiers without a disk, serverless) will lose data on redeploy.

