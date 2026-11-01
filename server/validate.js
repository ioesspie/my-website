/**
 * Input validation / normalization helpers shared by the API routes.
 * Each normalizer returns { value } or { error }.
 */

const LIMITS = {
  short: 200,
  teaser: 500,
  review: 20000,
  list: 1000,
  contactName: 100,
  contactEmail: 254,
  contactMessage: 5000
};

function optText(v, max, field) {
  if (v === undefined) return { skip: true };
  if (v === null || v === '') return { value: null };
  if (typeof v !== 'string') return { error: `${field} must be a string` };
  const t = v.trim();
  if (t.length > max) return { error: `${field} must be at most ${max} characters` };
  return { value: t || null };
}

// Accepts "A, B" or ["A","B"]; stores as "A, B"
function optList(v, field) {
  if (v === undefined) return { skip: true };
  if (v === null || v === '') return { value: null };
  let items;
  if (Array.isArray(v)) items = v;
  else if (typeof v === 'string') items = v.split(',');
  else return { error: `${field} must be a list or comma-separated string` };
  items = items.map(s => String(s).trim()).filter(Boolean);
  const joined = [...new Set(items)].join(', ');
  if (joined.length > LIMITS.list) return { error: `${field} is too long` };
  return { value: joined || null };
}

function optYear(v) {
  if (v === undefined) return { skip: true };
  if (v === null || v === '') return { value: null };
  const s = String(v).trim();
  if (!/^\d{4}$/.test(s) || +s < 1870 || +s > 2100) return { error: 'year must be a 4-digit year' };
  return { value: s };
}

// 0–10 half-star units (7 = 3.5 stars)
function optRating(v) {
  if (v === undefined) return { skip: true };
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0 || n > 10) {
    return { error: 'rating must be an integer 0–10 (half-star units, e.g. 7 = 3.5 stars)' };
  }
  return { value: n };
}

function optStatus(v) {
  if (v === undefined) return { skip: true };
  if (v !== 'draft' && v !== 'published') return { error: "status must be 'draft' or 'published'" };
  return { value: v };
}

function optLetterboxd(v) {
  if (v === undefined) return { skip: true };
  if (v === null || v === '') return { value: null };
  if (typeof v !== 'string' || !/^https:\/\/(www\.)?(letterboxd\.com|boxd\.it)\/\S+$/i.test(v.trim())) {
    return { error: 'letterboxd_url must be an https://letterboxd.com/... or https://boxd.it/... URL' };
  }
  return { value: v.trim() };
}

