/**
 * Photo Upload Service
 * 
 * Unified photo processing logic shared between:
 *   - POST /api/rolls (batch upload during roll creation)
 *   - POST /api/rolls/:rollId/photos (single photo upload)
 * 
 * This service handles:
 *   - RAW file detection and decoding
 *   - Scanner EXIF extraction
 *   - Image processing (positive/negative modes)
 *   - Metadata resolution and location caching
 *   - Staged file operations for atomic workflow
 * 
 * @module server/services/photo-upload-service
 */

const path = require('path');
const fs = require('fs');
const imageProcessor = require('./image-processor');
const rollFileService = require('./roll-file-service');
const scanExifService = require('./scan-exif-service');
const { captureTimePatch, validateRollDate } = require('../utils/capture-time');
const { isValidLatLng } = require('@filmgallery/shared/mapUtils');
const { runAsync, getAsync, withTransaction } = require('../utils/db-helpers');
const { localTmpDir, rollsDir } = require('../config/paths');

function scanMetadata(scannerInfo, raw, defaults = {}) {
  const source = scannerInfo ? scanExifService.formatForDatabase(scannerInfo) : {};
  return {
    scannerEquipId: defaults.scanner_equip_id ?? null,
    scanResolution: source.scan_resolution ?? defaults.scan_resolution ?? null,
    scanSoftware: source.source_software || defaults.scan_software || null,
    scanDate: source.scan_date || defaults.scan_date || null,
    scanBitDepth: source.scan_bit_depth ?? null,
    sourceMake: source.source_make || raw?.make || null,
    sourceModel: source.source_model || raw?.camera || null,
    sourceSoftware: source.source_software || raw?.software || null,
    sourceLens: source.source_lens || raw?.lens || null,
  };
}

/**
 * Location cache for deduplication during batch processing.
 * Key: "country||city" (lowercase), Value: location_id
 */
class LocationCache {
  constructor() {
    this.cache = new Map();
  }

  /**
   * Get or create a location ID for the given country/city.
   * 
   * @param {string|null} country - Country name or code
   * @param {string|null} city - City name
   * @returns {Promise<number|null>} - Location ID or null
   */
  async ensureLocationId(country, city) {
    const normCity = (city || '').trim();
    const normCountry = (country || '').trim();
    
    if (!normCity) return null;
    
    const key = `${normCountry.toLowerCase()}||${normCity.toLowerCase()}`;
    
    if (this.cache.has(key)) {
      const id = this.cache.get(key);
      return id;
    }

    // Try to match existing location
    const existing = await getAsync(
      `SELECT id FROM locations
       WHERE LOWER(city_name) = LOWER(?)
         AND (
           LOWER(country_name) = LOWER(?) OR country_code = ? OR country_code IS NULL OR country_name IS NULL
         )
       LIMIT 1`,
      [normCity, normCountry, normCountry]
    );

    if (existing && existing.id) {
      this.cache.set(key, existing.id);
      return existing.id;
    }

    // Insert new location
    const result = await runAsync(
      'INSERT INTO locations (country_name, city_name) VALUES (?, ?)',
      [normCountry || null, normCity]
    ).catch(() => null);

    const insertedId = result?.lastID || null;
    if (insertedId) {
      this.cache.set(key, insertedId);
    }
    return insertedId;
  }


}

/**
 * Resolve metadata from the fileMetadata map.
 * Tries multiple key variants (originalName, tmpName, finalName).
 * 
 * @param {Object} metaMap - Metadata map from request body
 * @param {string[]} keys - Array of keys to try
 * @returns {Object} - Resolved metadata object
 */
