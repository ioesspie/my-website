-- Migration 002: optional film metadata, site settings, current-track constraint.

-- Free-form optional metadata per review (JSON object, e.g. {"runtime":"163 min","watched_on":"2026-10-01"}).
-- `genre` and `cast_members` hold comma-separated lists ("Sci-Fi, Drama").
ALTER TABLE films ADD COLUMN metadata TEXT;

-- Guarantee at most ONE current track at the database level.
CREATE UNIQUE INDEX IF NOT EXISTS idx_tracks_single_current
  ON tracks(is_current) WHERE is_current = 1;

CREATE INDEX IF NOT EXISTS idx_films_updated_at ON films(updated_at);

-- Key/value site settings. Vinyl crackle is stored here, separately from music tracks.
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT DEFAULT (datetime('now'))
);

-- Defaults (INSERT OR IGNORE never overwrites existing values)
INSERT OR IGNORE INTO settings (key, value) VALUES ('crackle_enabled', 'false');
INSERT OR IGNORE INTO settings (key, value) VALUES ('crackle_volume', '0.5');

