-- Migration 005: Multiple links per project
-- Creates project_links table to support arbitrary number of labeled links per project
-- Migrates existing source_url and live_url values safely and idempotently.

CREATE TABLE IF NOT EXISTS project_links (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  url TEXT NOT NULL,
  sort_order INTEGER DEFAULT 0,
  created_at TEXT DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_project_links_project_id ON project_links(project_id, sort_order);

-- Migrate existing source_url to project_links (if not already migrated)
INSERT INTO project_links (project_id, title, url, sort_order)
SELECT id,
       CASE
         WHEN source_url LIKE '%docs.google.com%' THEN 'Documentation'
         WHEN source_url LIKE '%instagram.com%' THEN 'Instagram Page'
         WHEN source_url LIKE '%github.com%' THEN 'GitHub Repository'
         WHEN source_url LIKE '%youtube.com%' OR source_url LIKE '%youtu.be%' THEN 'YouTube Demo'
         WHEN source_url LIKE '%itch.io%' THEN 'itch.io Page'
         ELSE 'Source Code'
       END,
       source_url,
       0
FROM projects
WHERE source_url IS NOT NULL AND TRIM(source_url) != ''
  AND NOT EXISTS (
    SELECT 1 FROM project_links WHERE project_id = projects.id AND url = projects.source_url
  );

-- Migrate existing live_url to project_links (if not already migrated)
INSERT INTO project_links (project_id, title, url, sort_order)
SELECT id,
       CASE
         WHEN live_url LIKE '%docs.google.com%' THEN 'Documentation'
         WHEN live_url LIKE '%instagram.com%' THEN 'Instagram Page'
         WHEN live_url LIKE '%youtube.com%' OR live_url LIKE '%youtu.be%' THEN 'YouTube Demo'
         WHEN live_url LIKE '%itch.io%' THEN 'itch.io Page'
         ELSE 'Live Demo'
       END,
       live_url,
       1
FROM projects
WHERE live_url IS NOT NULL AND TRIM(live_url) != ''
  AND NOT EXISTS (
    SELECT 1 FROM project_links WHERE project_id = projects.id AND url = projects.live_url
  );

