/**
 * Digital Develop Service
 *
 * Light color grading for digital photos. Reuses the FilmLab bottom-layer
 * pipeline (buildPipeline + renderBuffer) but with digital-appropriate defaults
 * (no inversion, no film curve).
 *
 * buildPipeline auto-decodes RAW via getImageInput, so this service works
 * for both RAW and JPEG originals without manual demosaic.
 *
 * @module server/services/digital-develop-service
 */

const path = require('path');
const os = require('os');
const fs = require('fs');
const crypto = require('crypto');
const fsp = require('fs').promises;
const sharp = require('sharp');

const db = require('../db');
const { uploadsDir } = require('../config/paths');
const { buildPipeline } = require('./filmlab-service');
const { readRenderPixels, sharpFromSrgb8 } = require('./render-16bit');
const { buildExifData, writeExifWithExiftool } = require('./exif-service');
const { getPhotoForExport } = require('./download-service');
const { renderBuffer, EXPORT_MAX_WIDTH, PREVIEW_MAX_WIDTH_SERVER } = require('../../packages/shared');
const { runAsync, getAsync, allAsync, withTransaction } = require('../utils/db-helpers');
const { normalizeUploadReference } = require('../utils/upload-reference');
const { isPathConfined, safeUnlink } = require('../utils/path-security');

sharp.cache(false);

// ── Photo query (LEFT JOIN — digital photos have no roll) ───────────────────

/**
 * Fetch a digital photo record (source_type='digital', not soft-deleted).
 * Uses LEFT JOIN on digital_sessions — no rolls JOIN.
 * @param {number} photoId
 * @returns {Promise<Object|null>}
 */
async function getDigitalPhotoRecord(photoId) {
  return getAsync(
    `SELECT p.*, ds.label AS session_label, ds.import_batch
     FROM photos p
     LEFT JOIN digital_sessions ds
       ON p.session_id = ds.id AND ds.deleted_at IS NULL
     WHERE p.id = ? AND p.source_type = 'digital' AND p.deleted_at IS NULL`,
    [photoId]
  );
}

/**
 * Resolve the absolute source path from a photo record.
 * Prefers original_rel_path (RAW or JPEG original), falls back to positive.
 * @param {Object} photo
 * @returns {string|null}
 */