function resolveFileMetadata(metaMap, keys = []) {
  for (const k of keys) {
    if (!k) continue;
    const m = metaMap[k];
    if (!m) continue;
    
    if (typeof m === 'string') {
      return {
        date: m,
        lens: null,
        country: null,
        city: null,
        detail_location: null,
        aperture: null,
        shutter_speed: null,
        latitude: null,
        longitude: null,
        focal_length: null,
        caption: null
      };
    }
    
    if (typeof m === 'object') {
      return {
        date: m.date || null,
        shot_time: m.shot_time || null,
        lens: m.lens || null,
        country: m.country || null,
        city: m.city || null,
        detail_location: m.detail_location || null,
        aperture: m.aperture ?? null,
        shutter_speed: m.shutter_speed || null,
        latitude: m.latitude ?? null,
        longitude: m.longitude ?? null,
        focal_length: m.focal_length ?? null,
        caption: m.caption || null
      };
    }
  }
  
  return {
    date: null,
    shot_time: null,
    lens: null,
    country: null,
    city: null,
    detail_location: null,
    aperture: null,
    shutter_speed: null,
    latitude: null,
    longitude: null,
    focal_length: null,
    caption: null
  };
}

/**
 * Process a single file and prepare staged operations.
 * Used in the batch roll creation workflow.
 * 
 * @param {Object} params - Processing parameters
 * @param {Object} params.file - File object { tmpPath, originalName, isNegative, isRaw }
 * @param {Object|null} params.thumbFile - Optional separate thumbnail file
 * @param {number} params.rollId - Roll ID
 * @param {string} params.folderName - Roll folder name
 * @param {number} params.frameNumber - Frame number (padded string like "01")
 * @param {string} params.localTmpDir - Local temp directory for staging
 * @param {Object} params.fileMetadata - Metadata map from request
 * @param {Object} params.rollDefaults - Default values from roll
 * @param {LocationCache} params.locationCache - Location cache instance
 * @param {Object} params.scannerDefaults - Scanner info defaults from roll
 * @returns {Promise<Object>} - { stagedOps, stagedTempArtifacts, photoData }
 */
