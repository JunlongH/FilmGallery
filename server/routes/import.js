/**
 * 外部正片导入 API 路由
 * 
 * @module routes/import
 * @description 导入外部软件处理的正片并与底片匹配
 */

const express = require('express');
const router = express.Router();
const { asyncHandler } = require('../utils/async-handler');
const jobs = require('../services/import-job-runner');
const { isPathAllowed } = require('../utils/path-security');
const {
  MATCH_STRATEGY,
  MATCH_STATUS,
  CONFLICT_RESOLUTION,
  previewImport,
  updateManualMatch,
  getPhotosForRoll
} = require('../services/import-service');

// Deny any source path outside the allow-list (defense-in-depth against
// arbitrary file read via /api/import).
function filterAllowedPaths(filePaths) {
  if (!Array.isArray(filePaths)) return [];
  return filePaths.filter(p => typeof p === 'string' && isPathAllowed(p));
}

/**
 * POST /api/import/preview
 * 预览导入匹配结果
 */
router.post('/preview', async (req, res, next) => {
  try {
    const { rollId, filePaths, strategy = 'filename' } = req.body;
    
    if (!rollId) {
      return res.status(400).json({ error: 'rollId is required' });
    }
    if (!filePaths || !Array.isArray(filePaths) || filePaths.length === 0) {
      return res.status(400).json({ error: 'filePaths is required and must be a non-empty array' });
    }

    // SECURITY: only allow paths within configured allow-lists
    const safePaths = filterAllowedPaths(filePaths);
    if (safePaths.length === 0) {
      return res.status(403).json({ error: 'No accessible paths in filePaths' });
    }

    const result = await previewImport(rollId, safePaths, strategy);
    res.json(result);
  } catch (e) {
    console.error('[Import] Preview error:', e);
    next(e);
  }
});

/**
 * POST /api/import/manual-match
 * 更新手动匹配
 */
router.post('/manual-match', async (req, res, next) => {
  try {
    const { rollId, matches, fileIndex, photoId } = req.body;
    
    if (!rollId || !matches || fileIndex === undefined) {
      return res.status(400).json({ error: 'rollId, matches, and fileIndex are required' });
    }
    
    const photos = await getPhotosForRoll(rollId);
    const updated = updateManualMatch(matches, fileIndex, photoId, photos);
    
    // 重新计算统计
    const stats = {
      total: updated.length,
      matched: updated.filter(m => m.status === MATCH_STATUS.MATCHED).length,
      conflict: updated.filter(m => m.status === MATCH_STATUS.CONFLICT).length,
      unmatched: updated.filter(m => 
        m.status === MATCH_STATUS.UNMATCHED || 
        m.status === MATCH_STATUS.NO_NEGATIVE
      ).length
    };
    
    res.json({
      success: true,
      matches: updated,
      stats,
      unmatchedPhotos: photos.filter(p => 
        !updated.some(m => m.photoId === p.id)
      ).map(p => ({
        id: p.id,
        frameNumber: p.frame_number,
        filename: p.filename,
        hasPositive: !!p.positive_rel_path
      }))
    });
  } catch (e) {
    console.error('[Import] Manual match error:', e);
    next(e);
  }
});

/**
 * POST /api/import/execute
 * 执行导入
 */
router.post('/execute', async (req, res, next) => {
  try {
    const { 
      rollId, 
      matches, 
      conflictResolution = 'overwrite' 
    } = req.body;
    
    if (!rollId) {
      return res.status(400).json({ error: 'rollId is required' });
    }
    if (!matches || !Array.isArray(matches)) {
      return res.status(400).json({ error: 'matches is required and must be an array' });
    }

    // SECURITY: reject any match whose source path is outside the allow-list
    if (!matches.every(m => m && typeof m.file === 'string')) {
      return res.status(400).json({ error: 'Invalid import match' });
    }
    const blockedMatch = matches.find(m => m && m.file && !isPathAllowed(m.file));
    if (blockedMatch) {
      return res.status(403).json({ error: 'A source path is not accessible' });
    }

    if (!Number.isSafeInteger(Number(rollId)) || Number(rollId) <= 0 ||
        !matches.every(m => m.photoId == null || (Number.isSafeInteger(Number(m.photoId)) && Number(m.photoId) > 0))) {
      return res.status(400).json({ error: 'Invalid roll or photo identifier' });
    }
    res.json(await jobs.create(rollId, matches, conflictResolution));
  } catch (e) {
    console.error('[Import] Execute error:', e);
    next(e);
  }
});

/**
 * GET /api/import/:jobId/progress
 * 查询任务进度
 */
router.get('/:jobId/progress', asyncHandler(async (req, res) => {
  const { jobId } = req.params;
  const job = await jobs.get(jobId);
  
  if (!job) {
    return res.status(404).json({ error: 'Job not found' });
  }
  
  res.json({
    jobId: job.id,
    status: job.status,
    total: job.total,
    completed: job.completed,
    failed: job.failed,
    skipped: job.skipped,
    current: job.current ? { photoId: job.current.photoId, filename: job.current.filename } : null,
    results: ['completed', 'partial', 'cancelled'].includes(job.status) ? job.results : undefined,
    errors: job.errors.length > 0 ? job.errors : undefined,
    error: job.error
  });
}));

/**
 * POST /api/import/:jobId/cancel
 * 取消任务（标记为取消，实际复制可能无法中断）
 */
router.post('/:jobId/cancel', asyncHandler(async (req, res) => {
  const { jobId } = req.params;
  const job = await jobs.cancel(jobId);
  if (!job) return res.status(404).json({ error: 'Job not found' });
  res.json({ ok: true, status: job.status });
}));

router.post('/:jobId/retry', asyncHandler(async (req, res) => {
  res.json(await jobs.retry(req.params.jobId));
}));

/**
 * DELETE /api/import/:jobId
 * 删除任务记录
 */
router.delete('/:jobId', asyncHandler(async (req, res) => {
  const { jobId } = req.params;
  
  const removed = await jobs.remove(jobId);
  if (!removed) return res.status(404).json({ error: 'Job not found' });
  res.json({ ok: true });
}));

/**
 * GET /api/import/strategies
 * 获取可用的匹配策略
 */
router.get('/strategies', (req, res) => {
  res.json({
    strategies: [
      { 
        id: MATCH_STRATEGY.FILENAME, 
        name: '文件名匹配', 
        description: '根据文件名匹配（去除扩展名和常见后缀后比较）',
        recommended: true
      },
      { 
        id: MATCH_STRATEGY.FRAME, 
        name: '帧号顺序匹配', 
        description: '按文件排序顺序与帧号对应' 
      },
      { 
        id: MATCH_STRATEGY.MANUAL, 
        name: '手动匹配', 
        description: '手动指定每个文件对应的照片' 
      }
    ]
  });
});

router.recoverJobs = jobs.recoverJobs;
module.exports = router;
