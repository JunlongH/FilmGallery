/**
 * 渲染服务 - 统一的照片渲染逻辑
 * 
 * @module render-service
 * @description 供单张导出和批量导出共用的渲染服务
 */

const path = require('path');
const fs = require('fs');
const { Readable } = require('node:stream');

const db = require('../db');
const { uploadsDir } = require('../config/paths');
const { buildPipeline } = require('./filmlab-service');
const { storePositive } = require('./positive-storage');
const { sharpFrom16Bit, sharpFromSrgb8, readRenderPixels } = require('./render-16bit');
const renderPool = require('./render-worker-pool');
const { getStrictSourcePath, getEffectiveInverted } = require('../../packages/shared');

// ============================================================================
// 照片查询
// ============================================================================

/**
 * 获取照片记录及相关信息
 * @param {number} photoId - 照片 ID
 * @returns {Promise<Object|null>}
 */
async function getPhotoRecord(photoId) {
  return new Promise((resolve, reject) => {
    const sql = `
      SELECT p.*, r.title as roll_title, r.film_type
      FROM photos p
      JOIN rolls r ON p.roll_id = r.id
      WHERE p.id = ? AND p.deleted_at IS NULL
    `;
    db.get(sql, [photoId], (err, row) => {
      if (err) reject(err);
      else resolve(row || null);
    });
  });
}

/**
 * 获取源文件绝对路径
 * @param {Object} photo - 照片记录
 * @returns {string|null}
 */
function getSourcePath(photo, sourceType) {
  const original = getStrictSourcePath(photo, sourceType || 'original').path;
  const relSource = sourceType ? original : original || photo.positive_rel_path;
  if (!relSource) return null;
  const abs = path.join(uploadsDir, relSource);
  return fs.existsSync(abs) ? abs : null;
}

// ============================================================================
// 渲染核心
// ============================================================================

/**
 * 渲染单张照片
 * @param {Object} options
 * @param {number} options.photoId - 照片 ID
 * @param {Object} options.params - FilmLab 处理参数
 * @param {string} [options.format='jpeg'] - 'jpeg' | 'tiff16'
 * @param {number} [options.quality=95] - JPEG 质量 (1-100)
 * @param {number} [options.maxWidth] - 最大宽度 (null = 原尺寸)
 * @returns {Promise<{buffer: Buffer, width: number, height: number, format: string}>}
 */
async function renderPhoto(options) {
  const {
    photoId,
    params = {},
    format = 'jpeg',
    quality = 95,
    maxWidth = null
  } = options;

  // 获取照片记录
  const photo = options.photo || await getPhotoRecord(photoId);
  if (!photo) {
    throw new Error(`Photo not found: ${photoId}`);
  }

  // 获取源文件
  const sourcePath = getSourcePath(photo, params.sourceType);
  if (!sourcePath) {
    throw new Error(`Source file not found for photo: ${photoId}`);
  }

  // 构建几何变换管道 (旋转、裁剪、缩放)
  const img = await buildPipeline(sourcePath, params, {
    maxWidth,
    cropRect: params.cropRect || null,
    toneAndCurvesInJs: true,
    skipColorOps: true, ignoreIcc: true,
  });

  const { data, info, is16bit } = await readRenderPixels(img);
  const { width, height, channels } = info;
  const sourceType = params.sourceType || (getStrictSourcePath(photo, 'original').path ? 'original' : 'positive');
  const { jpeg8, tiff16 } = await renderPool.processImage(data, {
    width, height, channels, is16bit, wantTiff16: format === 'tiff16',
    params: { ...params, inverted: getEffectiveInverted(sourceType, params.inverted) },
  });
  const output = tiff16
    ? sharpFrom16Bit(tiff16, { width, height, channels: 3 }).tiff({ compression: 'lzw' })
    : sharpFromSrgb8(jpeg8, { width, height, channels: 3 }).jpeg({ quality });
  const outputBuffer = await output.toBuffer();

  return {
    buffer: outputBuffer,
    width,
    height,
    format
  };
}

