/**
 * RAW File Routes
 * 
 * RAW 文件处理 API 端点
 * 
 * @module server/routes/raw
 */

const express = require('express');
const router = express.Router();
const path = require('path');
const fs = require('fs').promises;
const multer = require('multer');
const rawDecoder = require('../services/raw-decoder');
const { SUPPORTED_EXTENSIONS } = require('../services/raw-decoder');
const { uploadSinglePhoto } = require('../services/photo-upload-service');
const { uploadsDir, tmpUploadDir } = require('../config/paths');

// 配置 multer 用于 RAW 文件上传
const rawUploadDir = path.join(tmpUploadDir, 'raw');
const storage = multer.diskStorage({
  destination: async (req, file, cb) => {
    await fs.mkdir(rawUploadDir, { recursive: true });
    cb(null, rawUploadDir);
  },
  filename: (req, file, cb) => {
    const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
    const ext = path.extname(file.originalname);
    cb(null, `raw-${uniqueSuffix}${ext}`);
  }
});

const rawUpload = multer({
  storage,
  limits: { fileSize: 500 * 1024 * 1024 }, // 500MB - support pixel-shift RAW files
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    if (SUPPORTED_EXTENSIONS.includes(ext)) {
      cb(null, true);
    } else {
      cb(new Error(`Unsupported file format: ${ext}`));
    }
  }
});

/**
 * GET /api/raw/status
 * 
 * 获取 RAW 解码器状态
 */
router.get('/status', async (req, res, next) => {
  try {
    const isAvailable = await rawDecoder.isAvailable();
    const version = await rawDecoder.getVersion();
    
    res.json({
      success: true,
      available: isAvailable,
      ...version
    });
  } catch (error) {
    next(error);
  }
});

/**
 * GET /api/raw/supported-formats
 * 
 * 获取支持的 RAW 格式列表
 */
router.get('/supported-formats', async (req, res, next) => {
  try {
    const formats = rawDecoder.getSupportedFormats();
    const isAvailable = await rawDecoder.isAvailable();
    
    res.json({
      success: true,
      available: isAvailable,
      formats
    });
  } catch (error) {
    next(error);
  }
});

/**
 * POST /api/raw/decode
 * 
 * 解码 RAW 文件
 * 
 * Request Body (multipart/form-data):
 * - file: RAW 文件
 * - colorSpace: 'srgb' | 'adobe' | 'prophoto' (default: 'srgb')
 * - whiteBalance: 'camera' | 'auto' | 'daylight' (default: 'camera')
 * - quality: 0-3 (default: 3)
 * - outputBits: 8 | 16 (default: 16)
 * - halfSize: boolean (default: false)
 */
router.post('/decode', rawUpload.single('file'), async (req, res, next) => {
  try {
    if (!req.file) {
      return res.status(400).json({ success: false, error: 'No file uploaded' });
    }

    const isAvailable = await rawDecoder.isAvailable();
    if (!isAvailable) {
      // 清理上传的文件
      await fs.unlink(req.file.path).catch(() => {});
      return res.status(503).json({ 
        success: false, 
        error: '服务器未能加载 LibRaw 解码器。'
      });
    }

    const options = {
      colorSpace: req.body.colorSpace || 'srgb',
      whiteBalance: req.body.whiteBalance || 'camera',
      quality: parseInt(req.body.quality) || 3,
      outputBits: parseInt(req.body.outputBits) || 16,
      halfSize: req.body.halfSize === 'true' || req.body.halfSize === true
    };

    const result = await rawDecoder.decode(req.file.path, options);

    // 清理原始 RAW 文件
    await fs.unlink(req.file.path).catch(() => {});

    res.json({
      success: true,
      result: {
        tempPath: result.outputPath,
        // 返回可访问的 URL
        previewUrl: `/uploads/tmp/${path.basename(result.outputPath)}`,
        metadata: result.metadata,
        processingTimeMs: result.processingInfo.processingTimeMs
      }
    });
  } catch (error) {
    // 清理文件
    if (req.file) {
      await fs.unlink(req.file.path).catch(() => {});
    }
    console.error('RAW decode error:', error);
    next(error);
  }
});

/**
 * POST /api/raw/preview
 * 
 * 快速预览 RAW 文件 (低质量，用于 UI 预览)
 */
