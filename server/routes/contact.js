const express = require('express');
const { validateContact, escapeHtml } = require('../validate');

const router = express.Router();

const DEFAULT_FROM_EMAIL = 'Portfolio Contact <onboarding@resend.dev>';
const DEFAULT_TO_EMAIL = 'ianculjelea@gmail.com';
const DEFAULT_RESEND_URL = 'https://api.resend.com/emails';
const DEFAULT_TURNSTILE_SITE_KEY = '1x00000000000000000000AA';
const DEFAULT_TURNSTILE_SECRET_KEY = '1x0000000000000000000000000000000AA';
const DEFAULT_TURNSTILE_VERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';

// --- In-memory rate limiter: max 5 contact submissions per IP per 15 minutes ---
const WINDOW_MS = Number(process.env.CONTACT_RATE_WINDOW_MS) || 15 * 60 * 1000;
const MAX_SUBMISSIONS = Number(process.env.CONTACT_RATE_LIMIT_MAX) || 5;
const submissions = new Map(); // ip -> { count, first }

function pruneExpired(now) {
  if (submissions.size < 500) return;
  for (const [ip, entry] of submissions.entries()) {
    if (now - entry.first > WINDOW_MS) submissions.delete(ip);
  }
}

function isRateLimited(ip) {
  const now = Date.now();
  pruneExpired(now);
  const entry = submissions.get(ip);
  if (!entry) return false;
  if (now - entry.first > WINDOW_MS) {
    submissions.delete(ip);
    return false;
  }
  return entry.count >= MAX_SUBMISSIONS;
}

function recordSubmission(ip) {
  const now = Date.now();
  const entry = submissions.get(ip);
  if (!entry || now - entry.first > WINDOW_MS) {
    submissions.set(ip, { count: 1, first: now });
  } else {
    entry.count++;
  }
}

function isConfiguredApiKey(key) {
  if (!key || typeof key !== 'string') return false;
  const trimmed = key.trim();
  if (!trimmed) return false;
  if (trimmed === 're_your_api_key_here' || trimmed.startsWith('change-me')) return false;
  return true;
}

/**
 * Verify a Turnstile response token with Cloudflare's siteverify API.
 */
async function verifyTurnstileToken(token, remoteIp) {
  if (!token || typeof token !== 'string' || !token.trim()) {
    return { success: false, error: 'CAPTCHA verification token is required' };
  }
  if (token.length > 4096) {
    return { success: false, error: 'CAPTCHA token is too long' };
  }

  const secretKey = (process.env.TURNSTILE_SECRET_KEY || '').trim() || DEFAULT_TURNSTILE_SECRET_KEY;
  const verifyUrl = (process.env.TURNSTILE_VERIFY_URL || '').trim() || DEFAULT_TURNSTILE_VERIFY_URL;

  try {
    const res = await fetch(verifyUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        secret: secretKey,
        response: token.trim(),
        remoteip: remoteIp || undefined
      }),
      signal: AbortSignal.timeout(10000)
    });

    if (!res.ok) {
      console.error(`Turnstile siteverify HTTP error: ${res.status}`);
      return { success: false, serviceUnavailable: true };
    }

    const data = await res.json();
    if (!data || !data.success) {
      const errorCodes = Array.isArray(data && data['error-codes']) ? data['error-codes'] : [];
      console.warn('Turnstile verification rejected:', errorCodes);
      return {
        success: false,
        error: 'CAPTCHA verification failed or expired. Please try again.',
        errorCodes
      };
    }

    return { success: true, data };
  } catch (err) {
    console.error('Turnstile verification network error:', err.message || err);
    return { success: false, serviceUnavailable: true };
  }
}

function buildContactEmail({ name, email, message, submittedAt, fromEmail, toEmail }) {
  const safeSubjectName = name.replace(/[\r\n]+/g, ' ').slice(0, 100);
  const subject = `Portfolio Contact: ${safeSubjectName}`;

  const text = [
    'New message from your portfolio contact form',
    '--------------------------------------------',
    `Name:      ${name}`,
    `Email:     ${email}`,
    `Submitted: ${submittedAt}`,
    '',
    'Message:',
    message
  ].join('\n');

  const html = `<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8"></head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; color: #18181b; line-height: 1.6; max-width: 600px; margin: 0 auto; padding: 20px;">
  <h2 style="margin-top: 0; color: #b45309; border-bottom: 1px solid #e4e4e7; padding-bottom: 10px;">
    New Portfolio Contact Message
  </h2>
  <table style="width: 100%; border-collapse: collapse; margin-bottom: 16px; font-size: 14px;">
    <tr>
      <td style="padding: 6px 0; font-weight: 600; width: 110px; color: #52525b;">From Name:</td>
      <td style="padding: 6px 0;">${escapeHtml(name)}</td>
    </tr>
    <tr>
      <td style="padding: 6px 0; font-weight: 600; color: #52525b;">Reply-To:</td>
      <td style="padding: 6px 0;"><a href="mailto:${escapeHtml(email)}" style="color: #b45309;">${escapeHtml(email)}</a></td>
    </tr>
    <tr>
      <td style="padding: 6px 0; font-weight: 600; color: #52525b;">Submitted:</td>
      <td style="padding: 6px 0;">${escapeHtml(submittedAt)}</td>
    </tr>
  </table>
  <div style="background: #f4f4f5; border-left: 4px solid #d97706; padding: 14px 16px; border-radius: 4px; white-space: pre-wrap; word-break: break-word; font-size: 14px;">${escapeHtml(message)}</div>
</body>
</html>`;

  return {
    from: fromEmail,
    to: [toEmail],
    reply_to: email,
    subject,
    text,
    html
  };
}