// Media references must be uploaded files (/uploads/<kind>/...), static /images/... or absolute https URLs
function optMediaPath(v, kind, field) {
  if (v === undefined) return { skip: true };
  if (v === null || v === '') return { value: null };
  if (typeof v !== 'string') return { error: `${field} must be a string` };
  const s = v.trim();
  const local = new RegExp(`^/uploads/${kind}/[a-f0-9]{16}\\.[a-z0-9]{2,5}$`);
  if (local.test(s)) return { value: s };
  if (kind === 'images' && /^\/images\/[a-zA-Z0-9._-]+\.(jpg|jpeg|png|webp)$/i.test(s)) return { value: s };
  if (/^https:\/\/[^\s"'<>]+$/i.test(s) && s.length <= 2000) return { value: s };
  return { error: `${field} must be an uploaded /uploads/${kind}/ path or an https URL` };
}

function optHttpUrl(v, field) {
  if (v === undefined) return { skip: true };
  if (v === null || v === '') return { value: null };
  if (typeof v !== 'string') return { error: `${field} must be a string` };
  const s = v.trim();
  if (!/^https?:\/\/[^\s"'<>]+$/i.test(s) || s.length > 2000) {
    return { error: `${field} must be a valid http:// or https:// URL` };
  }
  try {
    const u = new URL(s);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') {
      return { error: `${field} must be an http:// or https:// URL` };
    }
    return { value: s };
  } catch {
    return { error: `${field} must be a valid http:// or https:// URL` };
  }
}

function optSortOrder(v) {
  if (v === undefined) return { skip: true };
  if (v === null || v === '') return { value: 0 };
  const n = Number(v);
  if (!Number.isInteger(n) || n < -10000 || n > 10000) {
    return { error: 'sort_order must be an integer' };
  }
  return { value: n };
}

function optProjectLinks(v, field = 'links') {
  if (v === undefined) return { skip: true };
  if (v === null) return { value: [] };
  if (!Array.isArray(v)) return { error: `${field} must be an array` };
  const links = [];
  for (let i = 0; i < v.length; i++) {
    const item = v[i];
    if (!item || typeof item !== 'object') {
      return { error: `Link at index ${i} must be an object` };
    }
    const title = typeof item.title === 'string' ? item.title.trim() : '';
    if (!title) return { error: `Link at index ${i} requires a label` };
    if (title.length > LIMITS.short) return { error: `Link label at index ${i} must be at most ${LIMITS.short} characters` };

    const url = typeof item.url === 'string' ? item.url.trim() : '';
    if (!url) return { error: `Link at index ${i} requires a URL` };
    if (!/^https?:\/\/[^\s"'<>]+$/i.test(url) || url.length > 2000) {
      return { error: `Link URL at index ${i} must be a valid http:// or https:// URL` };
    }
    try {
      const u = new URL(url);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') {
        return { error: `Link URL at index ${i} must use http: or https:` };
      }
    } catch {
      return { error: `Link URL at index ${i} is not a valid URL` };
    }

    const sortOrder = Number.isInteger(item.sort_order) ? item.sort_order : i;
    links.push({ title, url, sort_order: sortOrder });
  }
  return { value: links };
}

const AUDIO_EXT = ['mp3', 'ogg', 'wav', 'flac', 'm4a'];
const STREAMING_PAGES = /(youtube\.com|youtu\.be|spotify\.com|soundcloud\.com|music\.apple\.com|deezer\.com|tidal\.com)/i;

// Audio must be an uploaded file or a direct https link to an audio FILE (not a streaming page)
function optAudioPath(v) {
  if (v === undefined) return { skip: true };
  if (v === null || v === '') return { value: null };
  const base = optMediaPath(v, 'audio', 'audio_path');
  if (base.error) return base;
  const s = base.value;
  if (s.startsWith('https://')) {
    if (STREAMING_PAGES.test(s)) {
      return { error: 'Streaming page URLs (YouTube, Spotify, SoundCloud, ...) are not playable audio files. Upload an audio file or link directly to an .mp3/.ogg/.wav/.flac/.m4a file.' };
    }
    const ext = new URL(s).pathname.split('.').pop().toLowerCase();
    if (!AUDIO_EXT.includes(ext)) {
      return { error: `audio_path URL must point to an audio file (${AUDIO_EXT.join(', ')})` };
    }
  }
  return { value: s };
}

function optMetadata(v) {
  if (v === undefined) return { skip: true };
  if (v === null || v === '') return { value: null };
  let obj = v;
  if (typeof v === 'string') {
    try { obj = JSON.parse(v); } catch { return { error: 'metadata must be a JSON object' }; }
  }
  if (typeof obj !== 'object' || Array.isArray(obj) || obj === null) {
    return { error: 'metadata must be a JSON object' };
  }
  const json = JSON.stringify(obj);
  if (json.length > 5000) return { error: 'metadata is too large' };
  return { value: json };
}

function normalizeSinglePos(p, field) {
  if (typeof p !== 'object' || Array.isArray(p) || p === null) {
    return { error: `${field} must be a position object` };
  }
  const keys = Object.keys(p);
  if (!keys.length || keys.some(k => k !== 'x' && k !== 'y' && k !== 'zoom')) {
    return { error: `${field} contains invalid keys` };
  }
  const x = p.x === undefined ? 50 : Number(p.x);
  const y = p.y === undefined ? 50 : Number(p.y);
  const zoom = p.zoom === undefined ? 1 : Number(p.zoom);
  if (typeof p.x === 'boolean' || !Number.isFinite(x) || x < 0 || x > 100) {
    return { error: `${field}: x must be a number between 0 and 100` };
  }
  if (typeof p.y === 'boolean' || !Number.isFinite(y) || y < 0 || y > 100) {
    return { error: `${field}: y must be a number between 0 and 100` };
  }
  if (typeof p.zoom === 'boolean' || !Number.isFinite(zoom) || zoom < 1 || zoom > 5) {
    return { error: `${field}: zoom must be a number between 1 and 5` };
  }
  return {
    value: {
      x: Math.round(x * 100) / 100,
      y: Math.round(y * 100) / 100,
      zoom: Math.round(zoom * 100) / 100
    }
  };
}

// Accepts either { x, y, zoom } or a per-context map { card: { x, y, zoom }, modal: { x, y, zoom } }
function optImagePosition(v, field = 'image_position') {
  if (v === undefined) return { skip: true };
  if (v === null || v === '') return { value: null };
  let obj = v;
  if (typeof v === 'string') {
    try { obj = JSON.parse(v); } catch { return { error: `${field} must be valid JSON` }; }
  }
  if (typeof obj !== 'object' || Array.isArray(obj) || obj === null) {
    return { error: `${field} must be a position object` };
  }
  const keys = Object.keys(obj);
  if (!keys.length) return { value: null };

  // Direct { x, y, zoom } object
  if ('x' in obj || 'y' in obj || 'zoom' in obj) {
    const single = normalizeSinglePos(obj, field);
    if (single.error) return single;
    return { value: JSON.stringify(single.value) };
  }

  // Multi-context map { card: { x, y, zoom }, modal: { x, y, zoom }, ... }
  const ALLOWED_CONTEXTS = new Set(['card', 'modal', 'still', 'player', 'disc', 'avatar']);
  if (keys.length > 10) return { error: `${field} has too many contexts` };
  const out = {};
  for (const ctx of keys) {
    if (!ALLOWED_CONTEXTS.has(ctx)) {
      return { error: `${field} has invalid context key "${ctx}"` };
    }
    const single = normalizeSinglePos(obj[ctx], `${field}.${ctx}`);
    if (single.error) return single;
    out[ctx] = single.value;
  }
  const json = JSON.stringify(out);
  if (json.length > 2000) return { error: `${field} is too large` };
  return { value: json };
}

function parseImagePosition(raw) {
  if (!raw) return null;
  if (typeof raw === 'object') return raw;
  try {
    const parsed = JSON.parse(raw);
    return (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Apply a schema of { field: normalizerFn } to a body.
 * Returns { data, error }. Fields that are undefined in the body are omitted from data.
 */
function applySchema(body, schema) {
  const data = {};
  for (const [field, fn] of Object.entries(schema)) {
    const r = fn(body ? body[field] : undefined);
    if (r.error) return { error: r.error };
    if (!r.skip) data[field] = r.value;
  }
  return { data };
}

function parseId(v) {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  }[c]));
}

const EMAIL_RE = /^[^\s@<>(),;:"[\]\\\r\n\0]+@[^\s@<>(),;:"[\]\\\r\n\0]+\.[^\s@<>(),;:"[\]\\\r\n\0]{2,}$/;

function isValidEmail(email) {
  if (typeof email !== 'string') return false;
  if (email.length === 0 || email.length > LIMITS.contactEmail) return false;
  if (!EMAIL_RE.test(email) || email.includes('..')) return false;
  const [local, domain] = email.split('@');
  if (!local || !domain || local.length > 64) return false;
  if (local.startsWith('.') || local.endsWith('.') || domain.startsWith('.') || domain.endsWith('.')) return false;
  if (domain.startsWith('-') || domain.endsWith('-')) return false;
  return true;
}

/**
 * Validate a contact form submission body.
 * Returns { data: { name, email, message } } or { error, honeypot? }.
 */
function validateContact(rawBody) {
  const body = (rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)) ? rawBody : {};

  // Honeypot anti-spam field: must be absent or empty
  if (body.website !== undefined && body.website !== null && String(body.website).trim() !== '') {
    return { error: 'Submission rejected', honeypot: true };
  }

  if (typeof body.name !== 'string' || !body.name.trim()) {
    return { error: 'Name is required' };
  }
  const name = body.name.trim();
  if (/[\r\n\0]/.test(name)) {
    return { error: 'Name contains invalid characters' };
  }
  if (name.length > LIMITS.contactName) {
    return { error: `Name must be at most ${LIMITS.contactName} characters` };
  }

  if (typeof body.email !== 'string' || !body.email.trim()) {
    return { error: 'Email address is required' };
  }
  const email = body.email.trim();
  if (email.length > LIMITS.contactEmail) {
    return { error: `Email address must be at most ${LIMITS.contactEmail} characters` };
  }
  if (!isValidEmail(email)) {
    return { error: 'Please provide a valid email address' };
  }

  if (typeof body.message !== 'string' || !body.message.trim()) {
    return { error: 'Message is required' };
  }
  const message = body.message.trim();
  if (/\0/.test(message)) {
    return { error: 'Message contains invalid characters' };
  }
  if (message.length > LIMITS.contactMessage) {
    return { error: `Message must be at most ${LIMITS.contactMessage} characters` };
  }

  return { data: { name, email, message } };
}

module.exports = {
  LIMITS, optText, optList, optYear, optRating, optStatus, optLetterboxd,
  optMediaPath, optHttpUrl, optSortOrder, optProjectLinks, optAudioPath, optMetadata, optImagePosition, parseImagePosition,
  applySchema, parseId, AUDIO_EXT,
  escapeHtml, isValidEmail, validateContact
};

