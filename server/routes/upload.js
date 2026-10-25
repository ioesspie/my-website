const express = require('express');
const multer = require('multer');
const path = require('path');
const crypto = require('crypto');
const fs = require('fs');

const router = express.Router();

// UPLOADS_DIR can be overridden (used by the test suite)
const UPLOADS_DIR = process.env.UPLOADS_DIR
  ? path.resolve(process.env.UPLOADS_DIR)
  : path.join(__dirname, '..', '..', 'uploads');
const IMAGES_DIR = path.join(UPLOADS_DIR, 'images');
const AUDIO_DIR = path.join(UPLOADS_DIR, 'audio');

// Ensure upload directories exist
[IMAGES_DIR, AUDIO_DIR].forEach(dir => {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
});

// Allowed extensions → accepted MIME types (both must match)
const IMAGE_TYPES = {
  '.jpg': ['image/jpeg'], '.jpeg': ['image/jpeg'],
  '.png': ['image/png'], '.webp': ['image/webp']
};
const AUDIO_TYPES = {
  '.mp3': ['audio/mpeg', 'audio/mp3'],
  '.ogg': ['audio/ogg', 'application/ogg'],
  '.wav': ['audio/wav', 'audio/x-wav', 'audio/wave', 'audio/vnd.wave'],
  '.flac': ['audio/flac', 'audio/x-flac'],
  '.m4a': ['audio/mp4', 'audio/x-m4a', 'audio/m4a']
};

function makeUploader(dir, types, maxBytes, label) {
  const storage = multer.diskStorage({
    destination: (req, file, cb) => cb(null, dir),
    // Random server-generated filename; the client's filename is never used on disk
    filename: (req, file, cb) => {
      const ext = path.extname(file.originalname).toLowerCase();
      cb(null, `${crypto.randomBytes(8).toString('hex')}${ext}`);
    }
  });
  return multer({
    storage,
    limits: { fileSize: maxBytes, files: 1 },
    fileFilter: (req, file, cb) => {
      const ext = path.extname(file.originalname).toLowerCase();
      if (!types[ext] || !types[ext].includes(file.mimetype)) {
        const err = new Error(`Invalid ${label} type. Allowed: ${Object.keys(types).join(', ')}`);
        err.status = 400;
        return cb(err);
      }
      cb(null, true);
    }
  });
}

const MAX_IMAGE_MB = 5;
const MAX_AUDIO_MB = 20;
const uploadImage = makeUploader(IMAGES_DIR, IMAGE_TYPES, MAX_IMAGE_MB * 1024 * 1024, 'image');
const uploadAudio = makeUploader(AUDIO_DIR, AUDIO_TYPES, MAX_AUDIO_MB * 1024 * 1024, 'audio');

// POST /api/admin/upload/image  (multipart field name: "file")
router.post('/image', uploadImage.single('file'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No image file provided (field name "file")' });
  res.status(201).json({
    message: 'Image uploaded',
    path: `/uploads/images/${req.file.filename}`,
    originalName: req.file.originalname,
    size: req.file.size
  });
});

// POST /api/admin/upload/audio  (multipart field name: "file")
router.post('/audio', uploadAudio.single('file'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No audio file provided (field name "file")' });
  res.status(201).json({
    message: 'Audio uploaded',
    path: `/uploads/audio/${req.file.filename}`,
    format: path.extname(req.file.filename).slice(1),
    originalName: req.file.originalname,
    size: req.file.size
  });
});

// Upload error handler (size limits, bad types)
router.use((err, req, res, next) => {
  if (err instanceof multer.MulterError) {
    if (err.code === 'LIMIT_FILE_SIZE') {
      const max = req.path.includes('audio') ? MAX_AUDIO_MB : MAX_IMAGE_MB;
      return res.status(413).json({ error: `File too large (max ${max} MB)` });
    }
    return res.status(400).json({ error: err.message });
  }
  if (err) return res.status(err.status || 400).json({ error: err.message });
  next();
});

module.exports = router;
module.exports.UPLOADS_DIR = UPLOADS_DIR;