async function processFileForRoll({
  file,
  thumbFile,
  rollId,
  folderName,
  frameNumber,
  localTmpDir: tmpDir,
  fileMetadata,
  rollDefaults,
  locationCache,
  scannerDefaults
}) {
  const rollFolderPath = path.join(rollsDir, folderName);
  const originalExt = path.extname(file.originalName || file.tmpName) || '.jpg';
  const baseName = `${rollId}_${frameNumber}`;

  const stagedOps = [];
  const stagedTempArtifacts = [];

  // Prepare input for Sharp
  let processInput = file.tmpPath;
  let rawMetadata = null;
  let scannerInfo = null;

  // Extract scanner/source info from EXIF
  try {
    scannerInfo = await scanExifService.extractScannerInfo(file.tmpPath);
    if (scannerInfo && scannerInfo.isScanner) {
      console.log(`[PhotoUpload] Detected scanner file: ${scannerInfo.make} ${scannerInfo.model}`);
    }
  } catch (scanErr) {
    console.warn('[PhotoUpload] Scanner EXIF extraction failed:', scanErr.message);
  }

  // RAW file handling
  if (file.isRaw) {
    console.log(`[PhotoUpload] Detected RAW file: ${file.originalName}`);
    try {
      // Use halfSize decode for very large RAW files (>100MB) to prevent OOM/timeout
      // Pixel-shift files (e.g. 170MP Panasonic RW2) can be 200-400MB
      const fileStats = fs.statSync(file.tmpPath);
      const useHalfSize = fileStats.size > 100 * 1024 * 1024; // >100MB
      if (useHalfSize) {
        console.log(`[PhotoUpload] Large RAW file (${(fileStats.size / 1024 / 1024).toFixed(0)}MB), using halfSize decode`);
      }
      const decoded = await imageProcessor.decodeRawFile(file.tmpPath, { halfSize: useHalfSize });
      processInput = decoded.buffer;
      rawMetadata = decoded.metadata;
      console.log(`[PhotoUpload] RAW decoded. Camera: ${rawMetadata?.camera || 'Unknown'}`);
    } catch (rawErr) {
      console.error('[PhotoUpload] RAW decode failed, using original as fallback:', rawErr.message);
    }
  }

  // Determine paths
  let pathData;
  
  if (file.isNegative) {
    // Process as negative
    const tempNegPath = path.join(tmpDir, `proc_${baseName}_neg.jpg`);
    stagedTempArtifacts.push(tempNegPath);

    const startTime = Date.now();
    await imageProcessor.processToJpeg(processInput, tempNegPath, { quality: 95 });
    console.log(`[PhotoUpload] Negative ${frameNumber} processed in ${Date.now() - startTime}ms`);

    let tempNegThumbPath = null;
    if (!thumbFile) {
      tempNegThumbPath = path.join(tmpDir, `proc_${baseName}_neg_thumb.jpg`);
      stagedTempArtifacts.push(tempNegThumbPath);
      await imageProcessor.generateThumbnail(tempNegPath, tempNegThumbPath, { quality: 40 });
    }

    // Build staged ops
    const ops = rollFileService.buildNegativeStageOps({
      originalPath: file.tmpPath,
      tempNegPath,
      tempNegThumbPath,
      thumbFilePath: thumbFile?.tmpPath || null,
      rollFolderPath,
      baseName,
      originalExt
    });
    stagedOps.push(...ops);

    pathData = rollFileService.computeNegativeRelPaths(folderName, baseName, originalExt);
  } else {
    // Process as positive
    const tempFullPath = path.join(tmpDir, `proc_${baseName}_full.jpg`);
    stagedTempArtifacts.push(tempFullPath);

    const startTime = Date.now();
    await imageProcessor.processToJpeg(processInput, tempFullPath, { quality: 95 });
    console.log(`[PhotoUpload] Positive ${frameNumber} processed in ${Date.now() - startTime}ms`);

    let tempThumbPath = null;
    if (!thumbFile) {
      tempThumbPath = path.join(tmpDir, `proc_${baseName}_thumb.jpg`);
      stagedTempArtifacts.push(tempThumbPath);
      await imageProcessor.generateThumbnail(tempFullPath, tempThumbPath, { quality: 40 });
    }

    // Build staged ops
    const ops = rollFileService.buildPositiveStageOps({
      originalPath: file.tmpPath,
      tempFullPath,
      tempThumbPath,
      thumbFilePath: thumbFile?.tmpPath || null,
      rollFolderPath,
      baseName,
      originalExt
    });
    stagedOps.push(...ops);

    pathData = rollFileService.computePositiveRelPaths(folderName, baseName, originalExt);
  }

  // Resolve metadata
  const meta = resolveFileMetadata(fileMetadata, [file.originalName, file.tmpName, `${baseName}.jpg`]);

  // NOTE: RAW metadata (rawMetadata.camera, rawMetadata.lens, etc.) is from the
  // digitization device (scanner or DSLR used for scanning), NOT the film camera.
  // These should go to scanner fields, NOT to camera/lens/aperture/shutter_speed.
  // The film camera metadata should come from:
  // 1. User input (fileMetadata)
  // 2. Roll defaults
  // 3. CSV import with shot logs

  // Compute final metadata values
  const capture = captureTimePatch({ date_taken: meta.date || null, time_taken: meta.shot_time || null });
  validateRollDate(capture.date_taken, rollDefaults);
  const lensForPhoto = meta.lens || null;
  const cameraForPhoto = meta.camera || null;
  const photographerForPhoto = meta.photographer || null;

  // Exposure data - only from user input (shot logs), NOT from EXIF
  // EXIF aperture/shutter are from the scanning device, not the film exposure
  const apertureForPhoto = meta.aperture !== undefined && meta.aperture !== null && meta.aperture !== '' 
    ? Number(meta.aperture) : null;
  const shutterForPhoto = meta.shutter_speed || null;
  const isoForPhoto = rollDefaults.filmIso ?? null;
  const focalLengthForPhoto = meta.focal_length !== undefined && meta.focal_length !== null && meta.focal_length !== '' 
    ? Number(meta.focal_length) : null;

  // Location resolution
  const countryForPhoto = meta.country || rollDefaults.default_country || null;
  const cityForPhoto = meta.city || rollDefaults.default_city || null;
  
  let locationId = null;
  if (meta.country || meta.city) {
    locationId = await locationCache.ensureLocationId(meta.country, meta.city);
  } else {
    locationId = rollDefaults.default_location_id;
  }

  const detailLoc = meta.detail_location || null;
  const latitudeForPhoto = meta.latitude !== undefined && meta.latitude !== null && meta.latitude !== '' 
    ? Number(meta.latitude) : null;
  const longitudeForPhoto = meta.longitude !== undefined && meta.longitude !== null && meta.longitude !== '' 
    ? Number(meta.longitude) : null;

  if (!isValidLatLng(latitudeForPhoto, longitudeForPhoto)) {
    throw Object.assign(new Error('Invalid latitude/longitude pair'), { status: 400 });
  }

  // Caption from shot log mapping
  const captionForPhoto = meta.caption || null;

  const photoData = {
    frameNumber,
    finalName: `${baseName}.jpg`,
    ...pathData,
    caption: captionForPhoto,
    takenAt: capture.taken_at,
    dateTaken: capture.date_taken,
    timeTaken: capture.time_taken,
    captureOffset: capture.capture_offset,
    captureSubseconds: capture.capture_subseconds,
    locationId,
    detailLoc,
    countryForPhoto,
    cityForPhoto,
    cameraForPhoto,
    lensForPhoto,
    photographerForPhoto,
    apertureForPhoto,
    shutterForPhoto,
    isoForPhoto,
    focalLengthForPhoto,
    latitudeForPhoto,
    longitudeForPhoto,
    ...scanMetadata(scannerInfo, rawMetadata, scannerDefaults)
  };

  return { stagedOps, stagedTempArtifacts, photoData };
}

