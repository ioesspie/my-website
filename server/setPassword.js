/**
 * Change (or create) an admin account's password.
 *
 * Usage:  npm run set-password -- <username> <new-password>
 *    or:  npm run set-password            (uses ADMIN_USERNAME / ADMIN_PASSWORD from .env)
 */
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });

const { db, runMigrations } = require('./db');
const { hashPassword } = require('./password');

(async () => {
  runMigrations();
  const username = process.argv[2] || process.env.ADMIN_USERNAME;
  const password = process.argv[3] || process.env.ADMIN_PASSWORD;

  if (!username || !password || password.length < 10) {
    console.error('Usage: npm run set-password -- <username> <password>   (password ≥ 10 chars)');
    process.exit(1);
  }

  const hash = await hashPassword(password);
  const existing = db.prepare('SELECT id FROM admins WHERE username = ?').get(username);
  if (existing) {
    db.prepare('UPDATE admins SET password_hash = ? WHERE id = ?').run(hash, existing.id);
    // Log out all existing sessions so the old password can't keep a session alive
    db.exec('DELETE FROM sessions');
    console.log(`✓ Password updated for "${username}" (all sessions logged out).`);
  } else {
    db.prepare('INSERT INTO admins (username, password_hash) VALUES (?, ?)').run(username, hash);
    console.log(`✓ Admin "${username}" created.`);
  }
  process.exit(0);
})().catch(err => { console.error(err); process.exit(1); });

