const multer = require('multer');
const path = require('path');
const { v4: uuidv4 } = require('uuid');
const { uploadsDir, localTmpDir, filmDir } = require('./paths');

const storageDefault = multer.diskStorage({
  destination: (req, file, cb) => cb(null, uploadsDir),
  filename: (req, file, cb) => {
    const unique = `${Date.now()}-${uuidv4()}${path.extname(file.originalname) || ''}`;
    cb(null, unique);
  }
});
const uploadDefault = multer({ storage: storageDefault });

const storageTmp = multer.diskStorage({
  // IMPORTANT: keep temp uploads in local OS temp, not in cloud-synced storage.
  destination: (req, file, cb) => cb(null, localTmpDir),
  filename: (req, file, cb) => {
    const unique = `${Date.now()}-${uuidv4()}${path.extname(file.originalname) || ''}`;
    cb(null, unique);
  }
});
// Allow larger single files for batch roll creation (500MB for pixel-shift RAW files)
const uploadTmp = multer({ storage: storageTmp, limits: { fileSize: 500 * 1024 * 1024 } });
const storageDigitalTmp = multer.diskStorage({
  destination: (req, file, cb) => cb(null, localTmpDir),
  filename: (req, file, cb) => cb(null, `digital-preview-${Date.now()}-${uuidv4()}${path.extname(file.originalname) || ''}`),
});
const uploadDigitalTmp = multer({ storage: storageDigitalTmp, limits: { fileSize: 500 * 1024 * 1024 } });

const storageFilm = multer.diskStorage({
  destination: (req, file, cb) => cb(null, filmDir),
  filename: (req, file, cb) => {
    const unique = `${Date.now()}-${uuidv4()}${path.extname(file.originalname) || ''}`;
    cb(null, unique);
  }
});
const uploadFilm = multer({ storage: storageFilm, limits: { fileSize: 10 * 1024 * 1024 } });

module.exports = { uploadDefault, uploadTmp, uploadDigitalTmp, uploadFilm };