/**
 * Upload a single photo to an existing roll.
 * Used by POST /api/rolls/:rollId/photos endpoint.
 * 
 * @param {Object} params - Upload parameters
 * @param {number} params.rollId - Roll ID
 * @param {Object} params.file - Multer file object
 * @param {Object} params.options - Upload options (uploadType, caption, etc.)
 * @returns {Promise<Object>} - Created photo record
 */
async function uploadSinglePhoto({ rollId, file, options = {}, rawImport = null }) {
  const { uploadType, isNegative, caption, rating, camera, lens, photographer } = options;
  if (!/^\d+$/.test(String(rollId))) { await fs.promises.unlink(file.path).catch(() => {}); throw Object.assign(new Error('Invalid roll id'), { status: 400 }); }
  const rollMeta = await getAsync('SELECT id FROM rolls WHERE id = ?', [rollId]);
  if (!rollMeta) { await fs.promises.unlink(file.path).catch(() => {}); throw Object.assign(new Error('Roll not found'), { status: 404 }); }
  const rollFolder = path.join(rollsDir, String(rollId));
  await fs.promises.mkdir(rollFolder, { recursive: true });
  const stagingDir = await fs.promises.mkdtemp(path.join(rollFolder, '.photo-stage-'));
  const created = [];
  let committed = false;
  try {
    const capture = captureTimePatch(options) || {};
    const originalExt = path.extname(file.originalname || file.filename) || '.jpg';
    const raw = imageProcessor.isRawFile(file.originalname || file.filename);
    let processInput = file.path;
    let rawMetadata = null;
    let processingTimeMs;
    if (raw) {
      try {
        const start = Date.now();
        const decoded = await imageProcessor.decodeRawFile(file.path, rawImport?.decodeOptions);
        processInput = decoded.buffer;
        rawMetadata = decoded.metadata;
        processingTimeMs = Date.now() - start;
      } catch (err) {
        if (rawImport) throw err;
        console.error('[PhotoUpload] RAW decode failed, using original as fallback:', err.message);
      }
    }
    if (rawImport && !Buffer.isBuffer(processInput)) throw new Error('RAW decoder did not return an image');
    const scannerInfo = await scanExifService.extractScannerInfo(file.path);
    const original = path.join(stagingDir, 'original');
    const image = path.join(stagingDir, 'image.jpg');
    const thumb = path.join(stagingDir, 'thumb.jpg');
    const keepOriginal = !rawImport || rawImport.saveOriginal;
    const tiff = path.join(stagingDir, 'decoded.tiff');
    if (keepOriginal) await fs.promises.copyFile(file.path, original);
    if (rawImport) await fs.promises.writeFile(tiff, processInput);
    await imageProcessor.processToJpeg(processInput, image, { quality: 95, srgb: Boolean(rawImport) });
    await imageProcessor.generateThumbnail(image, thumb, { quality: 60 });
    const mode = uploadType || (isNegative === 'true' || isNegative === true ? 'negative' : 'positive');
    const negative = mode === 'negative' || mode === 'original';
    const dirs = ['originals', 'thumb', negative ? 'negative' : 'full', ...(negative ? ['negative/thumb'] : [])];
    await Promise.all(dirs.map(dir => fs.promises.mkdir(path.join(rollFolder, dir), { recursive: true })));
    const result = await withTransaction(async () => {
      const currentRoll = await getAsync('SELECT r.*, f.iso AS film_iso FROM rolls r LEFT JOIN films f ON f.id=r.filmId WHERE r.id=?', [rollId]);
      if (!currentRoll) throw Object.assign(new Error('Roll not found'), { status: 404 });
      validateRollDate(capture.date_taken, currentRoll);
      const PreparedStmt = require('../utils/prepared-statements');
      const maxRow = await PreparedStmt.getAsync('rolls.maxFrameNumber', [rollId]);
      const frameNumber = String((maxRow?.max_frame || 0) + 1).padStart(2, '0');
      const baseName = `${rollId}_${frameNumber}`;
      const finalName = `${baseName}.${rawImport ? 'tiff' : 'jpg'}`;
      const prefix = `rolls/${rollId}`;
      const fullRelPath = negative ? null : `${prefix}/full/${finalName}`;
      const positiveRelPath = rawImport ? `${prefix}/full/${baseName}.jpg` : fullRelPath;
      const originalRelPath = keepOriginal ? `${prefix}/originals/${baseName}_original${originalExt}` : fullRelPath;
      const negativeRelPath = negative ? `${prefix}/negative/${baseName}_neg.jpg` : null;
      const thumbRelPath = `${prefix}/thumb/${baseName}-thumb.jpg`;
      const negativeThumbRelPath = negative ? `${prefix}/negative/thumb/${baseName}-thumb.jpg` : null;
      const destinations = [
        ...(keepOriginal ? [[original, originalRelPath]] : []),
        ...(rawImport ? [[tiff, fullRelPath]] : []),
        [image, negativeRelPath || positiveRelPath], [thumb, thumbRelPath],
        ...(negative ? [[thumb, negativeThumbRelPath]] : []),
      ];
      const { uploadsDir } = require('../config/paths');
      for (const [src, relative] of destinations) {
        const destination = path.join(uploadsDir, relative);
        try {
          await fs.promises.link(src, destination);
          created.push(destination);
        } catch (err) {
          if (!['ENOTSUP', 'EOPNOTSUPP', 'EPERM', 'ENOSYS', 'EXDEV'].includes(err.code)) throw err;
          const reserved = await fs.promises.open(destination, 'wx');
          created.push(destination);
          await reserved.close();
          if (err.code === 'EXDEV' || (negative && relative === thumbRelPath)) {
            await fs.promises.copyFile(src, destination);
          } else {
            await fs.promises.rename(src, destination);
          }
        }
      }
      const finalCamera = camera || currentRoll.camera || null;
      const finalLens = lens || currentRoll.lens || null;
      const finalPhotographer = photographer || currentRoll.photographer || null;
      const scan = scanMetadata(scannerInfo, rawMetadata, currentRoll);
      const inserted = await runAsync(`INSERT INTO photos (
        roll_id, frame_number, filename, full_rel_path, thumb_rel_path, negative_rel_path,
        original_rel_path, positive_rel_path, positive_thumb_rel_path, negative_thumb_rel_path,
        is_negative_source, caption, taken_at, rating, camera, lens, photographer,
        source_make, source_model, source_software, source_lens,
        source_type, date_taken, time_taken, capture_offset, capture_subseconds, iso,
        scanner_equip_id, scan_resolution, scan_software, scan_date, scan_bit_depth
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'film',?,?,?,?,?,?,?,?,?,?)`, [
        rollId, frameNumber, finalName, fullRelPath, thumbRelPath, negativeRelPath,
        originalRelPath, positiveRelPath, negative ? null : thumbRelPath, negativeThumbRelPath,
        negative ? 1 : 0, caption, capture.taken_at, rating, camera || null, lens || null, photographer || null,
        scan.sourceMake, scan.sourceModel, scan.sourceSoftware, scan.sourceLens,
        capture.date_taken, capture.time_taken, capture.capture_offset, capture.capture_subseconds, currentRoll.film_iso,
        scan.scannerEquipId, scan.scanResolution, scan.scanSoftware, scan.scanDate, scan.scanBitDepth,
      ]);
      return { ok: true, id: inserted?.lastID, filename: finalName, fullRelPath, thumbRelPath, negativeRelPath, originalRelPath,
        ...(rawImport ? { metadata: rawMetadata, processingTimeMs } : {}),
        isNegativeSource: negative ? 1 : 0, camera: finalCamera, lens: finalLens, photographer: finalPhotographer, sourceMake: scan.sourceMake, sourceModel: scan.sourceModel };
    });
    committed = true;
    return result;
  } finally {
    if (!committed) await Promise.allSettled(created.map(name => fs.promises.unlink(name)));
    await fs.promises.rm(stagingDir, { recursive: true, force: true }).catch(err => console.warn('[PhotoUpload] staging cleanup failed:', err.message));
    await fs.promises.unlink(file.path).catch(() => {});
  }
}

