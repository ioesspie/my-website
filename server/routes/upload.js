const express = require('express');
const multer = require('multer');
const path = require('path');
const crypto = require('crypto');
const fs = require('fs');

const router = express.Router();

const UPLOADS_DIR = path.join(__dirname, '..', '..', 'uploads');
const IMAGES_DIR = path.join(UPLOADS_DIR, 'images');
const AUDIO_DIR = path.join(UPLOADS_DIR, 'audio');

// Ensure upload directories exist
[IMAGES_DIR, AUDIO_DIR].forEach(dir => {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
});

// Storage configuration — unique filenames, organized by type
const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    const isAudio = req.path.includes('/audio');
    cb(null, isAudio ? AUDIO_DIR : IMAGES_DIR);
  },
  filename: (req, file, cb) => {
    const uniqueSuffix = crypto.randomBytes(8).toString('hex');
    const ext = path.extname(file.originalname).toLowerCase();
    cb(null, `${uniqueSuffix}${ext}`);
  }
});

// File type validators
const ALLOWED_IMAGES = ['.jpg', '.jpeg', '.png', '.webp'];
const ALLOWED_AUDIO = ['.mp3', '.ogg', '.wav', '.flac'];

function imageFilter(req, file, cb) {
  const ext = path.extname(file.originalname).toLowerCase();
  if (ALLOWED_IMAGES.includes(ext)) {
    cb(null, true);
  } else {
    cb(new Error(`Invalid image type. Allowed: ${ALLOWED_IMAGES.join(', ')}`));
  }
}

function audioFilter(req, file, cb) {
  const ext = path.extname(file.originalname).toLowerCase();
  if (ALLOWED_AUDIO.includes(ext)) {
    cb(null, true);
  } else {
    cb(new Error(`Invalid audio type. Allowed: ${ALLOWED_AUDIO.join(', ')}`));
  }
}

const uploadImage = multer({
  storage,
  fileFilter: imageFilter,
  limits: { fileSize: 5 * 1024 * 1024 } // 5 MB
});

const uploadAudio = multer({
  storage,
  fileFilter: audioFilter,
  limits: { fileSize: 20 * 1024 * 1024 } // 20 MB
});

// POST /api/admin/upload/image
router.post('/image', uploadImage.single('file'), (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: 'No image file provided' });
  }

  const relativePath = `/uploads/images/${req.file.filename}`;
  res.status(201).json({
    message: 'Image uploaded',
    path: relativePath,
    originalName: req.file.originalname,
    size: req.file.size
  });
});

// POST /api/admin/upload/audio
router.post('/audio', uploadAudio.single('file'), (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: 'No audio file provided' });
  }

  const relativePath = `/uploads/audio/${req.file.filename}`;
  const ext = path.extname(req.file.originalname).toLowerCase().replace('.', '');
  res.status(201).json({
    message: 'Audio uploaded',
    path: relativePath,
    format: ext,
    originalName: req.file.originalname,
    size: req.file.size
  });
});

// Multer error handler
router.use((err, req, res, next) => {
  if (err instanceof multer.MulterError) {
    if (err.code === 'LIMIT_FILE_SIZE') {
      return res.status(413).json({ error: 'File too large' });
    }
    return res.status(400).json({ error: err.message });
  }
  if (err) {
    return res.status(400).json({ error: err.message });
  }
  next();
});

module.exports = router;
