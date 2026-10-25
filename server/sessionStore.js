const session = require('express-session');

/**
 * A minimal SQLite-backed session store using better-sqlite3.
 * Avoids the need for the `connect-sqlite3` or `sqlite3` packages.
 */
class SQLiteSessionStore extends session.Store {
  constructor(db, options = {}) {
    super();
    this.db = db;
    this.tableName = options.tableName || 'sessions';

    // Create sessions table
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS ${this.tableName} (
        sid TEXT PRIMARY KEY,
        sess TEXT NOT NULL,
        expired_at INTEGER NOT NULL
      );
    `);

    // Prepare statements for performance
    this._get = this.db.prepare(`SELECT sess FROM ${this.tableName} WHERE sid = ? AND expired_at > ?`);
    this._set = this.db.prepare(`INSERT OR REPLACE INTO ${this.tableName} (sid, sess, expired_at) VALUES (?, ?, ?)`);
    this._destroy = this.db.prepare(`DELETE FROM ${this.tableName} WHERE sid = ?`);
    this._cleanup = this.db.prepare(`DELETE FROM ${this.tableName} WHERE expired_at < ?`);

    // Periodically clean expired sessions (every 15 minutes)
    this._cleanupInterval = setInterval(() => {
      try { this._cleanup.run(Date.now()); } catch (e) { /* ignore */ }
    }, 15 * 60 * 1000);

    // Don't prevent Node from exiting
    if (this._cleanupInterval.unref) {
      this._cleanupInterval.unref();
    }
  }

  get(sid, cb) {
    try {
      const row = this._get.get(sid, Date.now());
      if (row) {
        cb(null, JSON.parse(row.sess));
      } else {
        cb(null, null);
      }
    } catch (err) {
      cb(err);
    }
  }

  set(sid, sess, cb) {
    try {
      const maxAge = (sess.cookie && sess.cookie.maxAge) || 86400000; // 24h default
      const expiredAt = Date.now() + maxAge;
      this._set.run(sid, JSON.stringify(sess), expiredAt);
      cb(null);
    } catch (err) {
      cb(err);
    }
  }

  destroy(sid, cb) {
    try {
      this._destroy.run(sid);
      cb(null);
    } catch (err) {
      cb(err);
    }
  }
}

module.exports = SQLiteSessionStore;

