/**
 * Digital Import Service
 *
 * Two-phase import:
 *   preview(files)  — EXIF parse (exiftool-vendored) + sha256 hash + dedup +
 *                      RAW-readability probe. No files written.
 *   execute(body)   — atomic import: create digital_sessions → per-file
 *                      (demosaic RAW or read JPEG → generate display + thumb →
 *                      stage → publish → INSERT photo → UPDATE paths) →
 *                      optional album join → update session.file_count.
 *
 * EXIF is parsed via exiftool-vendored (already a server dependency) rather
 * than exifr (not installable in this environment — no registry access).
 *
 * Reuses:
 *   - raw-decoder (libraw) for RAW demosaic → Buffer
 *   - sharp for display JPEG + thumbnail generation
 *   - digital-file-service for path computation + atomic staging/publish
 *   - roll-file-service primitives (publishStagedOperations etc.)
 *
 * @module server/services/digital-import-service
 */

const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const fsp = require('fs').promises;
const sharp = require('sharp');
const { isComputeEnabled } = require('../../packages/shared/serverCapabilities');

const { runAsync, getAsync, withTransaction } = require('../utils/db-helpers');
const { parseStamp } = require('../utils/capture-time');
const PreparedStmt = require('../utils/prepared-statements');
const { localTmpDir } = require('../config/paths');
const rawDecoder = require('./raw-decoder');
const digitalFileService = require('./digital-file-service');
const previewKey = crypto.randomBytes(32);

sharp.cache(false);

// ── EXIF (exiftool-vendored, lazy-loaded) ───────────────────────────────────

let _exiftool = null;
function getExiftool() {
  if (_exiftool === null) {
    try {
      _exiftool = require('exiftool-vendored').exiftool;
    } catch (e) {
      console.warn('[DigitalImport] exiftool-vendored not available, EXIF parsing disabled:', e.message);
      _exiftool = false;
    }
  }
  return _exiftool || null;
}

function shutterSecondsToString(sec) {
  const reciprocal = Math.round(1 / sec);
  return sec < 1 && Number.isSafeInteger(reciprocal) && 1 / reciprocal === sec
    ? `1/${reciprocal}` : String(sec);
}

function normalizeShutterSpeed(value) {
  if (value == null) return null;
  if (typeof value === 'number') {
    return Number.isFinite(value) && value > 0 ? shutterSecondsToString(value) : null;
  }
  const s = String(value).trim();
  if (!s) return null;
  const frac = s.match(/^(\d+)\s*\/\s*(\d+(?:\.\d+)?)$/);
  if (frac) {
    const num = Number(frac[1]);
    const den = Number(frac[2]);
    return num > 0 && den > 0 ? `${num}/${den}` : null;
  }
  const sec = Number(s);
  return Number.isFinite(sec) && sec > 0 ? shutterSecondsToString(sec) : null;
}

function readCaptureTime(tags) {
  const value = tags.SubSecDateTimeOriginal ?? tags.DateTimeOriginal;
  if (!value) return {};
  let raw = value.rawValue ?? value;
  if (raw instanceof Date && Number.isFinite(raw.getTime())) raw = raw.toISOString();
  if (typeof raw === 'object' && raw.year && raw.month && raw.day) {
    const pad = n => String(n).padStart(2, '0');
    const date = `${raw.year}-${pad(raw.month)}-${pad(raw.day)}`;
    const time = [raw.hour, raw.minute, raw.second].filter(n => n != null).map(pad).join(':');
    raw = time ? `${date} ${time}` : date;
  }
  const normalizeOffset = text => text.replace(/([+-]\d{2})(\d{2})$/, '$1:$2').replace(/z$/, 'Z');
  const normalized = normalizeOffset(String(raw).trim().replace(/^(\d{4}):(\d{2}):(\d{2})/, '$1-$2-$3'));
  const stamp = parseStamp(normalized);
  if (!stamp) return {};
  const result = { dateTimeOriginal: stamp.date };
  if (!stamp.time) return result;
  const hasSeconds = /[T ]\d{2}:\d{2}:\d{2}/.test(normalized);
  result.dateTimeOriginal += ' ' + (hasSeconds ? stamp.time : stamp.time.slice(0, 5));
  const digits = stamp.subseconds ?? tags.SubSecTimeOriginal;
  if (hasSeconds && digits != null && /^\d+$/.test(String(digits))) result.captureSubseconds = String(digits);
  const offset = tags.OffsetTimeOriginal == null ? stamp.offset :
    parseStamp(stamp.date + 'T' + stamp.time + normalizeOffset(String(tags.OffsetTimeOriginal).trim()))?.offset;
  if (offset) result.captureOffset = offset;
  return result;
}

