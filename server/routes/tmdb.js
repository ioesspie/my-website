/**
 * Optional TMDB (The Movie Database) integration for the admin "New review" form.
 * Mounted at /api/admin/movies (behind requireAdmin, see index.js).
 *
 *   GET /api/admin/movies/search?q=<title>   → autocomplete suggestions
 *   GET /api/admin/movies/:id                → details mapped onto the film form + metadata
 *
 * The TMDB key lives only in the server's environment (TMDB_API_KEY) and is never sent to the
 * browser. Nothing here touches the database: the admin form is populated client-side and the
 * existing film routes remain the only way a review is saved.
 */
const express = require('express');

const router = express.Router();

const DEFAULT_TMDB_API_URL = 'https://api.themoviedb.org/3';
const IMAGE_BASE = 'https://image.tmdb.org/t/p';
const TIMEOUT_MS = 8000;
const MAX_QUERY_LENGTH = 100;
const MAX_SUGGESTIONS = 8;
const MAX_CAST = 10;
// The films.metadata column is capped at 5000 characters of JSON (validate.js). Imports stay well
// below that so there is room left for the entries you add by hand.
const METADATA_BUDGET = 3800;
const SYNOPSIS_MAX = 1500;

// --- Tiny in-memory TTL cache (keeps repeated lookups off TMDB's rate limit) ---
const CACHE_TTL_MS = 10 * 60 * 1000;
const CACHE_MAX = 200;
const cache = new Map();

function cacheGet(key) {
  const hit = cache.get(key);
  if (!hit) return undefined;
  if (hit.exp < Date.now()) { cache.delete(key); return undefined; }
  return hit.value;
}
function cacheSet(key, value) {
  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value);
  cache.set(key, { exp: Date.now() + CACHE_TTL_MS, value });
}

// --- Errors that are safe to show to the admin (never contain the API key) ---
class TmdbError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    Object.assign(this, extra);
  }
}

function getApiKey() {
  const key = (process.env.TMDB_API_KEY || '').trim();
  if (!key || key === 'your_tmdb_api_key_here' || key.startsWith('change-me')) return null;
  return key;
}