function existingAsset(reference) {
  if (typeof reference !== 'string' || !reference) return null;
  const literal = reference.replace(/\\/g, '/').replace(/^\/?uploads\//, '');
  for (const rel of [literal, normalizeUploadReference(reference)]) {
    if (!rel) continue;
    const absolute = path.resolve(uploadsDir, rel);
    if (isPathConfined(uploadsDir, absolute) && fs.statSync(absolute, { throwIfNoEntry: false })?.isFile()) return absolute;
  }
  return null;
}

function developSource(photo) {
  if (photo.original_rel_path) return photo.original_rel_path;
  return existingAsset(photo.full_rel_path) ? photo.full_rel_path : photo.positive_rel_path;
}

function getSourcePath(photo) {
  return existingAsset(developSource(photo));
}

function sourceContext(photo) {
  if (!photo) throw Object.assign(new Error('Digital photo not found'), { status: 404 });
  const file = getSourcePath(photo);
  if (!file) throw Object.assign(new Error('Digital original is unavailable'), { status: 422 });
  const rel = path.relative(uploadsDir, file).split(path.sep).join('/');
  const stat = fs.statSync(file);
  const hash = values => crypto.createHash('sha256').update(JSON.stringify(values)).digest('hex');
  const sourceKey = hash([photo.id, rel, stat.size, stat.mtimeMs]);
  const revision = hash([sourceKey, photo.original_rel_path, photo.full_rel_path, photo.positive_rel_path,
    photo.thumb_rel_path, photo.positive_thumb_rel_path, photo.develop_params_json]);
  return { sourceKey, revision, sourceUrl: '/uploads/' + rel.split('/').map(encodeURIComponent).join('/') };
}

async function getEditingContext(id) {
  const photo = await getDigitalPhotoRecord(id);
  const context = sourceContext(photo);
  let params = null;
  try { params = JSON.parse(photo.develop_params_json); } catch { /* preserve readability of legacy recipes */ }
  return { ...context, params };
}

// ── Params normalization ────────────────────────────────────────────────────

const { normalizeParams, deserializeLut, jpegMetadataSegments } = require('../../packages/shared/digitalDevelop');

// ── Core render ─────────────────────────────────────────────────────────────

/**
 * Render a digital photo to a JPEG buffer.
 *
 * Uses buildPipeline (auto-decodes RAW) + renderBuffer (Float pipeline)
 * for CPU/GPU consistency.
 *
 * @param {Object} options
 * @param {number} options.photoId
 * @param {string|Object} [options.paramsJson] - Develop params
 * @param {number} [options.maxWidth] - Override max render width
 * @param {number} [options.quality=90] - JPEG quality
 * @returns {Promise<{buffer: Buffer, width: number, height: number}>}
 */
async function renderPhoto({ photoId, paramsJson, maxWidth, quality = 90, record }) {
  const photo = record || await getDigitalPhotoRecord(photoId);
  if (!photo) throw new Error(`Digital photo not found: ${photoId}`);

  const sourcePath = getSourcePath(photo);
  if (!sourcePath) throw new Error(`Source file not found for photo: ${photoId}`);

  const params = normalizeParams(paramsJson, photoId);

  const img = await buildPipeline(sourcePath, params, {
    maxWidth: maxWidth || PREVIEW_MAX_WIDTH_SERVER,
    cropRect: params.cropRect || null,
    toneAndCurvesInJs: true,
    skipColorOps: true,
    ignoreIcc: true,
    autoOrient: true,
  });

  const { data, info, is16bit } = await readRenderPixels(img);
  const { width, height, channels } = info;

  const { jpeg8 } = renderBuffer(data, {
    width,
    height,
    channels,
    is16bit,
    params,
  });

  const buffer = await sharpFromSrgb8(jpeg8, { width, height, channels: 3 })
    .jpeg({ quality })
    .toBuffer();

  return { buffer, width, height };
}

/**
 * Render a preview JPEG (lower resolution, quality 90).
 * @param {number} photoId
 * @param {string|Object} paramsJson
 * @returns {Promise<Buffer>}
 */
async function renderPreview(photoId, paramsJson) {
  const { buffer } = await renderPhoto({ photoId, paramsJson, quality: 90 });
  return buffer;
}

/**
 * Render at export resolution (quality 95) and return buffer.
 * @param {number} photoId
 * @param {string|Object} paramsJson
 * @returns {Promise<{buffer: Buffer, width: number, height: number}>}
 */
async function renderExport(photoId, paramsJson, record) {
  try {
    return await renderPhoto({ photoId, paramsJson, record, maxWidth: EXPORT_MAX_WIDTH, quality: 95 });
  } catch (e) {
    console.warn(`[DigitalDevelop] Export of photo ${photoId} at ${EXPORT_MAX_WIDTH}px failed (${e.message}); retrying at half resolution`);
    try {
      return await renderPhoto({ photoId, paramsJson, record, maxWidth: Math.floor(EXPORT_MAX_WIDTH / 2), quality: 95 });
    } catch (e2) {
      throw new Error(`Export failed at full resolution (${e.message}) and at half resolution (${e2.message})`);
    }
  }
}

const managedFile = /^digital\/(\d+)-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}-develop(?:-thumb)?\.jpg$/i;

function ownedFile(file, id) {
  const match = managedFile.exec(file || '');
  return match && match[1] === String(id);
}

async function retireDerivatives(photo) {
  const candidates = new Set([photo.positive_rel_path, photo.thumb_rel_path, photo.positive_thumb_rel_path, photo.full_rel_path]
    .filter(file => ownedFile(file, photo.id)));
  if (!candidates.size) return;
  try {
    await withTransaction(async () => {
      const references = await allAsync(`
        SELECT original_rel_path, positive_rel_path, full_rel_path, negative_rel_path, thumb_rel_path, positive_thumb_rel_path, negative_thumb_rel_path FROM photos
        UNION ALL SELECT coverPath, cover_photo, NULL, NULL, NULL, NULL, NULL FROM rolls
        UNION ALL SELECT thumbPath, thumbnail_url, NULL, NULL, NULL, NULL, NULL FROM films`);
      for (const row of references) {
        for (const value of Object.values(row)) {
          const normalized = normalizeUploadReference(value);
          if (normalized === undefined) return;
          if (normalized) candidates.delete(normalized.toLowerCase());
        }
      }
      for (const file of candidates) await safeUnlink(uploadsDir, file);
    });
  } catch (error) {
    console.warn('[DigitalDevelop] Deferred file cleanup:', error.message);
  }
}