function extractExifFields(tags) {
  if (!tags) return null;
  const out = readCaptureTime(tags);
  if (tags.Make) out.make = String(tags.Make).trim();
  if (tags.Model) out.model = String(tags.Model).trim();
  if (tags.LensModel) out.lensModel = String(tags.LensModel).trim();
  if (tags.Software) out.software = String(tags.Software).trim();
  if (tags.FocalLength != null) out.focalLength = Number(tags.FocalLength);
  if (tags.FNumber != null) out.fNumber = Number(tags.FNumber);
  if (tags.ExposureTime != null) {
    const shutter = normalizeShutterSpeed(tags.ExposureTime);
    if (shutter) out.exposureTime = shutter;
  }
  if (tags.ISO != null) out.iso = Number(tags.ISO);
  if (tags.GPSLatitude != null) out.gpsLatitude = Number(tags.GPSLatitude);
  if (tags.GPSLongitude != null) out.gpsLongitude = Number(tags.GPSLongitude);
  if (tags.GPSAltitude != null) {
    const altitude = Number(tags.GPSAltitude);
    out.altitude = Number(tags.GPSAltitudeRef) === 1 ? -Math.abs(altitude) : altitude;
  }
  if (tags.ImageWidth != null) out.width = Number(tags.ImageWidth);
  if (tags.ImageHeight != null) out.height = Number(tags.ImageHeight);
  if (tags.Orientation != null) out.orientation = Number(tags.Orientation);
  if (tags.WhiteBalance != null) out.whiteBalance = String(tags.WhiteBalance);
  const colorSpace = tags.ColorSpace ?? tags.ColorSpaceData;
  if (colorSpace != null) out.colorSpace = String(colorSpace);
  const text = value => typeof value === 'string' && value.trim() ? value : null;
  const localized = value => text(value) || text(value?.['x-default']);
  const creator = Array.isArray(tags.Creator) ? tags.Creator.filter(text).join('; ') : text(tags.Creator);
  const photographer = text(tags.Artist) || creator || text(tags['By-line']);
  const rights = text(tags.Copyright) || localized(tags.Rights) || text(tags.CopyrightNotice);
  const caption = text(tags.ImageDescription) || localized(tags.Description) || text(tags['Caption-Abstract']);
  if (photographer) out.photographer = photographer;
  if (rights) out.copyright = rights;
  if (caption) out.caption = caption;
  if (typeof tags.UserComment === 'string') out.notes = tags.UserComment;
  if (tags.Flash != null && /^\d+$/.test(String(tags.Flash)) && Number(tags.Flash) <= 65535) {
    out.flashState = Number(tags.Flash);
  }
  return out;
}

/**
 * Parse EXIF from a file path, returning null on any failure.
 * @param {string} filePath
 * @returns {Promise<Object|null>}
 */
async function safeParseExif(filePath) {
  const et = getExiftool();
  if (!et) return null;
  try {
    const tags = await et.read(filePath, {
      numericTags: ['GPSLatitude', 'GPSLongitude', 'GPSAltitude', 'GPSAltitudeRef', 'Orientation', 'Flash'],
      ignoreZeroZeroLatLon: false,
    });
    return extractExifFields(tags);
  } catch (e) {
    return null;
  }
}

// ── Hash ────────────────────────────────────────────────────────────────────

/**
 * Compute sha256 of a file via stream.
 * @param {string} filePath
 * @returns {Promise<string>}
 */