/** GET a TMDB v3 endpoint. Supports both the v3 API key and the v4 "API Read Access Token". */
async function tmdbGet(path, params = {}) {
  const key = getApiKey();
  if (!key) {
    throw new TmdbError(503, 'TMDB is not configured. Add TMDB_API_KEY to the server .env file and restart the server.', { code: 'not_configured' });
  }
  const base = (process.env.TMDB_API_URL || DEFAULT_TMDB_API_URL).replace(/\/+$/, '');
  const url = new URL(base + path);
  for (const [k, val] of Object.entries(params)) url.searchParams.set(k, String(val));

  const headers = { Accept: 'application/json' };
  // A v4 read-access token is a JWT (three dot-separated parts); a v3 key is a short hex string.
  if (key.split('.').length === 3 && key.length > 60) headers.Authorization = `Bearer ${key}`;
  else url.searchParams.set('api_key', key);

  let res;
  try {
    res = await fetch(url, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (err) {
    // err.message can't contain the key (only the URL host/pathname are ever reported by fetch)
    console.error('TMDB network error:', err && err.name === 'TimeoutError' ? 'timeout' : (err && err.message) || err);
    throw new TmdbError(502, 'Could not reach TMDB right now. You can still fill the form in manually.', { code: 'network' });
  }

  let body = null;
  try { body = await res.json(); } catch { /* non-JSON body */ }

  if (res.ok) return body;

  console.error(`TMDB responded with HTTP ${res.status}`);
  if (res.status === 401) {
    throw new TmdbError(502, 'TMDB rejected the configured API key. Check TMDB_API_KEY in the server .env file.', { code: 'bad_key' });
  }
  if (res.status === 404) throw new TmdbError(404, 'That movie was not found on TMDB.', { code: 'not_found' });
  if (res.status === 429) {
    const retry = Number(res.headers.get('retry-after'));
    throw new TmdbError(429, 'TMDB rate limit reached. Please wait a few seconds and try again.', {
      code: 'rate_limited',
      retryAfter: Number.isFinite(retry) && retry > 0 ? Math.ceil(retry) : 10
    });
  }
  throw new TmdbError(502, 'TMDB returned an unexpected error. Please try again later.', { code: 'upstream' });
}

function sendError(res, err) {
  if (err instanceof TmdbError) {
    if (err.retryAfter) res.setHeader('Retry-After', String(err.retryAfter));
    return res.status(err.status).json({ error: err.message, code: err.code });
  }
  console.error('TMDB route error:', err);
  return res.status(500).json({ error: 'Internal server error' });
}

// ---------- helpers ----------
const clean = s => (typeof s === 'string' ? s.trim() : '');
const unique = arr => [...new Set(arr.filter(Boolean))];
const POSTER_FILE = /^\/[A-Za-z0-9._-]+\.(jpg|jpeg|png|webp)$/i;

function imageUrl(size, file) {
  return typeof file === 'string' && POSTER_FILE.test(file) ? `${IMAGE_BASE}/${size}${file}` : null;
}

function yearOf(date) {
  const y = /^(\d{4})-/.exec(clean(date));
  return y && +y[1] >= 1870 && +y[1] <= 2100 ? y[1] : null;
}

// The site's genre filter uses "Sci-Fi" (see seed data); keep imported genres consistent with it.
const GENRE_ALIASES = { 'Science Fiction': 'Sci-Fi' };

function languageName(code, spoken) {
  if (!code) return null;
  const match = (spoken || []).find(l => l && l.iso_639_1 === code && clean(l.english_name));
  if (match) return clean(match.english_name);
  try { return new Intl.DisplayNames(['en'], { type: 'language' }).of(code) || code; } catch { return code; }
}

function money(n) {
  return Number.isFinite(n) && n > 0 ? `$${Math.round(n).toLocaleString('en-US')}` : null;
}

function truncate(text, max) {
  if (text.length <= max) return text;
  const cut = text.slice(0, max - 1);
  return cut.slice(0, Math.max(cut.lastIndexOf(' '), max * 0.6)).replace(/[\s,.;:]+$/, '') + '…';
}

function crewNames(crew, jobs, limit = 5) {
  const wanted = jobs.map(j => j.toLowerCase());
  return unique(crew.filter(c => c && wanted.includes(clean(c.job).toLowerCase())).map(c => clean(c.name))).slice(0, limit);
}

function usCertification(releaseDates) {
  const us = ((releaseDates && releaseDates.results) || []).find(r => r.iso_3166_1 === 'US');
  const hit = us && (us.release_dates || []).find(r => clean(r.certification));
  return hit ? clean(hit.certification) : null;
}

/**
 * Map a TMDB movie (with credits, keywords and release_dates appended) onto the existing form.
 *  - `film`     → the form's dedicated fields (never review / rating / teaser / Letterboxd link)
 *  - `metadata` → everything else useful, as plain string values for the "Additional metadata" rows
 *                 (empty / unknown values are omitted; "runtime" is the key the public site reads)
 */
function mapMovie(m) {
  const credits = m.credits || {};
  const crew = Array.isArray(credits.crew) ? credits.crew : [];
  const cast = Array.isArray(credits.cast) ? credits.cast : [];

  const directors = crewNames(crew, ['Director'], 5);
  const castNames = unique(
    cast.filter(c => c && clean(c.name)).sort((a, b) => (a.order ?? 1e9) - (b.order ?? 1e9)).map(c => clean(c.name))
  ).slice(0, MAX_CAST);
  const genres = unique((m.genres || []).map(g => GENRE_ALIASES[clean(g.name)] || clean(g.name)));
  const title = clean(m.title);

  const film = {
    title: title || null,
    year: yearOf(m.release_date),
    director: directors.join(', ') || null,
    genre: genres.join(', ') || null,
    cast_members: castNames.join(', ') || null,
    poster_path: imageUrl('w500', m.poster_path)
  };

  const spoken = Array.isArray(m.spoken_languages) ? m.spoken_languages : [];
  const keywords = ((m.keywords && (m.keywords.keywords || m.keywords.results)) || []).map(k => clean(k.name));
  const originalTitle = clean(m.original_title);

  // Ordered by importance — if the budget is ever exceeded, the tail is dropped first.
  const candidates = [
    ['runtime', Number.isFinite(m.runtime) && m.runtime > 0 ? `${m.runtime} min` : null],
    ['synopsis', clean(m.overview) ? truncate(clean(m.overview), SYNOPSIS_MAX) : null],
    ['tagline', clean(m.tagline)],
    ['original_title', originalTitle && originalTitle !== title ? originalTitle : null],
    ['original_language', languageName(clean(m.original_language), spoken)],
    ['release_date', clean(m.release_date)],
    ['release_status', clean(m.status)],
    ['certification', usCertification(m.release_dates)],
    ['production_companies', unique((m.production_companies || []).map(c => clean(c.name))).slice(0, 8).join(', ')],
    ['production_countries', unique((m.production_countries || []).map(c => clean(c.name))).join(', ')],
    ['spoken_languages', unique(spoken.map(l => clean(l.english_name) || clean(l.name))).join(', ')],
    ['collection', m.belongs_to_collection ? clean(m.belongs_to_collection.name) : null],
    ['budget', money(m.budget)],
    ['revenue', money(m.revenue)],
    ['keywords', unique(keywords).slice(0, 15).join(', ')],
    ['writers', crewNames(crew, ['Screenplay', 'Writer', 'Story', 'Novel', 'Characters']).join(', ')],
    ['producers', crewNames(crew, ['Producer']).join(', ')],
    ['composer', crewNames(crew, ['Original Music Composer', 'Composer'], 3).join(', ')],
    ['cinematography', crewNames(crew, ['Director of Photography'], 3).join(', ')],
    ['editor', crewNames(crew, ['Editor'], 3).join(', ')],
    ['homepage', /^https?:\/\/\S+$/i.test(clean(m.homepage)) ? clean(m.homepage) : null],
    ['imdb_id', clean(m.imdb_id)],
    ['backdrop_url', imageUrl('w1280', m.backdrop_path)],
    ['tmdb_id', Number.isInteger(m.id) ? String(m.id) : null]
  ];

  const metadata = {};
  let used = 2; // "{}"
  for (const [key, value] of candidates) {
    if (!value) continue;
    const size = JSON.stringify(key).length + JSON.stringify(value).length + 2;
    if (used + size > METADATA_BUDGET) continue; // skip this one, smaller later entries may still fit
    metadata[key] = value;
    used += size;
  }

  return { tmdb_id: m.id, film, metadata };
}

// ---------- routes ----------

// GET /api/admin/movies/search?q=blade+runner
router.get('/search', async (req, res) => {
  try {
    const q = req.query.q;
    if (typeof q !== 'string') return res.status(400).json({ error: 'q must be a single search string' });
    const query = q.trim().replace(/\s+/g, ' ');
    if (!query) return res.status(400).json({ error: 'q is required' });
    if (query.length > MAX_QUERY_LENGTH) {
      return res.status(400).json({ error: `q must be at most ${MAX_QUERY_LENGTH} characters` });
    }

    const cacheKey = `s:${query.toLowerCase()}`;
    let results = cacheGet(cacheKey);
    if (!results) {
      const data = await tmdbGet('/search/movie', { query, include_adult: 'false', language: 'en-US', page: 1 });
      results = (Array.isArray(data && data.results) ? data.results : [])
        .filter(r => r && Number.isInteger(r.id) && clean(r.title))
        .slice(0, MAX_SUGGESTIONS)
        .map(r => ({
          id: r.id,
          title: clean(r.title),
          original_title: clean(r.original_title) || null,
          year: yearOf(r.release_date),
          poster: imageUrl('w92', r.poster_path)
        }));
      cacheSet(cacheKey, results);
    }
    res.json({ results });
  } catch (err) {
    sendError(res, err);
  }
});

// GET /api/admin/movies/603
router.get('/:id', async (req, res) => {
  try {
    if (!/^\d{1,9}$/.test(req.params.id) || Number(req.params.id) < 1) {
      return res.status(400).json({ error: 'Invalid TMDB movie id' });
    }
    const id = Number(req.params.id);

    const cacheKey = `m:${id}`;
    let mapped = cacheGet(cacheKey);
    if (!mapped) {
      const data = await tmdbGet(`/movie/${id}`, {
        language: 'en-US',
        append_to_response: 'credits,keywords,release_dates'
      });
      if (!data || !Number.isInteger(data.id) || !clean(data.title)) {
        throw new TmdbError(502, 'TMDB returned incomplete data for that movie.', { code: 'upstream' });
      }
      mapped = mapMovie(data);
      cacheSet(cacheKey, mapped);
    }
    res.json(mapped);
  } catch (err) {
    sendError(res, err);
  }
});

module.exports = router;
module.exports.mapMovie = mapMovie;

