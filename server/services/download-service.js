/**
 * 下载服务 - 统一的文件下载逻辑
 * 
 * @module download-service
 * @description 供单张下载和批量下载共用的下载服务，与 ImageViewer 共享
 */

const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const db = require('../db');
const { filmRecordColumns, filmItemJoin } = require('./film/roll-film-record');
const { METADATA_COLUMNS, METADATA_JOINS } = require('../utils/photo-metadata-sql');
const { uploadsDir } = require('../config/paths');
const { getMimeType } = require('../utils/mime-types');
const { buildExifData, writeExifWithExiftool } = require('./exif-service');
const { isPathConfined, isPathAllowed } = require('../utils/path-security');

async function hashFile(file) {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

function validateCheckpoint(outputDir, jobId, photoId, checkpoint) {
  const prefix = `.filmgallery-${jobId}-${photoId}`;
  const stageName = path.basename(checkpoint.stagePath || '');
  const validName = stageName === `${prefix}.tmp` || new RegExp(`^${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-[a-f0-9]{32}\\.tmp$`).test(stageName);
  if (!validName || path.dirname(path.resolve(checkpoint.stagePath || '')) !== path.resolve(outputDir) ||
      !isPathConfined(outputDir, checkpoint.stagePath) || !isPathConfined(outputDir, checkpoint.outputPath) ||
      (checkpoint.building && (checkpoint.building !== `${checkpoint.stagePath}.building${path.extname(checkpoint.outputPath)}` || !isPathConfined(outputDir, checkpoint.building)))) {
    throw new Error('Invalid download checkpoint path');
  }
}

function sameFile(a, b) {
  try {
    const left = fs.lstatSync(a), right = fs.lstatSync(b);
    return left.isFile() && right.isFile() && !!left.ino && !!right.ino && left.dev === right.dev && left.ino === right.ino;
  } catch (e) { if (e.code === 'ENOENT') return false; throw e; }
}
function removeBuildingStage(outputDir, jobId, photoId, checkpoint) {
  validateCheckpoint(outputDir, jobId, photoId, checkpoint);
  if (!isPathAllowed(outputDir) || checkpoint.phase !== 'building' || !checkpoint.buildingIno) return;
  for (const file of [checkpoint.building, checkpoint.stagePath]) {
    if (!file) continue;
    try {
      const stat = fs.lstatSync(file);
      if (stat.isFile() && stat.dev === checkpoint.buildingDev && stat.ino === checkpoint.buildingIno) fs.unlinkSync(file);
    } catch (e) { if (e.code !== 'ENOENT') throw e; }
  }
}
function removeCompletedStage(outputDir, jobId, photoId, checkpoint, outputPath) {
  validateCheckpoint(outputDir, jobId, photoId, checkpoint);
  if (path.resolve(outputPath || '') !== path.resolve(checkpoint.outputPath)) throw new Error('Invalid completed download path');
  if (isPathAllowed(outputDir) && sameFile(checkpoint.stagePath, outputPath)) fs.unlinkSync(checkpoint.stagePath);
}

// ============================================================================
// 常量定义
// ============================================================================

/**
 * 下载类型
 */
const DOWNLOAD_TYPE = {
  POSITIVE: 'positive',
  NEGATIVE: 'negative',
  ORIGINAL: 'original'
};

/**
 * 命名规则模板
 */
const NAMING_PATTERNS = {
  FILENAME: '{filename}',
  FRAME_FILENAME: '{frame}_{filename}',
  DATE_FRAME: '{date}_{frame}',
  ROLL_FRAME: '{roll}_{frame}',
  CUSTOM: 'custom'
};

// ============================================================================
// 照片查询
// ============================================================================

const EXPORT_PHOTO_QUERY = `
  SELECT p.*, ${METADATA_COLUMNS},
         r.title AS roll_title, r.format AS roll_format, r.film_type,
         ${filmRecordColumns('r', ['develop_lab', 'develop_process', 'develop_date', 'develop_note'])},
         COALESCE(f.name, r.film_type) AS film_name,
         f.brand AS film_brand, f.iso AS film_iso, f.format AS film_format,
         f.category AS film_category, f.process AS film_process,
         meta_camera.brand AS effective_camera_brand, meta_camera.model AS effective_camera_model,
         meta_lens.brand AS effective_lens_brand,
         pscan.name AS scanner_name, pscan.brand AS scanner_brand,
         pscan.model AS scanner_model, pscan.type AS scanner_type
  FROM photos p
  LEFT JOIN rolls r ON r.id = p.roll_id
  ${filmItemJoin('r')}
  LEFT JOIN films f ON f.id = r.filmId
  ${METADATA_JOINS}
  LEFT JOIN equip_scanners pscan ON p.scanner_equip_id = pscan.id
`;

async function getPhotoForExport(photoId) {
  return new Promise((resolve, reject) => {
    db.get(`${EXPORT_PHOTO_QUERY} WHERE p.id = ? AND p.deleted_at IS NULL`, [photoId], (err, row) => {
      if (err) reject(err);
      else resolve(row || null);
    });
  });
}

async function getPhotosWithRoll(photoIds) {
  if (!photoIds?.length) return [];
  const placeholders = photoIds.map(() => '?').join(',');
  return new Promise((resolve, reject) => {
    db.all(`${EXPORT_PHOTO_QUERY} WHERE p.id IN (${placeholders}) AND p.deleted_at IS NULL`, photoIds, (err, rows) => {
      if (err) reject(err);
      else resolve(rows || []);
    });
  });
}

/**
 * 根据类型获取源文件路径
 * @param {Object} photo - 照片记录
 * @param {string} type - 下载类型
 * @returns {string|null}
 */
const DOWNLOAD_CANDIDATES = {
  [DOWNLOAD_TYPE.POSITIVE]: ['positive', 'full'],
  [DOWNLOAD_TYPE.NEGATIVE]: ['negative', 'original'],
  [DOWNLOAD_TYPE.ORIGINAL]: ['original', 'negative', 'positive', 'full']
};

function resolveDownloadSource(photo, type) {
  if (!Object.hasOwn(DOWNLOAD_CANDIDATES, type)) return null;
  for (const assetType of DOWNLOAD_CANDIDATES[type]) {
    const relative = photo[assetType + '_rel_path'];
    if (!relative) continue;
    const filePath = path.join(uploadsDir, relative);
    if (!isPathConfined(uploadsDir, filePath)) {
      throw Object.assign(new Error('Invalid library path'), { status: 400 });
    }
    if (fs.statSync(filePath, { throwIfNoEntry: false })?.isFile()) {
      const ext = path.extname(filePath);
      return { filePath, assetType, mimeType: getMimeType(filePath), filename: generateFilename(photo, NAMING_PATTERNS.FILENAME, ext) };
    }
  }
  return null;
}

function getSourcePathByType(photo, type) {
  return resolveDownloadSource(photo, type)?.filePath || null;
}

// ============================================================================
// 命名规则
// ============================================================================

/**
 * 根据模式生成文件名
 * @param {Object} photo - 照片记录
 * @param {string} pattern - 命名模式
 * @param {string} originalExt - 原始扩展名
 * @returns {string}
 */
function generateFilename(photo, pattern, originalExt) {
  const file = path.win32.basename(photo.original_filename || photo.filename || 'image');
  const base = path.parse(file).name || 'image';
  const frame = String(photo.frame_number || photo.id).padStart(2, '0');
  const date = photo.date_taken ? photo.date_taken.replace(/-/g, '') : 'unknown';
  const roll = photo.roll_title ? photo.roll_title.replace(/[<>:"/\\|?*]/g, '_').substring(0, 30) : 'roll';
  
  let name;
  switch (pattern) {
    case NAMING_PATTERNS.FILENAME:
      name = base;
      break;
    case NAMING_PATTERNS.FRAME_FILENAME:
      name = `${frame}_${base}`;
      break;
    case NAMING_PATTERNS.DATE_FRAME:
      name = `${date}_${frame}`;
      break;
    case NAMING_PATTERNS.ROLL_FRAME:
      name = `${roll}_${frame}`;
      break;
    default:
      name = base;
  }
  
  return `${name}${originalExt}`;
}

// ============================================================================
// 核心功能
// ============================================================================

/**
 * 准备单张下载文件（可选写入 EXIF）
 * @param {Object} options
 * @param {number} options.photoId - 照片 ID
 * @param {string} [options.type='positive'] - 下载类型
 * @param {boolean} [options.writeExif=false] - 是否写入 EXIF
 * @param {Object} [options.exifOptions] - EXIF 选项
 * @returns {Promise<{filePath: string, filename: string, mimeType: string}>}
 */
async function prepareDownload(options) {
  const {
    photoId,
    type = DOWNLOAD_TYPE.POSITIVE,
    writeExif: shouldWriteExif = false,
    exifOptions = {}
  } = options;

  // 获取照片记录
  const photo = await getPhotoForExport(photoId);
  if (!photo) {
    throw Object.assign(new Error(`Photo not found: ${photoId}`), { status: 404 });
  }

  // 获取源文件
  const source = resolveDownloadSource(photo, type);
  if (!source) throw Object.assign(new Error(`${type} file not found for photo: ${photoId}`), { status: 404 });
  const { filePath: sourcePath } = source;
  const ext = path.extname(sourcePath);
  if (!shouldWriteExif || source.mimeType !== 'image/jpeg') return source;

  // 需要写 EXIF：复制到临时目录
  const tempDir = path.join(os.tmpdir(), 'filmgallery-download');
  if (!fs.existsSync(tempDir)) {
    fs.mkdirSync(tempDir, { recursive: true });
  }

  const tempFilename = `${photoId}_${Date.now()}_${crypto.randomBytes(8).toString('hex')}${ext}`;
  const tempPath = path.join(tempDir, tempFilename);

  try {
    await fs.promises.copyFile(sourcePath, tempPath, fs.constants.COPYFILE_EXCL);
    const exifData = buildExifData(photo, null, exifOptions);
    const tags = await new Promise((resolve, reject) => {
      db.all('SELECT t.name FROM photo_tags pt JOIN tags t ON t.id = pt.tag_id WHERE pt.photo_id = ?',
        [photoId], (err, rows) => {
          if (err) reject(err);
          else resolve(rows ? rows.map(r => r.name) : []);
        });
    }).catch(() => []);

    try {
      await writeExifWithExiftool(tempPath, exifData, { keywords: tags });
    } catch (e) {
      console.error('[DownloadService] Failed to write EXIF:', e.message);
    }

    return { ...source, filePath: tempPath, isTemp: true };
  } catch (error) {
    cleanupTempFile(tempPath);
    throw error;
  }
}

/**
 * 批量下载到指定目录
 * @param {number[]} photoIds - 照片 ID 列表
 * @param {string} type - 下载类型
 * @param {string} outputDir - 输出目录
 * @param {Object} [options] - 下载选项
 * @returns {Promise<{success: number, failed: number, skipped: number, files: string[], errors: Object[]}>}
 */
async function batchDownload(photoIds, type, outputDir, options = {}) {
  const {
    writeExif: shouldWriteExif = false,
    exifOptions = {},
    namingPattern = NAMING_PATTERNS.FILENAME,
    exclusive = false,
    shouldCancel = () => false,
    onProgress = null,
    onItem = null,
    onCleanup = null,
    checkpoint = null,
    jobId = null
  } = options;
  const effectiveCheckpoint = checkpoint || { get: () => null, set: async () => {} };
  const effectiveJobId = jobId || crypto.randomBytes(12).toString('hex');

  // 确保输出目录存在
  if (!fs.existsSync(outputDir)) {
    fs.mkdirSync(outputDir, { recursive: true });
  }

  // 获取所有照片记录
  const photos = await getPhotosWithRoll(photoIds.filter(id => !effectiveCheckpoint.get(id) || effectiveCheckpoint.get(id).phase === 'building'));
  const photoMap = new Map(photos.map(p => [p.id, p]));

  const result = {
    success: 0,
    failed: 0,
    skipped: 0,
    files: [],
    errors: []
  };

  let current = 0;
  const total = photoIds.length;

  for (const photoId of photoIds) {
    // Yield between copies so a cancellation request can be handled even when EXIF is disabled.
    await new Promise(resolve => setImmediate(resolve));
    if (shouldCancel()) break;
    current++;
    let previous = effectiveCheckpoint.get(photoId);
    const photo = photoMap.get(photoId);
    let stagePath;
    let building;
    let ownsBuilding = false;
    let ownsStage = false;
    try {
      if (previous) validateCheckpoint(outputDir, effectiveJobId, photoId, previous);
      if ((!previous || previous.phase === 'building') && !photo) {
        result.failed++;
        const item = { photoId, error: 'Photo not found' };
        result.errors.push(item);
        if (onItem) await onItem(item);
        continue;
      }
      const sourcePath = (!previous || previous.phase === 'building') ? getSourcePathByType(photo, type) : null;
      if ((!previous || previous.phase === 'building') && !sourcePath) {
        result.skipped++;
        const item = { photoId, skipped: true, error: `${type} file not available` };
        result.errors.push(item);
        if (onItem) await onItem(item);
        continue;
      }
      const ext = path.extname(previous ? previous.outputPath : sourcePath);
      if (previous?.phase === 'building' && ext.toLowerCase() !== path.extname(sourcePath).toLowerCase()) {
        throw new Error('Source format changed during download recovery');
      }
      let outputFilename;
      if (previous) {
        const recorded = path.basename(previous.outputPath, ext);
        const suffix = previous.attempt ? ` (${previous.attempt})` : '';
        outputFilename = previous.baseFilename || `${suffix && recorded.endsWith(suffix) ? recorded.slice(0, -suffix.length) : recorded}${ext}`;
      } else {
        outputFilename = generateFilename(photo, namingPattern, ext);
      }
      let outputPath;
      {
        if (previous?.phase === 'building') {
          // Only a matching recorded inode is ours to remove. An empty file left
          // before inode persistence is left untouched and a fresh name is used.
          const oldBuilding = previous.building;
          if (oldBuilding && previous.buildingIno) {
            try {
              const stat = fs.lstatSync(oldBuilding);
              if (stat.isFile() && stat.dev === previous.buildingDev && stat.ino === previous.buildingIno) fs.unlinkSync(oldBuilding);
            } catch (e) { if (e.code !== 'ENOENT') throw e; }
          }
          // If the copy was fully checkpointed before its rename, retain it.
          if (previous.digest && fs.existsSync(previous.stagePath) && await hashFile(previous.stagePath) === previous.digest) {
            previous = { ...previous, phase: 'ready' };
          } else {
            previous = null;
          }
        }
        stagePath = previous?.stagePath || path.join(outputDir, `.filmgallery-${effectiveJobId}-${photoId}-${crypto.randomBytes(16).toString('hex')}.tmp`);
        ownsStage = !!previous;
        if (!previous) {
          building = `${stagePath}.building${ext}`;
          if (!isPathConfined(outputDir, building) || !isPathConfined(outputDir, stagePath)) throw new Error('Invalid download staging path');
          const initial = { stagePath, building, outputPath: path.join(outputDir, outputFilename), attempt: 0, baseFilename: outputFilename, phase: 'building' };
          await effectiveCheckpoint.set(photoId, initial);
          const handle = await fs.promises.open(building, 'wx');
          ownsBuilding = true;
          const stat = await handle.stat();
          await handle.close();
          await effectiveCheckpoint.set(photoId, { ...initial, buildingDev: stat.dev, buildingIno: stat.ino });
          await fs.promises.copyFile(sourcePath, building);
          if (shouldWriteExif && ['.jpg', '.jpeg'].includes(ext.toLowerCase())) {
            const exifData = buildExifData(photo, null, exifOptions);
            const tags = await new Promise((resolve, reject) => {
              db.all('SELECT t.name FROM photo_tags pt JOIN tags t ON t.id = pt.tag_id WHERE pt.photo_id = ?',
                [photoId], (err, rows) => err ? reject(err) : resolve((rows || []).map(r => r.name)));
            }).catch(() => []);
            try {
              await writeExifWithExiftool(building, exifData, { keywords: tags, rollTitle: photo.roll_title });
            } catch (e) {
              console.error(`[DownloadService] Failed to write EXIF for photo ${photoId}:`, e.message);
            }
          }
          const digest = await hashFile(building);
          await effectiveCheckpoint.set(photoId, { ...initial, buildingDev: stat.dev, buildingIno: stat.ino, digest });
          if (fs.existsSync(stagePath)) throw new Error('Download staging path already exists');
          fs.renameSync(building, stagePath);
          ownsBuilding = false;
          ownsStage = true;
        }
        let published = false;
        for (let attempt = previous?.attempt || 0; attempt < 1000; attempt++) {
          const suffix = attempt ? ` (${attempt})` : '';
          outputPath = previous && attempt === previous.attempt ? previous.outputPath : path.join(outputDir, `${path.basename(outputFilename, ext)}${suffix}${ext}`);
          const existingReservation = previous?.attempt === attempt && previous.mode === 'reservation' ? previous : null;
          let reservation = existingReservation;
          if (!reservation) {
            await effectiveCheckpoint.set(photoId, { stagePath, outputPath, attempt, baseFilename: outputFilename });
            try {
              fs.linkSync(stagePath, outputPath);
              published = true;
              break;
            } catch (e) {
              if (e.code === 'EEXIST') {
                const a = fs.statSync(stagePath), b = fs.statSync(outputPath);
                if (a.ino && b.ino && a.dev === b.dev && a.ino === b.ino) { published = true; break; }
                if (exclusive) throw e;
                continue;
              }
              if (!['ENOTSUP', 'EOPNOTSUPP', 'EPERM', 'ENOSYS', 'EXDEV'].includes(e.code)) throw e;
              reservation = { stagePath, outputPath, attempt, baseFilename: outputFilename, mode: 'reservation',
                token: `filmgallery-reservation-${crypto.randomBytes(32).toString('hex')}`,
                digest: await hashFile(stagePath) };
              await effectiveCheckpoint.set(photoId, reservation);
            }
          }
          if (!fs.existsSync(stagePath)) {
            if (fs.existsSync(outputPath) && await hashFile(outputPath) === reservation.digest) {
              published = true;
              break;
            }
            throw new Error('Published file cannot be verified after interruption');
          }
          try {
            fs.writeFileSync(outputPath, reservation.token, { flag: 'wx' });
          } catch (e) {
            if (e.code !== 'EEXIST') throw e;
          }
          const stat = fs.lstatSync(outputPath);
          let owned = false;
          if (stat.isFile() && stat.size === Buffer.byteLength(reservation.token)) {
            const handle = await fs.promises.open(outputPath, 'r');
            try {
              const token = Buffer.alloc(Buffer.byteLength(reservation.token));
              const { bytesRead } = await handle.read(token, 0, token.length, 0);
              owned = bytesRead === token.length && token.toString() === reservation.token;
            } finally { await handle.close(); }
          }
          if (!owned) {
            if (exclusive) throw Object.assign(new Error('Output filename already exists'), { code: 'EEXIST' });
            continue;
          }
          const check = fs.lstatSync(outputPath);
          if (stat.dev !== check.dev || stat.ino !== check.ino || !check.isFile()) throw new Error('Output reservation changed');
          fs.renameSync(stagePath, outputPath);
          published = true;
          break;
        }
        if (!published) throw new Error('No available filename after 1000 attempts');
      }

      result.success++;
      result.files.push(outputPath);
      if (onItem) { try { await onItem({ photoId, file: outputPath }); } catch (e) { e.checkpointFailure = true; throw e; } }
      try {
        if (stagePath && (!checkpoint || isPathAllowed(outputDir)) && isPathConfined(outputDir, stagePath) && sameFile(stagePath, outputPath)) fs.unlinkSync(stagePath);
        if (onCleanup && !fs.existsSync(stagePath)) await onCleanup(photoId);
      } catch (e) { e.checkpointFailure = true; throw e; }

      // 进度回调
      if (onProgress) {
        onProgress(current, total, photo || { id: photoId, filename: path.basename(outputPath) }, result);
      }
    } catch (e) {
      if (e.checkpointFailure) throw e;
      result.failed++;
      const item = { photoId, error: e.message };
      result.errors.push(item);
      if (onItem) await onItem(item);
      if ((!checkpoint || isPathAllowed(outputDir))) {
        for (const file of [ownsBuilding && building, ownsStage && stagePath]) {
          if (file && isPathConfined(outputDir, file)) { try { await fs.promises.unlink(file); } catch (_) {} }
        }
      }
    }
  }

  return result;
}

/**
 * 清理临时下载文件
 * @param {string} filePath - 临时文件路径
 */
function cleanupTempFile(filePath) {
  if (filePath && filePath.includes('filmgallery-download')) {
    try {
      if (fs.existsSync(filePath)) {
        fs.unlinkSync(filePath);
      }
    } catch (e) {
      console.error('[DownloadService] Failed to cleanup temp file:', e.message);
    }
  }
}

/**
 * 获取某类型在照片中的可用数量
 * @param {number[]} photoIds - 照片 ID 列表
 * @param {string} type - 下载类型
 * @returns {Promise<{available: number, total: number}>}
 */
async function getAvailableCount(photoIds, type) {
  const photos = await getPhotosWithRoll(photoIds);
  let available = 0;
  
  for (const photo of photos) {
    const sourcePath = getSourcePathByType(photo, type);
    if (sourcePath) available++;
  }
  
  return {
    available,
    total: photoIds.length
  };
}

// ============================================================================
// 模块导出
// ============================================================================

module.exports = {
  // 常量
  DOWNLOAD_TYPE,
  NAMING_PATTERNS,
  
  // 核心功能
  prepareDownload,
  batchDownload,
  hashFile,
  validateCheckpoint,
  removeCompletedStage,
  removeBuildingStage,
  cleanupTempFile,
  getAvailableCount,
  
  // 辅助函数
  getPhotoForExport,
  getPhotosWithRoll,
  getSourcePathByType,
  resolveDownloadSource,
  generateFilename,
};
