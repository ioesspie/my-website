const fs = require('fs');
const path = require('path');
const { UPLOADS_DIR } = require('./routes/upload');

const LOCAL_UPLOAD_PATH_RE = /^\/uploads\/(images|audio)\/([a-f0-9]{16}\.[a-z0-9]{2,5})$/;
const UPLOAD_FILENAME_RE = /^[a-f0-9]{16}\.[a-z0-9]{2,5}$/;

/**
 * Resolve a local upload URL path (e.g. '/uploads/images/0123456789abcdef.png')
 * to an absolute filesystem path strictly inside UPLOADS_DIR/images or UPLOADS_DIR/audio.
 * Returns null for static '/images/...', external 'https://...', or any malformed/traversal path.
 */
function resolveUploadFilePath(uploadUrlPath, uploadsDir = UPLOADS_DIR) {
  if (typeof uploadUrlPath !== 'string') return null;
  const match = LOCAL_UPLOAD_PATH_RE.exec(uploadUrlPath);
  if (!match) return null;

  const [, subdir, filename] = match;
  const baseDir = path.resolve(uploadsDir, subdir);
  const fullPath = path.resolve(baseDir, filename);

  // Guard against path traversal: resolved path must be a direct child of baseDir
  if (path.dirname(fullPath) !== baseDir || path.basename(fullPath) !== filename) {
    return null;
  }
  return fullPath;
}

/**
 * Return true if any database column references the given uploadUrlPath.
 * Checks all 6 upload-bearing columns:
 *   - films.poster_path
 *   - film_images.image_path
 *   - projects.image_path
 *   - about.avatar_path
 *   - tracks.album_art_path
 *   - tracks.audio_path
 */
function isMediaReferenced(db, uploadUrlPath) {
  if (!db || typeof uploadUrlPath !== 'string' || !uploadUrlPath) return false;

  const row = db.prepare(`
    SELECT 1 AS found FROM films WHERE poster_path = ?
    UNION ALL
    SELECT 1 AS found FROM film_images WHERE image_path = ?
    UNION ALL
    SELECT 1 AS found FROM projects WHERE image_path = ?
    UNION ALL
    SELECT 1 AS found FROM about WHERE avatar_path = ?
    UNION ALL
    SELECT 1 AS found FROM tracks WHERE album_art_path = ? OR audio_path = ?
    LIMIT 1
  `).get(
    uploadUrlPath,
    uploadUrlPath,
    uploadUrlPath,
    uploadUrlPath,
    uploadUrlPath,
    uploadUrlPath
  );

  return Boolean(row);
}

/**
 * Unlink a local uploaded file if and only if:
 *   1. uploadUrlPath matches `/^\/uploads\/(images|audio)\/[a-f0-9]{16}\.[a-z0-9]{2,5}$/`
 *      and resolves strictly inside UPLOADS_DIR/(images|audio).
 *   2. No record in the database references uploadUrlPath.
 *
 * Never touches `/images/...` or `https://...` URLs.
 * Ignores ENOENT and logs unexpected filesystem errors without throwing.
 *
 * @returns {boolean} true if a file was unlinked from disk, false otherwise.
 */
function deleteMediaIfUnreferenced(db, uploadUrlPath, { uploadsDir = UPLOADS_DIR } = {}) {
  const fullPath = resolveUploadFilePath(uploadUrlPath, uploadsDir);
  if (!fullPath) return false;

  try {
    if (isMediaReferenced(db, uploadUrlPath)) {
      return false;
    }
    fs.unlinkSync(fullPath);
    return true;
  } catch (err) {
    if (err && err.code === 'ENOENT') return false;
    console.error(`Error deleting unreferenced media "${uploadUrlPath}":`, err);
    return false;
  }
}

/**
 * Scan UPLOADS_DIR/images and UPLOADS_DIR/audio for orphaned files matching
 * `/^[a-f0-9]{16}\.[a-z0-9]{2,5}$/` that are older than minAgeMs and not
 * referenced anywhere in the database.
 *
 * @param {object} db - better-sqlite3 database instance
 * @param {object} [options]
 * @param {number} [options.minAgeMs=3600000] - minimum file age in ms before deletion (default 1 hour)
 * @param {boolean} [options.dryRun=false] - if true, only list files that would be removed without unlinking
 * @param {string} [options.uploadsDir=UPLOADS_DIR] - base uploads directory
 * @returns {{ scanned: number, deleted: string[], keptReferenced: number, skippedRecent: number }}
 */
function pruneOrphanedUploads(db, { minAgeMs = 3600 * 1000, dryRun = false, uploadsDir = UPLOADS_DIR } = {}) {
  const now = Date.now();
  const safeMinAgeMs = Number.isFinite(minAgeMs) && minAgeMs >= 0 ? minAgeMs : 3600 * 1000;
  const result = {
    scanned: 0,
    deleted: [],
    keptReferenced: 0,
    skippedRecent: 0
  };

  for (const subdir of ['images', 'audio']) {
    const dirPath = path.resolve(uploadsDir, subdir);
    if (!fs.existsSync(dirPath)) continue;

    let entries;
    try {
      entries = fs.readdirSync(dirPath, { withFileTypes: true });
    } catch (err) {
      console.error(`Error reading uploads directory "${dirPath}":`, err);
      continue;
    }

    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const name = entry.name;
      if (name.startsWith('.')) continue;
      if (!UPLOAD_FILENAME_RE.test(name)) continue;

      const uploadUrlPath = `/uploads/${subdir}/${name}`;
      const fullPath = resolveUploadFilePath(uploadUrlPath, uploadsDir);
      if (!fullPath) continue;

      let stat;
      try {
        stat = fs.statSync(fullPath);
      } catch (err) {
        if (err && err.code === 'ENOENT') continue;
        console.error(`Error stating upload "${fullPath}":`, err);
        continue;
      }

      result.scanned++;

      if (safeMinAgeMs > 0 && (now - stat.mtimeMs) < safeMinAgeMs) {
        result.skippedRecent++;
        continue;
      }

      if (isMediaReferenced(db, uploadUrlPath)) {
        result.keptReferenced++;
        continue;
      }

      if (!dryRun) {
        try {
          fs.unlinkSync(fullPath);
          result.deleted.push(uploadUrlPath);
        } catch (err) {
          if (err && err.code !== 'ENOENT') {
            console.error(`Error pruning orphaned upload "${uploadUrlPath}":`, err);
          }
        }
      } else {
        result.deleted.push(uploadUrlPath);
      }
    }
  }

  return result;
}

module.exports = {
  LOCAL_UPLOAD_PATH_RE,
  UPLOAD_FILENAME_RE,
  resolveUploadFilePath,
  isMediaReferenced,
  deleteMediaIfUnreferenced,
  pruneOrphanedUploads
};
