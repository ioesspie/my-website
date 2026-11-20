require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });

const express = require('express');
const session = require('express-session');
const path = require('path');

const { db, runMigrations, DB_PATH, closeDb } = require('./db');
const SQLiteSessionStore = require('./sessionStore');
const requireAdmin = require('./middleware/requireAdmin');

// Route modules
const authRoutes = require('./routes/auth');
const contactRoutes = require('./routes/contact');
const { publicRouter: publicFilms, adminRouter: adminFilms } = require('./routes/films');
const { publicRouter: publicProjects, adminRouter: adminProjects } = require('./routes/projects');
const { publicRouter: publicAbout, adminRouter: adminAbout } = require('./routes/about');
const { publicRouter: publicTracks, adminRouter: adminTracks } = require('./routes/tracks');
const { publicRouter: publicSettings, adminRouter: adminSettings } = require('./routes/settings');
const tmdbRoutes = require('./routes/tmdb');
const createBackupRouter = require('./routes/backup');
const uploadRoutes = require('./routes/upload');
const { UPLOADS_DIR } = uploadRoutes;

const IS_PROD = process.env.NODE_ENV === 'production';
const ROOT = path.join(__dirname, '..');

// --- Refuse to start with a missing/placeholder session secret ---
const SECRET = process.env.SESSION_SECRET;
if (!SECRET || SECRET.length < 16 || SECRET.startsWith('change-me')) {
  console.error('ERROR: SESSION_SECRET in .env is missing, too short (<16 chars) or still the placeholder.');
  console.error('Generate one with:  node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'hex\'))"');
  process.exit(1);
}

// --- Initialize Database ---
console.log(`Initializing database (${path.relative(ROOT, DB_PATH) || DB_PATH})...`);
runMigrations();
console.log('Database ready.\n');

// --- Express App ---
const app = express();
const PORT = process.env.PORT || 3000;
const HOST = process.env.HOST || '127.0.0.1';

app.disable('x-powered-by');
if (IS_PROD) app.set('trust proxy', 1); // behind Render/Railway/Fly HTTPS proxy

// Basic security headers
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  next();
});

// Body parsing (small JSON limit; files go through multer)
app.use(express.json({ limit: '100kb' }));

// Session configuration
app.use(session({
  name: 'hifi.sid',
  store: new SQLiteSessionStore(db),
  secret: SECRET,
  resave: false,
  saveUninitialized: false,
  cookie: {
    httpOnly: true,
    sameSite: 'lax',     // blocks cross-site POSTs carrying the cookie (CSRF mitigation)
    secure: IS_PROD,     // HTTPS-only cookie in production
    maxAge: 24 * 60 * 60 * 1000  // 24 hours
  }
}));

// --- Static File Serving ---
// Only explicitly whitelisted public files and public/ assets are served. The project root also
// contains .env, passwords.txt, data/ (the DB) and server code, which must
// never be reachable over HTTP — so we do NOT serve the root directory.
const PUBLIC_FILES = ['iancu.html', 'iancu.js', 'mainStyle.css', 'iancu-films.html', 'admin.js', 'admin.css'];
app.get('/', (req, res) => {
  res.setHeader('Cache-Control', 'no-cache');
  res.sendFile(path.join(ROOT, 'iancu.html'));
});
// Admin dashboard shell. It contains no data or secrets: every admin API call it makes
// is protected server-side by requireAdmin. Kept out of search engines and caches.
app.get(['/admin', '/admin/'], (req, res) => {
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  res.setHeader('Cache-Control', 'no-store');
  res.sendFile(path.join(ROOT, 'admin.html'));
});
PUBLIC_FILES.forEach(f => app.get(`/${f}`, (req, res) => {
  res.setHeader('Cache-Control', 'no-cache');
  res.sendFile(path.join(ROOT, f));
}));
// Public assets (favicons, manifest, etc.) and images
app.use(express.static(path.join(ROOT, 'public'), { dotfiles: 'deny' }));
app.use('/images', express.static(path.join(ROOT, 'public', 'images'), { dotfiles: 'deny' }));

// Uploaded media (served with nosniff so files can't be interpreted as HTML/JS)
app.use('/uploads', express.static(UPLOADS_DIR, { dotfiles: 'deny', index: false }));

// --- API Routes ---
// API responses must never be cached by browsers or proxies so updates appear immediately
app.use('/api', (req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
});
app.use('/api/auth', authRoutes);
app.use('/api/contact', contactRoutes);
app.use('/api/films', publicFilms);
app.use('/api/projects', publicProjects);
app.use('/api/about', publicAbout);
app.use('/api/tracks', publicTracks);
app.use('/api/settings', publicSettings);
app.use('/api/admin', requireAdmin);          // everything under /api/admin requires a session
app.use('/api/admin/films', adminFilms);
app.use('/api/admin/projects', adminProjects);
app.use('/api/admin/about', adminAbout);
app.use('/api/admin/tracks', adminTracks);
app.use('/api/admin/settings', adminSettings);
app.use('/api/admin/upload', uploadRoutes);
app.use('/api/admin/movies', tmdbRoutes);       // optional TMDB lookup for the film form (needs TMDB_API_KEY)
app.use('/api/admin/backup', createBackupRouter()); // manual backup trigger (CSRF token; ADMIN_BACKUP_MODE=systemd|local, off by default)

// Unknown API routes → JSON 404
app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));

// Final error handler — never leak stack traces to clients
app.use((err, req, res, next) => {
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Malformed JSON' });
  if (err.type === 'entity.too.large') return res.status(413).json({ error: 'Request body too large' });
  console.error('Unhandled error:', err);
  res.status(500).json({ error: 'Internal server error' });
});

// --- Start Server ---
const server = app.listen(PORT, HOST, () => {
  console.log(`🎵 Ioesspie's Hi-Fi Portfolio server running at http://${HOST}:${PORT}`);
  console.log(`   API base:     http://${HOST}:${PORT}/api`);
  console.log(`   Listening on: ${HOST}:${PORT}`);
  console.log('');
});

// --- Graceful Shutdown ---
let isShuttingDown = false;

function gracefulShutdown(signal) {
  if (isShuttingDown) return;
  isShuttingDown = true;
  console.log(`\nReceived ${signal}. Shutting down gracefully...`);

  // Force exit after timeout if connections do not close in time
  const forceExitTimer = setTimeout(() => {
    console.error('Graceful shutdown timed out after 10s. Forcing exit.');
    try { closeDb(); } catch (e) { /* ignore */ }
    process.exit(1);
  }, 10000);
  forceExitTimer.unref();

  // Close idle keep-alive sockets immediately while allowing in-flight requests to complete
  if (typeof server.closeIdleConnections === 'function') {
    server.closeIdleConnections();
  }

  // Stop accepting new connections and finish existing ones
  server.close((err) => {
    clearTimeout(forceExitTimer);
    if (err) {
      console.error('Error closing HTTP server:', err);
    } else {
      console.log('HTTP server closed.');
    }
    try {
      closeDb();
      console.log('Database connection closed.');
    } catch (dbErr) {
      console.error('Error closing database:', dbErr);
    }
    process.exit(err ? 1 : 0);
  });
}

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));