async function publishDerivatives(photo, positiveBuffer, thumbBuffer, recipe) {
  const directory = path.join(uploadsDir, 'digital');
  if (!Number.isSafeInteger(photo.id) || !isPathConfined(uploadsDir, directory)) throw new Error('Invalid digital output directory');
  await fsp.mkdir(directory, { recursive: true });
  const base = 'digital/' + photo.id + '-' + crypto.randomUUID() + '-develop';
  const positive = positiveBuffer ? base + '.jpg' : photo.positive_rel_path;
  const thumb = base + '-thumb.jpg';
  const created = [];
  async function write(file, data) {
    const handle = await fsp.open(path.join(uploadsDir, file), 'wx');
    created.push(file);
    try {
      if (typeof data === 'string') {
        // The multipart input is already on disk. Streaming keeps NAS memory bounded.
        for await (const chunk of fs.createReadStream(data)) await handle.writeFile(chunk);
      } else {
        await handle.writeFile(data);
      }
      await handle.sync();
    } finally { await handle.close(); }
  }
  try {
    if (positiveBuffer) await write(positive, positiveBuffer);
    await write(thumb, thumbBuffer);
    if (process.platform !== 'win32') {
      const dir = await fsp.open(directory, 'r');
      try { await dir.sync(); } finally { await dir.close(); }
    }
    let full = photo.full_rel_path;
    if (!photo.original_rel_path) full = developSource(photo);
    else if (!full || normalizeUploadReference(full) === normalizeUploadReference(photo.positive_rel_path)) full = positive;
    const update = await runAsync(`UPDATE photos SET positive_rel_path=?, thumb_rel_path=?, positive_thumb_rel_path=?,
        full_rel_path=?, develop_params_json=?, updated_at=CURRENT_TIMESTAMP
      WHERE id=? AND source_type='digital' AND deleted_at IS NULL
        AND original_rel_path IS ? AND full_rel_path IS ? AND positive_rel_path IS ?
        AND thumb_rel_path IS ? AND positive_thumb_rel_path IS ? AND develop_params_json IS ?`,
      [positive, thumb, thumb, full, recipe, photo.id, photo.original_rel_path, photo.full_rel_path,
        photo.positive_rel_path, photo.thumb_rel_path, photo.positive_thumb_rel_path, photo.develop_params_json]);
    if (update.changes !== 1) throw Object.assign(new Error('Photo changed during development. Refresh and retry.'), { status: 409 });
  } catch (error) {
    for (const file of created) await safeUnlink(uploadsDir, file);
    throw error;
  }
  await retireDerivatives(photo);
  return { photoId: photo.id, positivePath: positive, thumbPath: thumb };
}

function thumbnail(input) {
  return sharp(input).resize({ width: 400, fit: 'inside', withoutEnlargement: true })
    .withIccProfile('srgb').jpeg({ quality: 80 }).toBuffer();
}

function savedResult(photo, recipe) {
  if (photo?.develop_params_json === recipe && ownedFile(photo.positive_rel_path, photo.id)
      && ownedFile(photo.thumb_rel_path, photo.id) && existingAsset(photo.positive_rel_path) && existingAsset(photo.thumb_rel_path)) {
    return { photoId: photo.id, positivePath: photo.positive_rel_path, thumbPath: photo.thumb_rel_path };
  }
  return null;
}

function serializeRecipe(paramsJson) {
  const params = typeof paramsJson === 'string' ? JSON.parse(paramsJson) : paramsJson ?? {};
  if (!params || typeof params !== 'object' || Array.isArray(params)) throw new Error('Expected a development parameter object');
  return JSON.stringify(params);
}

function staleEdit() {
  return Object.assign(new Error('Photo changed during development. Reopen the photo and retry.'), { status: 409 });
}

async function save(photoId, paramsJson, expected, rendered) {
  const photo = await getDigitalPhotoRecord(photoId);
  if (!photo) throw Object.assign(new Error(`Digital photo not found: ${photoId}`), { status: 404 });
  const recipe = serializeRecipe(paramsJson);
  const context = expected && sourceContext(photo);
  if (expected && expected.sourceKey !== context.sourceKey) throw staleEdit();
  const current = savedResult(photo, recipe);
  if (current) return current;
  if (expected && expected.revision !== context.revision) throw staleEdit();
  const positive = rendered?.positive || (await renderExport(photoId, paramsJson, photo)).buffer;
  const thumb = rendered?.thumb || await thumbnail(positive);
  try {
    return await publishDerivatives(photo, positive, thumb, recipe);
  } catch (error) {
    if (error.status === 409) {
      const latest = await getDigitalPhotoRecord(photoId);
      if (expected && (!latest || sourceContext(latest).sourceKey !== expected.sourceKey)) throw staleEdit();
      const completed = savedResult(latest, recipe);
      if (completed) return completed;
    }
    throw error;
  }
}

