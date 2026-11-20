const crypto = require('crypto');

/**
 * Per-session CSRF token (synchronizer token pattern), used by the admin backup endpoint.
 * The token lives only in the server-side session; the dashboard fetches it with an authenticated GET
 * and sends it back in the `X-CSRF-Token` header. A cross-site page can neither read the token
 * (same-origin policy, no CORS) nor add the custom header to a simple cross-site request.
 * This is in addition to the existing SameSite=Lax session cookie.
 */
function getToken(req) {
  if (!req.session.csrfToken) req.session.csrfToken = crypto.randomBytes(32).toString('hex');
  return req.session.csrfToken;
}

function requireCsrf(req, res, next) {
  const expected = req.session && req.session.csrfToken;
  const sent = req.get('x-csrf-token');
  if (typeof expected === 'string' && typeof sent === 'string') {
    const a = Buffer.from(sent, 'utf8');
    const b = Buffer.from(expected, 'utf8');
    if (a.length === b.length && crypto.timingSafeEqual(a, b)) return next();
  }
  return res.status(403).json({ error: 'Invalid or missing CSRF token. Reload the page and try again.' });
}

module.exports = { getToken, requireCsrf };
