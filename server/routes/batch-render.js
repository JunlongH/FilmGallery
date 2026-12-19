/**
 * 批量渲染 API 路由
 * 
 * @module routes/batch-render
 * @description 批量 FilmLab 渲染 API
 */

const express = require('express');
const router = express.Router();
const path = require('path');
const { isPathAllowed } = require('../utils/path-security');
const db = require('../db');
const { renderToLibrary, renderToDirectory, getPresetParams, mergeParams } = require('../services/render-service');
const exportHistory = require('../services/export-history-service');
const jobStore = require('../services/batch-job-store');
const { isComputeEnabled } = require('../../packages/shared/serverCapabilities');
const { parseLUT } = require('../utils/lut-parser');

// LUT 文件存储目录
const { lutDir: LUT_DIR } = require('../config/paths');

// ============================================================================
// 任务管理
// ============================================================================

// 活跃任务存储 (内存中)
const activeJobs = new Map();

/**
 * 创建任务 ID
 */
function createJobId() {
  return `batch-render-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
}

/**
 * 获取照片列表
 */
async function getPhotosByScope(rollId, scope, photoIds = []) {
  return new Promise((resolve, reject) => {
    let sql, params;
    
    switch (scope) {
      case 'selected':
        if (!photoIds || photoIds.length === 0) {
          return resolve([]);
        }
        const placeholders = photoIds.map(() => '?').join(',');
        sql = `SELECT id, filename FROM photos WHERE roll_id = ? AND deleted_at IS NULL AND id IN (${placeholders})`;
        params = [rollId, ...photoIds];
        break;
        
      case 'all':
        sql = 'SELECT id, filename FROM photos WHERE roll_id = ? AND deleted_at IS NULL';
        params = [rollId];
        break;
        
      case 'no-positive':
        sql = 'SELECT id, filename FROM photos WHERE roll_id = ? AND deleted_at IS NULL AND (positive_rel_path IS NULL OR positive_rel_path = "")';
        params = [rollId];
        break;
        
      default:
        return resolve([]);
    }
    
    db.all(sql, params, (err, rows) => {
      if (err) reject(err);
      else resolve(rows || []);
    });
  });
}

/**
 * 获取渲染参数
 */
async function resolveParams(paramsSource) {
  if (!paramsSource) return {};
  
  switch (paramsSource.type) {
    case 'preset':
      if (paramsSource.presetId) {
        const presetParams = await getPresetParams(paramsSource.presetId);
        return mergeParams(presetParams || {}, paramsSource.overrides || {});
      }
      return paramsSource.overrides || {};
      
    case 'lut':
      // LUT 文件处理：加载并解析 LUT 文件
      if (paramsSource.lutPath) {
        try {
          const lutFilePath = path.join(LUT_DIR, paramsSource.lutPath);
          const lutData = await parseLUT(lutFilePath);
          return {
            lut1: {
              ...lutData,
              name: paramsSource.lutPath,
              intensity: paramsSource.lutIntensity || 1.0
            },
            lut1Intensity: paramsSource.lutIntensity || 1.0,
            ...paramsSource.overrides
          };
        } catch (e) {
          console.error('Failed to parse LUT file:', e);
          throw new Error(`LUT 文件解析失败: ${e.message}`);
        }
      }
      return paramsSource.overrides || {};
      
    case 'custom':
      return paramsSource.params || {};
      
    default:
      return {};
  }
}

/**
 * 执行批量渲染任务
 */
async function executeBatchJob(job) {
  const { id, photos, params } = job;
  for (let i = job.results.length; i < photos.length; i++) {
    while (job.status === 'paused') {
      await new Promise(resolve => setTimeout(resolve, 500));
    }
    if (activeJobs.get(id) !== job || job.status !== 'processing') return;
    const photo = photos[i];
    job.current = { photoId: photo.id, filename: photo.filename };
    job.processing = i + 1;
    await jobStore.checkpoint('render', job);
    try {
      const result = job.type === 'library'
        ? await renderToLibrary(photo.id, params)
        : await renderToDirectory(photo.id, params, job.outputDir, null, job.outputOptions);
      job.results.push({ photoId: photo.id, success: true, ...result });
      job.completed++;
    } catch (e) {
      console.error(`[BatchRender] Failed to render photo ${photo.id}:`, e.message);
      job.failed++;
      job.results.push({ photoId: photo.id, success: false, error: e.message });
      job.failedItems.push({ photoId: photo.id, error: e.message });
    }
    job.current = null;
    if (activeJobs.get(id) !== job) return;
    const append = { results: [job.results.at(-1)] };
    if (!job.results.at(-1).success) append.failedItems = [job.failedItems.at(-1)];
    await jobStore.checkpoint('render', job, { append });
  }
  while (job.status === 'paused' && activeJobs.get(id) === job) {
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  if (activeJobs.get(id) === job && job.status === 'processing') {
    job.status = job.failed ? 'partial' : 'completed';
    await jobStore.save('render', job);
    activeJobs.delete(id);
    await exportHistory.completeJob(id, job.completed, job.failed).catch(e => console.error('[BatchRender] History update failed:', e));
  }
}

const runningJobs = new Set();
function startJob(job) {
  if (runningJobs.has(job.id)) return;
  runningJobs.add(job.id);
  executeBatchJob(job).catch(async e => {
    console.error('[BatchRender] Job execution error:', e);
    if (activeJobs.get(job.id) !== job) return;
    job.status = 'failed';
    job.failedItems.push({ error: `任务执行或保存失败：${e.message}` });
    try {
      await jobStore.save('render', job);
      activeJobs.delete(job.id);
      await exportHistory.failJob(job.id, e.message);
    } catch (err) { console.error('[BatchRender] Failed to persist failure:', err); }
  }).finally(() => runningJobs.delete(job.id));
}

let recovery;
function recoverJobs() {
  if (recovery) return recovery;
  recovery = (async () => {
  const jobs = await jobStore.load('render', { statuses: ['processing', 'paused'] });
  for (const job of jobs) {
    if (runningJobs.has(job.id)) continue;
    activeJobs.set(job.id, job);
    if (!['processing', 'paused'].includes(job.status) || !isComputeEnabled()) continue;
    if (job.type === 'download' && !isPathAllowed(job.outputDir)) {
      job.status = 'failed';
      job.failedItems.push({ error: '输出目录不再允许访问' });
      await jobStore.save('render', job);
      activeJobs.delete(job.id);
      continue;
    }
    if (job.current) {
      const error = '渲染中断，输出状态未知；请检查后重试';
      job.results.push({ photoId: job.current.photoId, success: false, error });
      job.failedItems.push({ photoId: job.current.photoId, error });
      job.failed++;
      job.current = null;
      await jobStore.save('render', job);
    }
    startJob(job);
  }
  })().catch(err => { recovery = null; throw err; });
  return recovery;
}
router.use((req, res, next) => { recoverJobs().then(() => next(), next); });
router.param('jobId', (req, res, next, id) => {
  if (activeJobs.has(id)) return next();
  jobStore.get('render', id).then(job => { req.storedJob = job; next(); }, next);
});

// ============================================================================
// API 端点
// ============================================================================

/**
 * POST /api/batch-render/library
 * 创建批量渲染任务 (写入库)
 */
router.post('/library', async (req, res, next) => {
  try {
    const { rollId, scope, photoIds, paramsSource } = req.body;
    
    if (!rollId) {
      return res.status(400).json({ error: 'rollId is required' });
    }
    
    // 获取照片列表
    const photos = await getPhotosByScope(rollId, scope, photoIds);
    if (photos.length === 0) {
      return res.status(400).json({ error: 'No photos to process' });
    }
    
    // 解析参数
    const params = await resolveParams(paramsSource);
    
    // 创建任务
    const jobId = createJobId();
    const job = {
      id: jobId,
      type: 'library',
      rollId,
      photos,
      params,
      status: 'processing',
      total: photos.length,
      completed: 0,
      failed: 0,
      processing: 0,
      current: null,
      results: [],
      failedItems: [],
      createdAt: new Date().toISOString()
    };
    
    await jobStore.save('render', job);
    activeJobs.set(jobId, job);
    
    // 记录到历史
    await exportHistory.recordJob({
      jobId,
      jobType: 'render',
      rollId,
      totalPhotos: photos.length,
      outputDir: null,
      params: { type: 'library', paramsSource }
    });
    
    startJob(job);

    res.json({
      jobId,
      totalPhotos: photos.length,
      status: 'processing'
    });
  } catch (e) {
    console.error('[BatchRender] Create library job error:', e);
    next(e);
  }
});

/**
 * POST /api/batch-render/download
 * 创建批量渲染任务 (下载到目录)
 */
router.post('/download', async (req, res, next) => {
  try {
    const { rollId, scope, photoIds, paramsSource, outputDir, format, quality, maxWidth, namingPattern, exclusive } = req.body;
    
    if (!rollId) {
      return res.status(400).json({ error: 'rollId is required' });
    }
    if (!outputDir) {
      return res.status(400).json({ error: 'outputDir is required' });
    }
    
    if (!isPathAllowed(outputDir)) {
      return res.status(403).json({ error: 'outputDir is not in an allowed location' });
    }

    // 获取照片列表
    const photos = await getPhotosByScope(rollId, scope, photoIds);
    if (photos.length === 0) {
      return res.status(400).json({ error: 'No photos to process' });
    }
    
    // 解析参数
    const params = await resolveParams(paramsSource);
    
    // 创建任务
    const jobId = createJobId();
    const job = {
      id: jobId,
      type: 'download',
      rollId,
      photos,
      params,
      outputDir,
      outputOptions: { format: format || 'jpeg', quality: quality || 95, maxWidth, exclusive: !!exclusive },
      status: 'processing',
      total: photos.length,
      completed: 0,
      failed: 0,
      processing: 0,
      current: null,
      results: [],
      failedItems: [],
      createdAt: new Date().toISOString()
    };
    
    await jobStore.save('render', job);
    activeJobs.set(jobId, job);
    
    // 记录到历史
    await exportHistory.recordJob({
      jobId,
      jobType: 'render',
      rollId,
      totalPhotos: photos.length,
      outputDir,
      params: { type: 'download', paramsSource, format, quality }
    });
    
    startJob(job);

    res.json({
      jobId,
      totalPhotos: photos.length,
      outputDir,
      status: 'processing'
    });
  } catch (e) {
    console.error('[BatchRender] Create download job error:', e);
    next(e);
  }
});

/**
 * GET /api/batch-render/:jobId/progress
 * 查询任务进度
 */
router.get('/:jobId/progress', (req, res, next) => {
  const { jobId } = req.params;
  const job = activeJobs.get(jobId) || req.storedJob;
  
  if (!job) {
    return res.status(404).json({ error: 'Job not found' });
  }
  
  res.json({
    jobId: job.id,
    status: job.status,
    total: job.total,
    completed: job.completed,
    failed: job.failed,
    processing: job.processing,
    current: job.current,
    failedItems: job.failedItems
  });
});

/**
 * POST /api/batch-render/:jobId/cancel
 * 取消任务
 */
router.post('/:jobId/cancel', async (req, res, next) => {
  const { jobId } = req.params;
  const job = activeJobs.get(jobId) || req.storedJob;
  
  if (!job) {
    return res.status(404).json({ error: 'Job not found' });
  }
  
  job.status = 'cancelled';
  try { await jobStore.save('render', job); } catch (e) { return next(e); }
  res.json({ ok: true, status: 'cancelled' });
});

/**
 * POST /api/batch-render/:jobId/pause
 * 暂停任务
 */
router.post('/:jobId/pause', async (req, res, next) => {
  const { jobId } = req.params;
  const job = activeJobs.get(jobId) || req.storedJob;
  
  if (!job) {
    return res.status(404).json({ error: 'Job not found' });
  }
  
  if (job.status === 'processing') {
    job.status = 'paused';
  }
  
  try { await jobStore.save('render', job); } catch (e) { return next(e); }
  res.json({ ok: true, status: job.status });
});

/**
 * POST /api/batch-render/:jobId/resume
 * 恢复任务
 */
router.post('/:jobId/resume', async (req, res, next) => {
  const { jobId } = req.params;
  const job = activeJobs.get(jobId) || req.storedJob;
  
  if (!job) {
    return res.status(404).json({ error: 'Job not found' });
  }
  
  if (job.status === 'paused') {
    job.status = 'processing';
  }
  
  try { await jobStore.save('render', job); } catch (e) { return next(e); }
  res.json({ ok: true, status: job.status });
});

/**
 * GET /api/batch-render/jobs
 * 获取所有活跃任务
 */
router.get('/jobs', async (req, res, next) => {
  let stored;
  try { stored = await jobStore.load('render', { limit: 100 }); } catch (e) { return next(e); }
  const jobs = stored.map(job => ({
    jobId: job.id,
    type: job.type,
    status: job.status,
    total: job.total,
    completed: job.completed,
    failed: job.failed,
    createdAt: job.createdAt
  }));
  
  res.json({ jobs });
});

/**
 * DELETE /api/batch-render/:jobId
 * 删除任务记录
 */
router.delete('/:jobId', async (req, res, next) => {
  const { jobId } = req.params;
  const job = activeJobs.get(jobId) || req.storedJob;
  
  if (!job) {
    return res.status(404).json({ error: 'Job not found' });
  }
  
  // 先取消正在执行的任务
  if (job.status === 'processing' || job.status === 'paused') {
    job.status = 'cancelled';
  }
  
  activeJobs.delete(jobId);
  try { await jobStore.remove('render', jobId); } catch (e) { return next(e); }
  res.json({ ok: true });
});

router.recoverJobs = recoverJobs;
module.exports = router;