router.post('/preview', rawUpload.single('file'), async (req, res, next) => {
  try {
    if (!req.file) {
      return res.status(400).json({ success: false, error: 'No file uploaded' });
    }

    const isAvailable = await rawDecoder.isAvailable();
    if (!isAvailable) {
      await fs.unlink(req.file.path).catch(() => {});
      return res.status(503).json({ 
        success: false, 
        error: 'RAW decoder is not available' 
      });
    }

    const start = Date.now();
    const decoded = await rawDecoder.decode(req.file.path, {
      outputFormat: 'jpeg', outputColorSpace: 1, outputBps: 8, halfSize: true, quality: 88,
    });
    const jpeg = await require('sharp')(decoded).resize(1024, 1024, { fit: 'inside', withoutEnlargement: true })
      .withIccProfile('srgb').jpeg({ quality: 85 }).toBuffer();
    const metadata = await rawDecoder.extractMetadata(req.file.path);
    res.json({ success: true, result: {
      previewUrl: `data:image/jpeg;base64,${jpeg.toString('base64')}`, metadata, processingTimeMs: Date.now() - start,
    } });
  } catch (error) {
    next(error);
  } finally {
    if (req.file) await fs.unlink(req.file.path).catch(() => {});
  }
});

/**
 * POST /api/raw/metadata
 * 
 * 提取 RAW 文件元数据 (不解码)
 */
router.post('/metadata', rawUpload.single('file'), async (req, res, next) => {
  try {
    if (!req.file) {
      return res.status(400).json({ success: false, error: 'No file uploaded' });
    }

    const isAvailable = await rawDecoder.isAvailable();
    if (!isAvailable) {
      await fs.unlink(req.file.path).catch(() => {});
      return res.status(503).json({ 
        success: false, 
        error: 'RAW decoder is not available' 
      });
    }

    const metadata = await rawDecoder.extractMetadata(req.file.path);

    // 清理文件
    await fs.unlink(req.file.path).catch(() => {});

    res.json({
      success: true,
      metadata,
      originalName: req.file.originalname
    });
  } catch (error) {
    if (req.file) {
      await fs.unlink(req.file.path).catch(() => {});
    }
    next(error);
  }
});

/**
 * POST /api/raw/import
 * 
 * 导入 RAW 文件到相册
 * 
 * Request Body (multipart/form-data):
 * - file: RAW 文件
 * - rollId: 目标 Roll ID
 * - colorSpace: 色彩空间
 * - whiteBalance: 白平衡
 * - quality: 解码质量
 * - saveOriginalRaw: 是否保存原始 RAW 文件
 */
router.post('/import', rawUpload.single('file'), async (req, res, next) => {
  try {
    if (!req.file) return res.status(400).json({ success: false, error: 'No file uploaded' });
    const rollId = String(req.body.rollId ?? '');
    if (!/^[1-9]\d*$/.test(rollId)) return res.status(400).json({ success: false, error: 'rollId is required' });
    if (!(await rawDecoder.isAvailable())) return res.status(503).json({ success: false, error: 'RAW decoder is not available' });

    const colorSpaces = ['raw', 'srgb', 'adobe', 'wide', 'prophoto', 'xyz'];
    const outputColorSpace = colorSpaces.indexOf(req.body.colorSpace || 'srgb');
    const whiteBalance = req.body.whiteBalance || 'camera';
    const quality = req.body.quality ?? '3';
    const namedQuality = { preview: 0, standard: 2, high: 3 };
    const demosaicQuality = Object.hasOwn(namedQuality, quality) ? namedQuality[quality] : Number(quality);
    if (outputColorSpace < 0 || !['camera', 'auto', 'daylight'].includes(whiteBalance) ||
        !Number.isInteger(demosaicQuality) || demosaicQuality < 0 || demosaicQuality > 3) {
      return res.status(400).json({ success: false, error: 'Invalid RAW decode options' });
    }
    const saveOriginal = req.body.saveOriginalRaw === 'true' || req.body.saveOriginalRaw === true;
    const photo = await uploadSinglePhoto({
      rollId, file: req.file,
      rawImport: { saveOriginal, decodeOptions: {
        outputFormat: 'tiff', outputBps: 16, outputColorSpace, demosaicQuality,
        useCameraWB: whiteBalance === 'camera', useAutoWB: whiteBalance === 'auto',
        halfSize: req.body.halfSize === true || req.body.halfSize === 'true',
      } },
    });
    res.json({
      success: true, photoId: photo.id, filename: photo.filename, path: path.join(uploadsDir, photo.fullRelPath),
      rawPath: saveOriginal ? path.join(uploadsDir, photo.originalRelPath) : null,
      metadata: photo.metadata, processingTimeMs: photo.processingTimeMs,
    });
  } catch (error) {
    if (error.status === 404) return res.status(404).json({ success: false, error: 'Roll not found' });
    next(error);
  } finally {
    if (req.file) await fs.unlink(req.file.path).catch(() => {});
  }
});

/**
 * POST /api/raw/cleanup
 * 
 * 清理临时 RAW 文件
 */
router.post('/cleanup', async (req, res, next) => {
  try {
    const olderThanMs = parseInt(req.body.olderThanMs) || 3600000;
    await rawDecoder.cleanup(olderThanMs);
    res.json({ success: true });
  } catch (error) {
    next(error);
  }
});

module.exports = router;