// GET /api/contact/config — returns public configuration (Turnstile site key)
router.get('/config', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const siteKey = (process.env.TURNSTILE_SITE_KEY || '').trim() || DEFAULT_TURNSTILE_SITE_KEY;
  res.json({ siteKey });
});

// POST /api/contact
router.post('/', async (req, res) => {
  try {
    const ip = req.ip || 'unknown';

    if (process.env.NODE_ENV === 'test' && req.headers['x-test-reset-ratelimit']) {
      submissions.delete(ip);
    }

    if (isRateLimited(ip)) {
      return res.status(429).json({
        error: 'Too many messages sent recently. Please wait 15 minutes and try again.'
      });
    }

    const validation = validateContact(req.body);
    if (validation.error) {
      if (validation.honeypot) {
        recordSubmission(ip);
      }
      return res.status(400).json({ error: validation.error });
    }

    // Server-side Turnstile CAPTCHA verification
    const rawToken = typeof req.body.turnstileToken === 'string'
      ? req.body.turnstileToken.trim()
      : (typeof req.body['cf-turnstile-response'] === 'string'
          ? req.body['cf-turnstile-response'].trim()
          : (typeof req.body.token === 'string' ? req.body.token.trim() : ''));

    if (!rawToken) {
      return res.status(400).json({ error: 'CAPTCHA verification is required' });
    }

    const turnstileResult = await verifyTurnstileToken(rawToken, ip);
    if (!turnstileResult.success) {
      if (turnstileResult.serviceUnavailable) {
        return res.status(502).json({
          error: 'Verification service is currently unavailable. Please try again later.'
        });
      }
      return res.status(400).json({
        error: turnstileResult.error || 'CAPTCHA verification failed or expired. Please try again.'
      });
    }

    const apiKey = (process.env.RESEND_API_KEY || '').trim();
    if (!isConfiguredApiKey(apiKey)) {
      console.error('Contact form error: RESEND_API_KEY is missing or still set to the placeholder in .env');
      return res.status(503).json({
        error: 'Contact email service is not configured yet. Please try again later.'
      });
    }

    const fromEmail = (process.env.CONTACT_FROM_EMAIL || '').trim() || DEFAULT_FROM_EMAIL;
    const toEmail = (process.env.CONTACT_TO_EMAIL || '').trim() || DEFAULT_TO_EMAIL;
    const resendApiUrl = (process.env.RESEND_API_URL || '').trim() || DEFAULT_RESEND_URL;

    const { name, email, message } = validation.data;
    const submittedAt = new Date().toISOString();

    const payload = buildContactEmail({
      name,
      email,
      message,
      submittedAt,
      fromEmail,
      toEmail
    });

    // Count this delivery attempt toward the per-IP rate limit
    recordSubmission(ip);

    let providerRes;
    try {
      providerRes = await fetch(resendApiUrl, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${apiKey}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(10000)
      });
    } catch (fetchErr) {
      console.error('Contact email network error:', fetchErr.message || fetchErr);
      return res.status(502).json({
        error: 'Unable to send your message right now. Please try again later.'
      });
    }

    let providerBody = null;
    try {
      providerBody = await providerRes.json();
    } catch (_) {
      providerBody = null;
    }

    if (!providerRes.ok || !providerBody || !providerBody.id) {
      const safeStatus = providerRes.status;
      const safeName = providerBody && typeof providerBody.name === 'string' ? providerBody.name : 'provider_error';
      console.error(`Contact email provider rejected request (HTTP ${safeStatus}: ${safeName})`);
      return res.status(502).json({
        error: 'Unable to send your message right now. Please try again later.'
      });
    }

    return res.status(200).json({ message: 'Message sent successfully!' });
  } catch (err) {
    console.error('Unhandled contact route error:', err.message || err);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

module.exports = router;
