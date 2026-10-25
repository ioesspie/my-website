require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });

const express = require('express');
const session = require('express-session');
const path = require('path');
const fs = require('fs');

const { db, runMigrations } = require('./db');
const SQLiteSessionStore = require('./sessionStore');
const requireAdmin = require('./middleware/requireAdmin');

// Route modules
const authRoutes = require('./routes/auth');
const { publicRouter: publicFilms, adminRouter: adminFilms } = require('./routes/films');
const { publicRouter: publicTracks, adminRouter: adminTracks } = require('./routes/tracks');
const uploadRoutes = require('./routes/upload');

// --- Initialize Database ---
console.log('Initializing database...');
runMigrations();
console.log('Database ready.\n');

// --- Ensure upload directories ---
const uploadsDir = path.join(__dirname, '..', 'uploads');
const imagesDir = path.join(uploadsDir, 'images');
const audioDir = path.join(uploadsDir, 'audio');
[uploadsDir, imagesDir, audioDir].forEach(dir => {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
});

// --- Express App ---
const app = express();
const PORT = process.env.PORT || 3000;

// Body parsing
app.use(express.json());
app.use(express.urlencoded({ extended: false }));

// Session configuration
app.use(session({
  store: new SQLiteSessionStore(db),
  secret: process.env.SESSION_SECRET || 'fallback-dev-secret',
  resave: false,
  saveUninitialized: false,
  cookie: {
    httpOnly: true,
    secure: false,       // Set to true behind HTTPS in production
    maxAge: 24 * 60 * 60 * 1000  // 24 hours
  }
}));

// --- Static File Serving ---
// Serve the existing website files (HTML, JS, CSS) from project root
app.use(express.static(path.join(__dirname, '..'), {
  index: 'iancu.html'    // Serve iancu.html as the default page
}));

// Serve uploaded files
app.use('/uploads', express.static(path.join(__dirname, '..', 'uploads')));

// --- API Routes ---
app.use('/api/auth', authRoutes);
app.use('/api/films', publicFilms);
app.use('/api/tracks', publicTracks);
app.use('/api/admin/films', requireAdmin, adminFilms);
app.use('/api/admin/tracks', requireAdmin, adminTracks);
app.use('/api/admin/upload', requireAdmin, uploadRoutes);

// --- Start Server ---
app.listen(PORT, () => {
  console.log(`🎵 Alex's Hi-Fi Portfolio server running at http://localhost:${PORT}`);
  console.log(`   Public site:  http://localhost:${PORT}/iancu.html`);
  console.log(`   API base:     http://localhost:${PORT}/api`);
  console.log('');
});

