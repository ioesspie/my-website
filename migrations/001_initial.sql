-- Migration 001: Initial schema
-- Creates all core tables for the portfolio admin system.

-- Admin users
CREATE TABLE IF NOT EXISTS admins (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  created_at TEXT DEFAULT (datetime('now'))
);

-- Film reviews
-- rating is 0–10 (each unit = half a star, so 7 = 3.5 stars)
CREATE TABLE IF NOT EXISTS films (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  year TEXT,
  director TEXT,
  genre TEXT,
  cast_members TEXT,
  rating INTEGER DEFAULT 0 CHECK(rating >= 0 AND rating <= 10),
  teaser TEXT,
  review TEXT,
  poster_path TEXT,
  letterboxd_url TEXT,
  status TEXT DEFAULT 'draft' CHECK(status IN ('draft', 'published')),
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now'))
);

-- Additional still images for film reviews
CREATE TABLE IF NOT EXISTS film_images (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  film_id INTEGER NOT NULL,
  image_path TEXT NOT NULL,
  caption TEXT,
  sort_order INTEGER DEFAULT 0,
  FOREIGN KEY (film_id) REFERENCES films(id) ON DELETE CASCADE
);

-- Music tracks
CREATE TABLE IF NOT EXISTS tracks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  artist TEXT,
  album TEXT,
  album_art_path TEXT,
  audio_path TEXT,
  audio_format TEXT,
  is_current INTEGER DEFAULT 0,
  created_at TEXT DEFAULT (datetime('now'))
);

-- Indexes
CREATE INDEX IF NOT EXISTS idx_films_status ON films(status);
CREATE INDEX IF NOT EXISTS idx_films_genre ON films(genre);
CREATE INDEX IF NOT EXISTS idx_film_images_film_id ON film_images(film_id);
CREATE INDEX IF NOT EXISTS idx_tracks_is_current ON tracks(is_current);