function computeFileHash(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

// ── Summary ─────────────────────────────────────────────────────────────────

/**
 * Build an EXIF summary across a set of items.
 * @param {Array} items - non-duplicate items with .exif
 * @returns {Object}
 */
function summarizeExif(items) {
  const withExif = items.filter((i) => i.exif);
  const dates = withExif
    .map((i) => i.exif.dateTimeOriginal)
    .filter(Boolean)
    .sort();
  const cameras = {};
  for (const i of withExif) {
    const key = [i.exif.make, i.exif.model].filter(Boolean).join(' ') || 'Unknown';
    cameras[key] = (cameras[key] || 0) + 1;
  }
  const hasGps = withExif.some((i) => i.exif.gpsLatitude != null);
  return {
    dateRange: dates.length ? { start: dates[0], end: dates[dates.length - 1] } : null,
    cameras: Object.entries(cameras)
      .sort((a, b) => b[1] - a[1])
      .map(([name, count]) => ({ name, count })),
    hasGps,
  };
}

// ── Preview ─────────────────────────────────────────────────────────────────

const TMP_MAX_AGE_MS = 60 * 60 * 1000;
const activeTmpFiles = new Map();
function temporaryPaths(items) {
  const paths = new Map();
  for (const item of items) {
    const file = item?.file?.path || item?.path;
    if (file) paths.set(path.resolve(file), file);
  }
  return paths;
}

function retainTmpFiles(items) {
  for (const key of temporaryPaths(items).keys()) {
    activeTmpFiles.set(key, (activeTmpFiles.get(key) || 0) + 1);
  }
}

function releaseTmpFiles(items) {
  const released = [];
  for (const [key, file] of temporaryPaths(items)) {
    const count = activeTmpFiles.get(key);
    if (count === 1) {
      activeTmpFiles.delete(key);
      released.push(file);
    } else if (count > 1) {
      activeTmpFiles.set(key, count - 1);
    }
  }
  return released;
}

function signJpegPreview(item) {
  return crypto.createHmac('sha256', previewKey)
    .update(JSON.stringify([item.file.path, item.file.originalname, item.hash]))
    .digest('hex');
}

function isAcceptedPreview(item) {
  if (!item?.file || typeof item.previewSignature !== 'string' || (!isComputeEnabled() && item.isRaw !== false)) return false;
  const signature = Buffer.from(item.previewSignature, 'hex');
  const expected = Buffer.from(signJpegPreview(item), 'hex');
  return signature.length === expected.length && crypto.timingSafeEqual(signature, expected);
}

async function requireJpeg(file) {
  if (/\.jpe?g$/i.test(file.originalname)) {
    try {
      if ((await sharp(file.path).metadata()).format === 'jpeg') return;
    } catch (err) {
      if (err.code) throw err;
    }
  }
  throw Object.assign(new Error('This server accepts JPEG photos (.jpg or .jpeg) only.'), {
    status: 415, code: 'JPEG_REQUIRED',
  });
}

/**
 * Best-effort sweep of stale multer tmp uploads (older than 1 hour).
 * Preview uploads persist if the user never executes; this reclaims them.
 * @returns {Promise<void>}
 */
async function sweepStaleTmpFiles() {
  try {
    const entries = await fsp.readdir(localTmpDir);
    const cutoff = Date.now() - TMP_MAX_AGE_MS;
    for (const name of entries) {
      if (!/^digital-preview-\d+-[0-9a-f-]{36}(?:\.[^/\\]*)?$/i.test(name)) continue;
      try {
        const abs = path.join(localTmpDir, name);
        const st = await fsp.lstat(abs);
        if (st.isFile() && st.mtimeMs < cutoff && !activeTmpFiles.has(path.resolve(abs))) {
          await fsp.unlink(abs);
        }
      } catch (_) {
        // best-effort per-file
      }
    }
  } catch (e) {
    console.warn('[DigitalImport] tmp sweep failed:', e.message);
  }
}

const sweepTimer = setInterval(() => { void sweepStaleTmpFiles(); }, TMP_MAX_AGE_MS);
sweepTimer.unref();

async function preview(files) {
  retainTmpFiles(files);
  try { return await previewInner(files); } finally { releaseTmpFiles(files); }
}

/**
 * Preview a batch of uploaded files: hash, dedup, EXIF, RAW probe.
 * Does NOT write any files.
 *
 * @param {Array<{path: string, originalname: string, size: number}>} files
 * @returns {Promise<Object>}
 */
async function previewInner(files) {
  // Fire-and-forget: reclaim tmp uploads abandoned by previous previews
  sweepStaleTmpFiles().catch((e) => console.warn('[DigitalImport] tmp sweep failed:', e.message));

  const items = [];
  const jpegOnly = !isComputeEnabled();
  const decoderAvailable = !jpegOnly && await rawDecoder.isAvailable();

  for (const f of files) {
    if (jpegOnly) await requireJpeg(f);
    const hash = await computeFileHash(f.path);
    const existing = await PreparedStmt.getAsync('photos.checkHash', [hash]);
    const exif = await safeParseExif(f.path);
    const isRaw = digitalFileService.isRawFilename(f.originalname);
    const item = {
      file: { path: f.path, originalname: f.originalname, size: f.size },
      hash,
      duplicate: !!existing,
      existingId: existing ? existing.id : null,
      isRaw,
      rawSupported: isRaw ? decoderAvailable : null,
      exif,
    };
    item.previewSignature = signJpegPreview(item);
    items.push(item);
  }

  return {
    total: items.length,
    duplicates: items.filter((i) => i.duplicate).length,
    raws: items.filter((i) => i.isRaw).length,
    rawUnsupported: items.filter((i) => i.isRaw && !i.rawSupported).length,
    jpeg: items.filter((i) => !i.isRaw).length,
    items,
    exif_summary: summarizeExif(items.filter((i) => !i.duplicate)),
  };
}

// ── Execute ─────────────────────────────────────────────────────────────────

/**
 * Process a single file into a photo row + published files.
 *
 * @param {Object} item - item from preview
 * @param {number} sessionId
 * @returns {Promise<{id: number, relPaths: {originalRelPath: string, positiveRelPath: string, thumbRelPath: string}}>}
 */
async function processOne(item, sessionId) {
  const exif = item.exif || {};
  const shard = digitalFileService.computeShardPath(exif.dateTimeOriginal);
  await digitalFileService.ensureDigitalDirs(shard);

  // Decode source into a displayable buffer
  let sourceBuf;
  if (item.isRaw) {
    sourceBuf = await rawDecoder.decode(item.file.path, { outputFormat: 'tiff', halfSize: false });
  } else {
    sourceBuf = await fsp.readFile(item.file.path);
  }

  let fileSize = null;
  try { fileSize = fs.statSync(item.file.path).size; } catch (_) { fileSize = null; }

  const dtOriginal = exif.dateTimeOriginal || null;
  const dateTaken = dtOriginal ? dtOriginal.slice(0, 10) : null;
  const timeTaken = dtOriginal?.slice(11, 19) || null;

  // Paths are unique before a photo row exists, allowing all expensive file
  // work to happen without holding SQLite's writer lock.
  const originalExt = digitalFileService.extOf(item.file.originalname);
  const relPaths = digitalFileService.computeDigitalRelPaths(crypto.randomUUID(), originalExt, shard);
  const displayAbs = digitalFileService.toUploadAbsPath(relPaths.positiveRelPath);
  const thumbAbs = digitalFileService.toUploadAbsPath(relPaths.thumbRelPath);
  const originalAbs = digitalFileService.toUploadAbsPath(relPaths.originalRelPath);

  const created = [];
  async function writeNew(abs, data) {
    const handle = await fsp.open(abs, 'wx');
    const record = { path: abs, identity: null };
    created.push(record);
    try { await handle.writeFile(data); } finally {
      try { const stat = await handle.stat({ bigint: true }); record.identity = [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].map(String).join(':'); }
      finally { await handle.close(); }
    }
  }
  try {
    await fsp.mkdir(path.dirname(displayAbs), { recursive: true });
    await fsp.mkdir(path.dirname(thumbAbs), { recursive: true });

    const oriented = sharp(sourceBuf).rotate();
    if (item.isRaw && exif.orientation) {
      const deg = { 3: 180, 6: 90, 8: 270 }[exif.orientation];
      if (deg) oriented.rotate(deg);
    }

    await writeNew(displayAbs, await oriented.clone().jpeg({ quality: 92 }).toBuffer());

    await writeNew(thumbAbs, await oriented.clone()
      .resize({ width: 400, fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 80 }).toBuffer());

    await fsp.mkdir(path.dirname(originalAbs), { recursive: true });
    await writeNew(originalAbs, item.isRaw ? await fsp.readFile(item.file.path) : sourceBuf);

    return await withTransaction(async () => {
      const ins = await runAsync(
        `INSERT INTO photos (
           source_type, session_id, content_hash, filename, original_filename,
           date_taken, time_taken, focal_length, aperture, shutter_speed, iso,
           white_balance, color_space, latitude, longitude, altitude,
           camera, lens, source_make, source_model, source_software, source_lens,
           width, height, file_size, caption, notes, photographer, copyright, flash_state, capture_offset, capture_subseconds, source_artist,
           original_rel_path, positive_rel_path, thumb_rel_path
         ) VALUES ('digital', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          sessionId,
          item.hash,
          item.file.originalname,
          item.file.originalname,
          dateTaken,
          timeTaken,
          exif.focalLength || null,
          exif.fNumber || null,
          exif.exposureTime || null,
          exif.iso || null,
          exif.whiteBalance || null,
          exif.colorSpace || null,
          exif.gpsLatitude ?? null,
          exif.gpsLongitude ?? null,
          exif.altitude ?? null,
          [exif.make, exif.model].filter(Boolean).join(' ') || null,
          exif.lensModel || null,
          exif.make || null,
          exif.model || null,
          exif.software || null,
          exif.lensModel || null,
          exif.width || null,
          exif.height || null,
          fileSize,
          exif.caption || null,
          exif.notes || null,
          exif.photographer || null,
          exif.copyright || null,
          exif.flashState ?? null,
          exif.captureOffset || null,
          exif.captureSubseconds ?? null,
          exif.photographer || null,
          relPaths.originalRelPath, relPaths.positiveRelPath, relPaths.thumbRelPath,
        ]
      );
      await runAsync('UPDATE digital_sessions SET file_count = file_count + 1 WHERE id = ?', [sessionId]);
      return { id: ins.lastID, relPaths };
    });
  } catch (e) {
    // Remove only files this attempt created and that have not been replaced.
    for (const record of created) {
      if (record.identity) {
        try {
          const stat = await fsp.lstat(record.path, { bigint: true });
          const current = [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].map(String).join(':');
          if (current === record.identity) await fsp.unlink(record.path);
        } catch (_) {
          // best-effort — file may not exist or already be gone
        }
      }
    }
    throw e;
  }

}

/**
 * Atomically execute an import batch.
 *
 * @param {Object} body
 * @param {Array} body.items - items from preview
 * @param {string} [body.session_title]
 * @param {number} [body.album_id]
 * @param {string} jobId
 * @param {Object} jobRegistry - import-job-registry
 * @returns {Promise<void>}
 */
async function execute(body, jobId, jobRegistry) {
  const items = body.items || [];
  retainTmpFiles(items);
  try {
    return await executeInner(body, jobId, jobRegistry);
  } finally {
    // Release synchronously so concurrent finishers agree which one owns cleanup.
    const released = releaseTmpFiles(items);
    await Promise.allSettled(released.map(file => fsp.unlink(file)));
  }
}

async function executeInner(body, jobId, jobRegistry) {
  const { items = [], session_title, album_id } = body;
  const importBatchId = crypto.randomUUID();
  const jobStore = require('./digital-import-job-store');

  jobRegistry.start(jobId, items.length);

  // Pre-flight: verify uploaded temp files still exist. They can be swept by
  // the 1-hour stale-tmp cleanup, an OS tmp cleaner, or a process restart
  // between preview and execute — which would otherwise surface as a silent
  // per-file ENOENT storm in the loop below.
  const processable = items.filter((i) => !i.duplicate);
  if (processable.length > 0) {
    const missing = [];
    for (const it of processable) {
      try {
        await fsp.access(it.file.path);
      } catch (e) {
        if (e?.code !== 'ENOENT') {
          console.warn(`[DigitalImport] temp file check failed for ${it.file.originalname}: ${e.message}`);
        }
        missing.push(it.file.originalname);
      }
    }
    if (missing.length === processable.length) {
      console.error(
        `[DigitalImport] Job ${jobId} aborted: all ${missing.length} temp file(s) missing before execute.`,
      );
      jobRegistry.fail(
        jobId,
        `Uploaded temp files expired before import (${missing.join(', ')}) — please re-import your photos.`,
      );
      return;
    }
  }

  // 1. Create session
  const firstDate = items.find((i) => i.exif?.dateTimeOriginal)?.exif.dateTimeOriginal || null;
  const sessionResult = await withTransaction(async () => {
    const result = await runAsync(
    `INSERT INTO digital_sessions (import_batch, session_date, label, file_count)
     VALUES (?, ?, ?, ?)`,
    [importBatchId, firstDate, session_title || null, 0]
    );
    await jobStore.setSession(jobId, result.lastID);
    return result;
  });
  const sessionId = sessionResult.lastID;

  const photoRows = [];

  async function cancelAndCleanup() {
    // Completed photos were already published and may now be referenced or
    // edited by another client. Cancellation stops future work, preserving them.
    if (photoRows.length) {
      await runAsync('UPDATE digital_sessions SET file_count = ? WHERE id = ?', [photoRows.length, sessionId]);
    } else {
      await runAsync('UPDATE digital_sessions SET deleted_at = CURRENT_TIMESTAMP WHERE id = ? AND deleted_at IS NULL', [sessionId]);
    }
    jobRegistry.markCancelled(jobId, { sessionId, imported: photoRows.length });
  }

  // 2. Per-file processing
  for (let i = 0; i < items.length; i++) {
    if (jobRegistry.isCancelled(jobId) || await jobStore.isCancelRequested(jobId)) {
      await cancelAndCleanup();
      return;
    }
    const it = items[i];
    if (it.duplicate) {
      jobRegistry.tick(jobId, it.file.originalname);
      continue;
    }
    try {
      const row = await processOne(it, sessionId);
      photoRows.push(row);
      jobRegistry.tick(jobId, it.file.originalname);
    } catch (e) {
      console.error(
        `[DigitalImport] Failed to import ${it.file.originalname}:`,
        e.message,
      );
      jobRegistry.recordError(jobId, it.file.originalname, e.message);
    }
  }

  // The registry transition is synchronous: after this point cancellation is
  // refused, so album membership and session completion cannot race rollback.
  if (jobRegistry.isCancelled(jobId) || await jobStore.isCancelRequested(jobId) || (jobRegistry.beginCommit && !jobRegistry.beginCommit(jobId)) || !(await jobStore.beginCommit(jobId))) {
    await cancelAndCleanup();
    return;
  }

  // 3. Update session actual count (excluding skipped duplicates)
  await runAsync('UPDATE digital_sessions SET file_count = ? WHERE id = ?', [
    photoRows.length,
    sessionId,
  ]);

  // 4. Optional album join (batched in a transaction)
  if (album_id && photoRows.length) {
    try {
      await withTransaction(async () => {
      for (const r of photoRows) {
        await runAsync('INSERT OR IGNORE INTO album_photos (album_id, photo_id) VALUES (?, ?)', [
          album_id,
          r.id,
        ]);
      }
      });
    } catch (e) {
      jobRegistry.recordError(jobId, 'album-join', e.message);
    }
  }

  // 5. If nothing was imported and at least one file failed, fail the job
  //    loudly so the client surfaces the error instead of navigating away
  //    to an empty library.
  if (photoRows.length === 0) {
    const job = jobRegistry.get(jobId);
    const failedCount = job?.failed || 0;
    if (failedCount > 0) {
      const firstErr = job?.errors?.[0];
      const firstMsg = firstErr?.error || 'Unknown error';
      console.error(
        `[DigitalImport] Job ${jobId} failed: 0 of ${items.length} photo(s) imported (${failedCount} error(s)).`,
      );
      jobRegistry.fail(
        jobId,
        `No photos imported — ${failedCount} file${failedCount === 1 ? '' : 's'} failed. First error: ${firstMsg}`,
      );
      return;
    }
  }

  jobRegistry.complete(jobId, { sessionId, imported: photoRows.length });
}

module.exports = { preview, execute, isAcceptedPreview, safeParseExif, computeFileHash };
