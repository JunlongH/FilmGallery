/**
 * 批量下载 API 路由
 * 
 * @module routes/batch-download
 * @description 批量下载已有文件 API (不渲染)
 */

const express = require('express');
const router = express.Router();
const db = require('../db');
const path = require('path');
const fs = require('fs');
const { 
  batchDownload, 
  hashFile,
  validateCheckpoint,
  removeCompletedStage,
  removeBuildingStage,
  prepareDownload, 
  cleanupTempFile, 
  getAvailableCount,
  DOWNLOAD_TYPE,
  NAMING_PATTERNS 
} = require('../services/download-service');
const { uploadsDir } = require('../config/paths');
const { isPathAllowed, isPathConfined } = require('../utils/path-security');
const exportHistory = require('../services/export-history-service');
const jobStore = require('../services/batch-job-store');

// ============================================================================
// 任务管理
// ============================================================================

// 活跃任务存储 (内存中)
const activeDownloadJobs = new Map();

/**
 * 创建任务 ID
 */
function createJobId() {
  return `batch-download-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
}

/**
 * 获取照片 ID 列表
 */
async function getPhotoIdsByScope(rollId, scope, photoIds = []) {
  return new Promise((resolve, reject) => {
    if (scope === 'selected') {
      if (!Array.isArray(photoIds) || photoIds.length === 0) return resolve([]);
      const placeholders = photoIds.map(() => '?').join(',');
      return db.all(`SELECT id FROM photos WHERE roll_id = ? AND deleted_at IS NULL AND id IN (${placeholders})`, [rollId, ...photoIds], (err, rows) => {
        if (err) reject(err);
        else resolve((rows || []).map(row => row.id));
      });
    }
    
    const sql = 'SELECT id FROM photos WHERE roll_id = ? AND deleted_at IS NULL';
    db.all(sql, [rollId], (err, rows) => {
      if (err) reject(err);
      else resolve((rows || []).map(r => r.id));
    });
  });
}

// ============================================================================
// API 端点
// ============================================================================

/**
 * POST /api/batch-download
 * 创建批量下载任务
 */
router.post('/', async (req, res, next) => {
  try {
    const { 
      rollId, 
      scope, 
      photoIds, 
      type = 'positive',
      outputDir,
      exclusive = false,
      exif = { enabled: false },
      namingPattern = NAMING_PATTERNS.FILENAME
    } = req.body;
    
    if (!rollId) {
      return res.status(400).json({ error: 'rollId is required' });
    }
    if (!outputDir) {
      return res.status(400).json({ error: 'outputDir is required' });
    }

    // SECURITY: outputDir must be inside a configured allow-list to prevent
    // arbitrary file writes anywhere on the host filesystem.
    if (!isPathAllowed(outputDir)) {
      return res.status(403).json({ error: 'outputDir is not in an allowed location' });
    }

    // 获取照片 ID 列表
    const ids = await getPhotoIdsByScope(rollId, scope, photoIds);
    if (ids.length === 0) {
      return res.status(400).json({ error: 'No photos to download' });
    }
    
    // 检查可用数量
    const availability = await getAvailableCount(ids, type);
    
    // 创建任务
    const jobId = createJobId();
    const job = {
      id: jobId,
      type: 'download',
      downloadType: type,
      rollId,
      photoIds: ids,
      outputDir,
      exclusive,
      exif,
      namingPattern,
      status: 'processing',
      total: ids.length,
      available: availability.available,
      completed: 0,
      failed: 0,
      skipped: 0,
      current: null,
      results: [],
      errors: [],
      createdAt: new Date().toISOString()
    };
    
    job.items = {};
    job.checkpoints = {};
    await jobStore.save('download', job);
    activeDownloadJobs.set(jobId, job);
    
    // 记录到历史
    await exportHistory.recordJob({
      jobId,
      jobType: 'download',
      rollId,
      totalPhotos: ids.length,
      outputDir,
      params: { type, namingPattern, exif }
    });
    
    // 异步执行下载
    startJob(job);

    res.json({
      jobId,
      totalPhotos: ids.length,
      availablePhotos: availability.available,
      skippedPhotos: ids.length - availability.available,
      outputDir,
      status: 'processing'
    });
  } catch (e) {
    console.error('[BatchDownload] Create job error:', e);
    next(e);
  }
});

function updateCounts(job) {
  const items = Object.values(job.items || {});
  job.results = items.filter(item => item.file).map(item => item.file);
  job.errors = items.filter(item => item.error);
  job.completed = job.results.length;
  job.skipped = items.filter(item => item.skipped).length;
  job.failed = job.errors.length - job.skipped;
}

const runningJobs = new Set();
function startJob(job) {
  if (runningJobs.has(job.id)) return;
  runningJobs.add(job.id);
  executeDownloadJob(job).catch(async e => {
    console.error('[BatchDownload] Job execution error:', e);
    if (e.checkpointFailure) {
      job.status = 'failed';
      job.errors.push({ error: `无法保存任务进度：${e.message}；重启后可恢复` });
      return;
    }
    job.status = 'failed';
    job.errors.push({ error: e.message });
    try { await jobStore.save('download', job); activeDownloadJobs.delete(job.id); await exportHistory.failJob(job.id, e.message); }
    catch (err) { console.error('[BatchDownload] Failed to save job failure:', err); }
  }).finally(() => runningJobs.delete(job.id));
}

let recovery;
function recoverJobs() {
  if (recovery) return recovery;
  recovery = jobStore.load('download', { statuses: ['processing', 'cancelling'] }).then(async jobs => {
  for (const job of jobs) {
    if (runningJobs.has(job.id)) continue;
    job.items ||= {}; job.checkpoints ||= {};
    activeDownloadJobs.set(job.id, job);
    if (isPathAllowed(job.outputDir)) {
      for (const [photoId, checkpoint] of Object.entries(job.checkpoints)) {
        const item = job.items[photoId];
        if (!item?.file) continue;
        removeCompletedStage(job.outputDir, job.id, photoId, checkpoint, item.file);
        if (!fs.existsSync(checkpoint.stagePath)) delete job.checkpoints[photoId];
      }
      await jobStore.save('download', job);
    }
    if (!isPathAllowed(job.outputDir)) {
      job.status = 'failed';
      job.errors.push({ error: '下载目录不再允许访问' });
      await jobStore.save('download', job);
    } else if (job.status === 'processing') startJob(job);
    else if (job.status === 'cancelling') {
      const completedStages = [];
      for (const [photoId, checkpoint] of Object.entries(job.checkpoints)) {
        try {
          validateCheckpoint(job.outputDir, job.id, photoId, checkpoint);
          if (checkpoint.phase === 'building') { removeBuildingStage(job.outputDir, job.id, photoId, checkpoint); continue; }
          const output = fs.statSync(checkpoint.outputPath);
          let delivered = false;
          if (checkpoint.mode === 'reservation' && !fs.existsSync(checkpoint.stagePath)) {
            delivered = await hashFile(checkpoint.outputPath) === checkpoint.digest;
          } else {
            const stage = fs.statSync(checkpoint.stagePath);
            delivered = !!(stage.ino && output.ino && stage.dev === output.dev && stage.ino === output.ino);
          }
          if (delivered) {
            job.items[photoId] = { photoId: Number(photoId), file: checkpoint.outputPath };
            completedStages.push([photoId, checkpoint]);
          }
        } catch (e) { if (e.code !== 'ENOENT') throw e; }
      }
      updateCounts(job);
      await jobStore.save('download', job);
      for (const [photoId, checkpoint] of completedStages) {
        removeCompletedStage(job.outputDir, job.id, photoId, checkpoint, checkpoint.outputPath);
        if (!fs.existsSync(checkpoint.stagePath)) delete job.checkpoints[photoId];
      }
      job.status = 'cancelled';
      await jobStore.save('download', job);
      activeDownloadJobs.delete(job.id);
    }
  }
  }).catch(err => { recovery = null; throw err; });
  return recovery;
}
router.use((req, res, next) => {
  if (req.path === '/availability' || req.path.startsWith('/single/')) return next();
  recoverJobs().then(() => next(), next);
});
router.param('jobId', (req, res, next, id) => {
  if (activeDownloadJobs.has(id)) return next();
  jobStore.get('download', id).then(job => { req.storedJob = job; next(); }, next);
});
router.recoverJobs = recoverJobs;

/**
 * 执行批量下载任务
 */
async function executeDownloadJob(job) {
  const exifOptions = job.exif?.enabled ? {
    camera: job.exif.camera !== false,
    shooting: job.exif.shooting !== false,
    datetime: job.exif.datetime !== false,
    gps: job.exif.gps !== false,
    description: job.exif.description !== false
  } : {};
  
  const remaining = job.photoIds.filter(id => !job.items?.[id]);
  const result = await batchDownload(
    remaining,
    job.downloadType,
    job.outputDir,
    {
      writeExif: job.exif?.enabled || false,
      exifOptions,
      namingPattern: job.namingPattern,
      exclusive: job.exclusive,
      shouldCancel: () => job.status === 'cancelling',
      jobId: job.id,
      checkpoint: {
        get: id => job.checkpoints[id],
        set: async (id, value) => {
          job.checkpoints[id] = value;
          try {
            await jobStore.checkpoint('download', job, { set: { checkpoints: { [id]: value } } });
          } catch (e) { e.checkpointFailure = true; throw e; }
        }
      },
      onItem: async item => {
        job.items[item.photoId] = item;
        if (!item.file) delete job.checkpoints[item.photoId];
        if (item.file) { job.results.push(item.file); job.completed++; }
        if (item.error) { job.errors.push(item); job.failed++; }
        if (item.skipped) { job.skipped++; job.failed--; }
        const append = {};
        if (item.file) append.results = [item.file];
        if (item.error) append.errors = [item];
        try {
          await jobStore.checkpoint('download', job, {
            set: { items: { [item.photoId]: item } },
            ...(item.file ? {} : { remove: { checkpoints: [item.photoId] } }),
            append,
          });
        } catch (e) { e.checkpointFailure = true; throw e; }
      },
      onCleanup: async photoId => {
        delete job.checkpoints[photoId];
        try { await jobStore.checkpoint('download', job, { remove: { checkpoints: [photoId] } }); }
        catch (e) { e.checkpointFailure = true; throw e; }
      },
      onProgress: (current, total, photo, result) => {
        job.current = { photoId: photo.id, filename: photo.filename };

      }
    }
  );
  
  // Compatibility with workers that return aggregate results without callbacks.
  if (!Object.keys(job.items).length && (result.success || result.failed || result.skipped)) {
    job.completed = result.success; job.failed = result.failed; job.skipped = result.skipped;
    job.results = result.files; job.errors = result.errors;
  } else updateCounts(job);
  job.status = job.status === 'cancelling' ? 'cancelled' : (job.failed || job.skipped ? 'partial' : 'completed');
  job.current = null;
  
  await jobStore.save('download', job);
  activeDownloadJobs.delete(job.id);
  await exportHistory.completeJob(job.id, job.completed, job.failed).catch(e => console.error('[BatchDownload] History update failed:', e));
}

/**
 * GET /api/batch-download/:jobId/progress
 * 查询任务进度
 */
router.get('/:jobId/progress', async (req, res, next) => {
  const { jobId } = req.params;
  const job = activeDownloadJobs.get(jobId) || req.storedJob;
  
  if (!job) {
    return res.status(404).json({ error: 'Job not found' });
  }
  
  res.json({
    jobId: job.id,
    status: job.status,
    total: job.total,
    available: job.available,
    completed: job.completed,
    failed: job.failed,
    skipped: job.skipped,
    current: job.current,
    errors: job.errors,
    settings: { type: job.downloadType, outputDir: job.outputDir, exif: job.exif, namingPattern: job.namingPattern }
  });
});

/**
 * POST /api/batch-download/:jobId/cancel
 * 取消任务
 */
router.post('/:jobId/cancel', async (req, res, next) => {
  const { jobId } = req.params;
  const job = activeDownloadJobs.get(jobId) || req.storedJob;
  
  if (!job) {
    return res.status(404).json({ error: 'Job not found' });
  }
  
  if (job.status === 'processing') { job.status = 'cancelling'; await jobStore.save('download', job); }
  res.json({ ok: true, status: job.status });
});

/**
 * GET /api/batch-download/availability
 * 检查某类型文件的可用性
 */
router.get('/availability', async (req, res, next) => {
  try {
    const { rollId, scope, photoIds, type = 'positive' } = req.query;
    
    if (!rollId) {
      return res.status(400).json({ error: 'rollId is required' });
    }
    
    const ids = await getPhotoIdsByScope(
      parseInt(rollId), 
      scope || 'all', 
      photoIds ? JSON.parse(photoIds) : []
    );
    
    const result = await getAvailableCount(ids, type);
    
    res.json({
      type,
      total: result.total,
      available: result.available,
      missing: result.total - result.available
    });
  } catch (e) {
    console.error('[BatchDownload] Availability check error:', e);
    next(e);
  }
});

/**
 * DELETE /api/batch-download/:jobId
 * 删除任务记录
 */
router.delete('/:jobId', async (req, res, next) => {
  const { jobId } = req.params;
  const job = activeDownloadJobs.get(jobId) || req.storedJob;
  
  if (!job) {
    return res.status(404).json({ error: 'Job not found' });
  }
  
  if (job.status === 'processing' || job.status === 'cancelling') return res.status(409).json({ error: 'Cancel the job before deleting it' });
  await jobStore.remove('download', jobId);
  activeDownloadJobs.delete(jobId);
  res.json({ ok: true });
});

// ============================================================================
// 单张下载 (与 ImageViewer 共享)
// ============================================================================

/**
 * GET /api/photos/:id/download
 * 单张照片下载
 */
router.get('/single/:id', async (req, res, next) => {
  let result = null;
  let stream = null;
  let disconnected = false;
  let cleaned = false;
  const cleanup = () => {
    if (cleaned || !result?.isTemp) return;
    cleaned = true;
    cleanupTempFile(result.filePath);
  };
  res.once('close', () => {
    if (res.writableFinished) return;
    disconnected = true;
    if (stream) {
      stream.destroy();
      stream.once('close', cleanup);
    } else {
      cleanup();
    }
  });
  try {
    const photoId = parseInt(req.params.id);
    const { type = 'positive', exif = 'false' } = req.query;
    const shouldWriteExif = exif === 'true' || exif === '1';
    
    result = await prepareDownload({
      photoId,
      type,
      writeExif: shouldWriteExif
    });
    if (disconnected || res.destroyed) {
      cleanup();
      return;
    }
    
    // 设置下载响应头
    res.attachment(result.filename);
    res.setHeader('Content-Type', result.mimeType);
    if (result.assetType) res.setHeader('X-FilmGallery-Asset', result.assetType);
    
    // 发送文件
    stream = fs.createReadStream(result.filePath);
    stream.once('close', cleanup);
    stream.pipe(res);
    stream.on('error', (err) => {
      console.error('[BatchDownload] Stream error:', err);
      if (!res.headersSent && !res.destroyed) {
        next(err);
      } else if (!res.destroyed) {
        res.destroy(err);
      }
    });
  } catch (e) {
    console.error('[BatchDownload] Single download error:', e);
    if (!disconnected && !res.destroyed) next(e);
    cleanup();
  }
});

module.exports = router;
