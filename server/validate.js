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
  optMediaPath, optHttpUrl, optSortOrder, optAudioPath, optMetadata, applySchema, parseId, AUDIO_EXT,
  escapeHtml, isValidEmail, validateContact
};

