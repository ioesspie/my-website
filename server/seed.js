/**
 * Seed script: initializes the database, creates the admin account,
 * and optionally seeds sample film reviews from the original hardcoded data.
 *
 * Safe to run multiple times — skips if data already exists.
 *
 * Usage: npm run seed
 */
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });

const { db, runMigrations } = require('./db');
const { hashPassword } = require('./password');

// The original hardcoded film reviews from iancu.js, converted to DB format
const sampleFilms = [
  {
    title: "Blade Runner 2049",
    year: "2017",
    director: "Denis Villeneuve",
    genre: "Sci-Fi",
    rating: 10,  // 5 stars → 10 half-stars
    teaser: "A visual masterwork that builds upon the original cyberpunk masterpiece with emotional depth.",
    review: "Blade Runner 2049 is a modern sci-fi benchmark. Denis Villeneuve and cinematographer Roger Deakins create an immersive neon-drenched dystopia. Gosling gives a subtle, deeply human performance as K, and Hans Zimmer's synth score vibrates right through you on vinyl or in high-fidelity.",
    poster_path: "https://images.unsplash.com/photo-1518709268805-4e9042af9f23?auto=format&fit=crop&w=300&q=80",
    status: "published"
  },
  {
    title: "Pulp Fiction",
    year: "1994",
    director: "Quentin Tarantino",
    genre: "Crime",
    rating: 10,
    teaser: "Non-linear storytelling paired with unforgettable dialogue and an iconic surf-rock soundtrack.",
    review: "A pop-culture juggernaut that redefined indie cinema in the 90s. The electric dialogue, witty humor, and sharp soundtrack make this one of the most rewatchable crime films ever made.",
    poster_path: "https://images.unsplash.com/photo-1594909122845-11baa439b7bf?auto=format&fit=crop&w=300&q=80",
    status: "published"
  },
  {
    title: "Spirited Away",
    year: "2001",
    director: "Hayao Miyazaki",
    genre: "Animation",
    rating: 10,
    teaser: "A breathtaking, hand-drawn fantasy journey rich with wonder and whimsical magic.",
    review: "Studio Ghibli's crown jewel. Miyazaki's imagination shines through every frame of Chihiro's journey through the bathhouse world. Joe Hisaishi's piano soundtrack gives this film unmatched soul.",
    poster_path: "https://images.unsplash.com/photo-1534447677768-be436bb09401?auto=format&fit=crop&w=300&q=80",
    status: "published"
  },
  {
    title: "Drive",
    year: "2011",
    director: "Nicolas Winding Refn",
    genre: "Drama",
    rating: 8,  // 4 stars → 8 half-stars
    teaser: "A stylish, synthwave noir thriller with incredible pacing and neon lighting.",
    review: "Drive combines classic neon aesthetic with minimalist tension. The opening chase sequence is a masterclass in tension, and the electronic soundtrack elevates every moment.",
    poster_path: "https://images.unsplash.com/photo-1509198397868-475647b2a1e5?auto=format&fit=crop&w=300&q=80",
    status: "published"
  }
];

async function seed() {
  console.log('=== Seed Script ===\n');

  // 1. Run migrations
  console.log('1. Running database migrations...');
  runMigrations();
  console.log('   Done.\n');

  // 2. Create admin account
  console.log('2. Creating admin account...');
  const username = process.env.ADMIN_USERNAME;
  const password = process.env.ADMIN_PASSWORD;

  if (!username || !password) {
    console.error('   ERROR: ADMIN_USERNAME and ADMIN_PASSWORD must be set in .env');
    process.exit(1);
  }

  const existingAdmin = db.prepare('SELECT id FROM admins WHERE username = ?').get(username);
  if (existingAdmin) {
    console.log(`   Admin "${username}" already exists (id: ${existingAdmin.id}), skipping.`);
    console.log('   (To change the password: npm run set-password)');
  } else {
    if (password.length < 10 || password.startsWith('change-me') || password === 'changeme') {
      console.error('   ERROR: ADMIN_PASSWORD must be at least 10 characters and not the placeholder.');
      process.exit(1);
    }
    const hash = await hashPassword(password);
    const result = db.prepare('INSERT INTO admins (username, password_hash) VALUES (?, ?)').run(username, hash);
    console.log(`   ✓ Admin "${username}" created (id: ${result.lastInsertRowid}).`);
  }

  // 3. Seed sample film reviews
  console.log('\n3. Seeding sample film reviews...');
  const filmCount = db.prepare('SELECT COUNT(*) as count FROM films').get().count;
  if (filmCount > 0) {
    console.log(`   Films table already has ${filmCount} entries, skipping seed.`);
  } else {
    const insert = db.prepare(`
      INSERT INTO films (title, year, director, genre, rating, teaser, review, poster_path, status)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const insertMany = db.transaction((films) => {
      for (const f of films) {
        insert.run(f.title, f.year, f.director, f.genre, f.rating, f.teaser, f.review, f.poster_path, f.status);
      }
    });

    insertMany(sampleFilms);
    console.log(`   ✓ Seeded ${sampleFilms.length} sample film reviews.`);
  }

  console.log('\n=== Seed complete ===');
}

seed().then(() => {
  process.exit(0);
}).catch(err => {
  console.error('Seed error:', err);
  process.exit(1);
});