/**
 * Group incoming files by base name for pair handling (main + thumb).
 * 
 * @param {Object[]} incoming - Array of file objects
 * @returns {Map} - Map of base name to { main, thumb } objects
 */
function groupFilesByBaseName(incoming) {
  const groups = new Map();
  
  for (const f of incoming) {
    const originalName = f.originalName || f.tmpName;
    const parsed = path.parse(originalName);
    let base = parsed.name;
    let type = 'main';

    if (base.toLowerCase().endsWith('_thumb') || base.toLowerCase().endsWith('-thumb')) {
      base = base.replace(/[-_]thumb$/i, '');
      type = 'thumb';
    }

    if (!groups.has(base)) {
      groups.set(base, { main: null, thumb: null });
    }
    if (groups.get(base)[type]) {
      throw Object.assign(new Error(`Ambiguous image names: ${groups.get(base)[type].originalName}, ${originalName}. Rename one and retry.`), { status: 400 });
    }
    groups.get(base)[type] = f;
  }

  return groups;
}

/**
 * Sort groups by original filename for consistent ordering.
 * 
 * @param {Map} groups - Groups from groupFilesByBaseName
 * @returns {Object[]} - Sorted array of group objects
 */
function sortGroups(groups) {
  return Array.from(groups.values()).sort((a, b) => {
    const nameA = (a.main || a.thumb).originalName;
    const nameB = (b.main || b.thumb).originalName;
    return nameA.localeCompare(nameB);
  });
}

module.exports = {
  // Core processing
  processFileForRoll,
  uploadSinglePhoto,
  
  // Helpers
  LocationCache,
  resolveFileMetadata,
  groupFilesByBaseName,
  sortGroups
};
