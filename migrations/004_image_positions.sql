-- Migration 004: Non-destructive image positioning and zoom metadata
-- Stores JSON positioning configs (e.g. {"x":50,"y":50,"zoom":1} or per-context {"card":{...},"modal":{...}})

ALTER TABLE films ADD COLUMN poster_position TEXT;
ALTER TABLE film_images ADD COLUMN image_position TEXT;
ALTER TABLE projects ADD COLUMN image_position TEXT;
ALTER TABLE about ADD COLUMN avatar_position TEXT;
ALTER TABLE tracks ADD COLUMN album_art_position TEXT;