async function rebuildImportedDerivatives(photo, rawOriginal) {
  if (photo.develop_params_json != null) return false;
  const original = existingAsset(photo.original_rel_path);
  if (original && !rawOriginal) {
    const pipeline = sharp(original, { limitInputPixels: false }).rotate();
    const positive = await pipeline.clone().jpeg({ quality: 92 }).toBuffer();
    const thumb = await pipeline.resize({ width: 400, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 80 }).toBuffer();
    await publishDerivatives(photo, positive, thumb, null);
    return true;
  }
  const positive = existingAsset(photo.positive_rel_path);
  if (!positive) return false;
  await publishDerivatives(photo, null, await thumbnail(positive), null);
  return true;
}

// ── Read params ─────────────────────────────────────────────────────────────

/**
 * Read saved develop_params_json for a photo.
 * @param {number} photoId
 * @returns {Promise<Object|null>}
 */
async function getParams(photoId) {
  const row = await getAsync(
    'SELECT develop_params_json FROM photos WHERE id = ? AND source_type = \'digital\'',
    [photoId]
  );
  if (!row) return null;
  if (!row.develop_params_json) return null;
  try {
    return JSON.parse(row.develop_params_json);
  } catch (_) {
    return null;
  }
}

// ── EXIF attachment for exports ─────────────────────────────────────────────

/**
 * Attach the photo's EXIF metadata to a rendered JPEG buffer.
 *
 * Mirrors download-service.prepareDownload: writes the buffer to a temp file,
 * builds EXIF from the photo record (with equipment/film JOINs), writes it via
 * exiftool-vendored alongside the photo's tag keywords, then reads the file
 * back into a Buffer and removes the temp file.
 *
 * Failure-tolerant: on ANY error (photo missing, exiftool unavailable, write
 * failure, read failure) logs a warning and returns the original buffer —
 * export must never fail because of metadata.
 *
 * @param {Buffer} buffer - rendered JPEG bytes (from renderExport)
 * @param {number} photoId
 * @returns {Promise<Buffer>}
 */
async function attachExifToJpegBuffer(buffer, photoId) {
  const tempDir = path.join(os.tmpdir(), 'filmgallery-export');
  const tempPath = path.join(tempDir, `photo_${photoId}_${Date.now()}_${crypto.randomBytes(4).toString('hex')}.jpg`);
  try {
    await fsp.mkdir(tempDir, { recursive: true });
    await fsp.writeFile(tempPath, buffer);

    const photo = await getPhotoForExport(photoId);
    if (!photo) {
      console.warn(`[DigitalDevelop] EXIF attach skipped — photo ${photoId} not found`);
      return buffer;
    }

    const exifData = buildExifData(photo, null, {});

    const tags = await new Promise((resolve) => {
      db.all(
        'SELECT t.name FROM photo_tags pt JOIN tags t ON t.id = pt.tag_id WHERE pt.photo_id = ?',
        [photoId],
        (err, rows) => {
          if (err) resolve([]);
          else resolve(rows ? rows.map((r) => r.name) : []);
        }
      );
    });

    await writeExifWithExiftool(tempPath, exifData, { keywords: tags });

    return await fsp.readFile(tempPath);
  } catch (e) {
    console.warn(`[DigitalDevelop] EXIF attach failed for photo ${photoId}:`, e.message);
    return buffer;
  } finally {
    try {
      await fsp.unlink(tempPath);
    } catch (_) {
      // best-effort — temp file may not exist if write failed
    }
  }
}

let metadataCarrier;
async function exportMetadataSegments(photoId) {
  metadataCarrier ||= await sharp({ create: { width: 1, height: 1, channels: 3, background: '#000000' } }).jpeg().toBuffer();
  const jpeg = await attachExifToJpegBuffer(metadataCarrier, photoId);
  return Buffer.concat(jpegMetadataSegments(jpeg));
}

module.exports = {
  renderPhoto,
  renderPreview,
  renderExport,
  save,
  rebuildImportedDerivatives,
  getParams,
  getDigitalPhotoRecord,
  getEditingContext,
  getSourcePath,
  normalizeParams,
  deserializeLut,
  attachExifToJpegBuffer,
  exportMetadataSegments,
};