/**
 * 渲染并保存到库 (更新 positive_rel_path 和缩略图)
 * @param {number} photoId - 照片 ID
 * @param {Object} params - FilmLab 处理参数
 * @returns {Promise<{positivePath: string, thumbPath: string}>}
 */
async function renderToLibrary(photoId, params) {
  // 获取照片记录
  const photo = await getPhotoRecord(photoId);
  if (!photo) {
    throw new Error(`Photo not found: ${photoId}`);
  }

  const { buffer } = await renderPhoto({ photoId, photo, params, format: 'jpeg', quality: 95 });
  const stored = await storePositive(photo, Readable.from([buffer]), {
    updateFull: !!(photo.original_rel_path || photo.negative_rel_path),
  });
  return { positivePath: stored.positive_rel_path, thumbPath: stored.positive_thumb_rel_path };
}

/**
 * 渲染并保存到指定目录 (不更新数据库)
 * @param {number} photoId - 照片 ID
 * @param {Object} params - FilmLab 处理参数
 * @param {string} outputDir - 输出目录
 * @param {string} [filename] - 自定义文件名 (可选)
 * @param {Object} [options] - 额外选项
 * @returns {Promise<{outputPath: string}>}
 */
async function renderToDirectory(photoId, params, outputDir, filename = null, options = {}) {
  const {
    format = 'jpeg',
    quality = 95,
    maxWidth = null,
    exclusive = false
  } = options;

  // 获取照片记录
  const photo = await getPhotoRecord(photoId);
  if (!photo) {
    throw new Error(`Photo not found: ${photoId}`);
  }

  // 渲染照片
  const result = await renderPhoto({
    photoId, photo, params, format, quality, maxWidth,
  });

  // 确保输出目录存在
  if (!fs.existsSync(outputDir)) {
    fs.mkdirSync(outputDir, { recursive: true });
  }

  // 确定文件名
  const ext = format === 'tiff16' ? '.tiff' : '.jpg';
  let outName;
  if (filename) {
    outName = filename.endsWith(ext) ? filename : `${filename}${ext}`;
  } else {
    const base = path.basename(photo.filename || 'image.jpg', path.extname(photo.filename || '.jpg'));
    outName = `${base}_exported${ext}`;
  }

  const outPath = path.join(outputDir, outName);

  // 保存文件
  fs.writeFileSync(outPath, result.buffer, exclusive ? { flag: 'wx' } : undefined);

  return {
    outputPath: outPath
  };
}

// ============================================================================
// 预设处理
// ============================================================================

/**
 * 获取预设参数
 * @param {number} presetId - 预设 ID
 * @returns {Promise<Object|null>}
 */
async function getPresetParams(presetId) {
  return new Promise((resolve, reject) => {
    db.get('SELECT * FROM presets WHERE id = ?', [presetId], (err, row) => {
      if (err) reject(err);
      else if (!row) resolve(null);
      else {
        try {
          const params = typeof row.params === 'string' ? JSON.parse(row.params) : row.params;
          resolve(params);
        } catch (e) {
          resolve(null);
        }
      }
    });
  });
}

/**
 * 合并参数 (预设 + 覆盖)
 * @param {Object} baseParams - 基础参数 (预设或默认)
 * @param {Object} overrides - 覆盖参数
 * @returns {Object}
 */
function mergeParams(baseParams = {}, overrides = {}) {
  // 深度合并，overrides 优先
  const result = { ...baseParams };
  
  for (const [key, value] of Object.entries(overrides)) {
    if (value !== undefined && value !== null) {
      if (typeof value === 'object' && !Array.isArray(value)) {
        result[key] = mergeParams(result[key] || {}, value);
      } else {
        result[key] = value;
      }
    }
  }
  
  return result;
}

// ============================================================================
// 模块导出
// ============================================================================

module.exports = {
  // 核心渲染
  renderPhoto,
  renderToLibrary,
  renderToDirectory,
  
  // 辅助函数
  getPhotoRecord,
  getSourcePath,
  getPresetParams,
  mergeParams
};
