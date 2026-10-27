-- Migration 003: Projects and About Me profile persistence

-- Portfolio projects
CREATE TABLE IF NOT EXISTS projects (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  description TEXT,
  tech_stack TEXT,
  source_url TEXT,
  live_url TEXT,
  image_path TEXT,
  status TEXT DEFAULT 'published' CHECK(status IN ('draft', 'published')),
  sort_order INTEGER DEFAULT 0,
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_projects_status ON projects(status);
CREATE INDEX IF NOT EXISTS idx_projects_sort ON projects(sort_order, created_at);

-- Single site-wide About Me profile (constrained to a single row with id = 1)
CREATE TABLE IF NOT EXISTS about (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  name TEXT NOT NULL,
  headline TEXT,
  location TEXT,
  bio TEXT NOT NULL,
  skills TEXT,
  avatar_path TEXT,
  updated_at TEXT DEFAULT (datetime('now'))
);

-- Seed initial About Me profile from existing site content (never overwrites existing data)
INSERT OR IGNORE INTO about (id, name, headline, location, bio, skills, avatar_path)
VALUES (
  1,
  'Iancu-Victor Jelea',
  'Digital Creator & Cinephile',
  'Based in Bucharest, Romania',
  'I am a first-year Computer Science student at University of Bucharest, interested in software development, particularly backend development and systems programming. I enjoy solving logical problems, exploring new technologies, and taking initiative in collaborative projects. Outside of programming, I enjoy acting, chess, collecting vinyl, singing and sports.',
  'Game development (Unity), HTML5 / CSS, C++, C#, algorithms, Arduino & Raspberry Pi, Film Criticism',
  '/images/iancu.jpeg'
);

-- Seed initial projects from existing site content if the projects table is empty
INSERT INTO projects (title, description, tech_stack, source_url, live_url, status, sort_order)
SELECT 'ToneSynth Web Audio Engine',
       'A browser-based synthesizer that recreates analog warmth and retro vinyl crackle soundscapes using pure web audio nodes.',
       'JS / Web Audio API',
       NULL,
       NULL,
       'published',
       1
WHERE NOT EXISTS (SELECT 1 FROM projects);

INSERT INTO projects (title, description, tech_stack, source_url, live_url, status, sort_order)
SELECT 'CineTrack Movie Logging App',
       'A minimal personal movie logger allowing cinephiles to log, rate, and format film reviews with custom tag support.',
       'React / Tailwind',
       NULL,
       NULL,
       'published',
       2
WHERE (SELECT COUNT(*) FROM projects) = 1
  AND EXISTS (SELECT 1 FROM projects WHERE title = 'ToneSynth Web Audio Engine');

INSERT INTO projects (title, description, tech_stack, source_url, live_url, status, sort_order)
SELECT 'Retro CSS Theme System',
       'An open-source collection of vintage, wood-grain, and neon cyberpunk design themes for personal developer blogs.',
       'CSS3 / Design Tokens',
       NULL,
       NULL,
       'published',
       3
WHERE (SELECT COUNT(*) FROM projects) = 2
  AND EXISTS (SELECT 1 FROM projects WHERE title = 'CineTrack Movie Logging App');

