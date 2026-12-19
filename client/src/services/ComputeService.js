/**
 * Compute Service - 混合模式计算抽象层
 * 
 * 当连接到 NAS 服务器时，计算密集型任务需要在本地执行。
 * 此模块检测服务器能力并智能路由请求。
 * 
 * 渲染回退顺序：
 * 1. 服务器渲染（standalone 模式）
 * 2. 本地 GPU 渲染（Electron + WebGL）
 * 3. 本地 CPU 渲染（RenderCore 纯 JavaScript）
 */

import { getApiBase, authFetch } from '../api';
import { getAuthToken, getAuthSessionId } from '../api/core';
import CpuRenderService from './CpuRenderService';
import { getEffectiveInverted, isRawFile } from '@filmgallery/shared';

// 缓存服务器能力
let capabilityCache = null;
const CAPABILITY_CACHE_MS = 60000; // 1分钟缓存
const CAPABILITY_NEGATIVE_CACHE_MS = 10000; // 探测失败时的负缓存（避免热路径重复 fetch）

const currentComputeContext = () => `${getApiBase()}|${getAuthToken()}`;

// 格式 → MIME 映射（三处渲染路径共用，避免漂移）
const FORMAT_MIME = {
  jpeg: 'image/jpeg',
  jpg: 'image/jpeg',
  png: 'image/png',
  tiff: 'image/tiff',
  tiff16: 'image/tiff',
};

// 预览请求序号（防竞态：仅最新请求的结果被采用）
let previewRequestSeq = 0;

/**
 * 发起带序号守卫的预览调用：仅当这是最新请求时才返回结果，
 * 否则返回 { ok: false, stale: true }，调用方应丢弃。
 */
export async function smartFilmlabPreviewLatest(args) {
  const seq = ++previewRequestSeq;
  const result = await smartFilmlabPreview(args);
  if (seq !== previewRequestSeq) {
    return { ok: false, stale: true, error: 'superseded by newer preview request' };
  }
  return result;
}

// 进度回调注册表
const progressCallbacks = new Map();
let progressCallbackId = 0;

// 错误类型定义
export const ComputeErrorCodes = {
  NO_GPU_PROCESSOR: 'E_NO_GPU_PROCESSOR',
  PHOTO_NOT_FOUND: 'E_PHOTO_NOT_FOUND',
  SERVER_UNAVAILABLE: 'E_SERVER_UNAVAILABLE',
  NAS_NO_COMPUTE: 'E_NAS_NO_COMPUTE',
  UPLOAD_FAILED: 'E_UPLOAD_FAILED',
  PROCESSING_FAILED: 'E_PROCESSING_FAILED',
  NETWORK_ERROR: 'E_NETWORK_ERROR',
  TIMEOUT: 'E_TIMEOUT'
};

/**
 * 创建标准化错误对象
 */
export function createError(code, message, details = {}) {
  return {
    ok: false,
    error: message,
    code,
    details,
    timestamp: Date.now()
  };
}

/**
 * 获取服务器能力（带缓存）
 */
export async function getServerCapabilities() {
  const context = currentComputeContext();
  if (capabilityCache?.context === context && capabilityCache.expires > Date.now()) {
    return capabilityCache.result;
  }
  const entry = { context, expires: Infinity };
  capabilityCache = entry;
  entry.result = discoverCapabilities(getApiBase(), entry);
  return entry.result;
}

async function discoverCapabilities(apiBase, entry) {
  try {
    const res = await authFetch(`${apiBase}/api/discover`, { signal: AbortSignal.timeout(6000) });
    if (res.ok) {
      const data = await res.json();
      entry.expires = Date.now() + CAPABILITY_CACHE_MS;
      return {
        mode: data.mode || 'standalone',
        compute: data.capabilities?.compute ?? (data.mode !== 'nas'),
        // 与服务端 schema 对齐（data/compute/storage），保留旧字段名兼容
        database: data.capabilities?.data ?? data.capabilities?.database ?? true,
        files: data.capabilities?.storage ?? data.capabilities?.files ?? true,
        digital: data.capabilities?.digital ?? true,
        version: data.version
      };
    }
  } catch (e) {
    console.warn('[ComputeService] Failed to fetch capabilities:', e);
  }

  // 探测失败：混合模式（NAS）下不能假设服务器有算力，默认本地处理；
  // 非混合模式按 standalone 处理（保持旧行为）。结果做短 TTL 负缓存。
  const fallback = {
    mode: isHybridMode() ? 'nas' : 'standalone',
    compute: !isHybridMode(),
    database: true,
    files: true
  };
  entry.expires = Date.now() + CAPABILITY_NEGATIVE_CACHE_MS;
  return fallback;
}

/**
 * 检查服务器是否支持计算功能
 */
export async function isComputeAvailable() {
  if (isHybridMode()) return false;
  const caps = await getServerCapabilities();
  return caps.compute === true;
}

/**
 * 检查是否处于混合模式（NAS + 本地算力）
 */
export function isHybridMode() {
  const isElectron = !!window.__electron;
  if (!isElectron) return false;
  
  // 检查配置的服务器模式
  // 这个值在 preload 阶段同步加载
  return window.__electron?.serverMode === 'hybrid';
}

/**
 * 获取本地 Electron GPU 处理器
 */
export function getLocalGpuProcessor() {
  if (!window.__electron?.filmlabGpuProcess) {
    return null;
  }
  return window.__electron.filmlabGpuProcess;
}

/**
 * 智能 FilmLab 预览
 * 混合模式只读取源文件，在本地解码预览；独立服务器支持代理渲染。
 */
export async function smartFilmlabPreview({ photoId, params, maxWidth = 1400, sourceType = 'original', signal, fineRawPreview = false }) {
  const apiBase = getApiBase();
  const session = getAuthSessionId();
  const sessionChanged = () => apiBase !== getApiBase() || session !== getAuthSessionId();
  const hasCompute = await isComputeAvailable();
  if (sessionChanged()) return { ok: false, error: 'session_changed' };
  
  // 如果服务器有计算能力，使用服务器
  if (hasCompute) {
    const resp = await authFetch(`${apiBase}/api/filmlab/preview`, {
      method: 'POST',
      headers: { 
        'Content-Type': 'application/json',
        'Cache-Control': 'no-cache'
      },
      body: JSON.stringify({ photoId, params, maxWidth, sourceType }),
      cache: 'no-store',
      signal
    });
    
    const ct = resp.headers.get('content-type') || '';
    if (resp.ok && ct.startsWith('image/')) {
      const blob = await resp.blob();
      if (sessionChanged()) return { ok: false, error: 'session_changed' };
      return { ok: true, blob, source: 'server' };
    }
    
    const message = await resp.text();
    let error;
    try { error = JSON.parse(message); } catch { error = {}; }
    if (resp.status !== 503 || error.code !== 'E_NAS_NO_COMPUTE') {
      return { ok: false, error: error.message || error.error || message || `HTTP ${resp.status}` };
    }
  }

  const imageUrl = await getPhotoImageUrl(photoId, sourceType, signal);
  if (!imageUrl) return { ok: false, error: `找不到所选图像源 (${sourceType})` };
  // An empty edit recipe is a decode-only proxy for the editor. Rendering it
  // through the tone pipeline would apply its highlight roll-off twice.
  const previewParams = params && Object.keys(params).length
    ? { ...params, inverted: getEffectiveInverted(sourceType, params.inverted) }
    : {};
  const result = await CpuRenderService.localCpuPreview({ imageUrl, params: previewParams, maxWidth, signal, fineRawPreview });
  if (sessionChanged()) return { ok: false, error: 'session_changed' };
  return result;
}

/**
 * 获取照片的图片 URL（SSOT：委托到 CpuRenderService.getPhotoImageUrl，消除两份重复实现）
 * @param {number} photoId - 照片 ID
 * @param {string} sourceType - 源类型: 'original' | 'negative' | 'positive'
 */
const getPhotoImageUrl = (photoId, sourceType = 'original', signal) =>
  CpuRenderService.getPhotoImageUrl(photoId, sourceType, signal);


// Check only the TIFF directory and sample widths; avoid copying a full scan into JS memory.
async function isRgb16Tiff(blob) {
  const read = async (start, size) => new DataView(await blob.slice(start, start + size).arrayBuffer());
  if (blob.size < 8) return false;
  const header = await read(0, 8);
  const order = header.getUint16(0);
  const little = order === 0x4949;
  if ((!little && order !== 0x4d4d) || header.getUint16(2, little) !== 42) return false;
  const offset = header.getUint32(4, little);
  if (offset < 8 || offset + 2 > blob.size) return false;
  const count = (await read(offset, 2)).getUint16(0, little);
  if (offset + 2 + count * 12 > blob.size) return false;
  const entries = await read(offset + 2, count * 12);
  for (let i = 0; i < entries.byteLength; i += 12) {
    if (entries.getUint16(i, little) !== 258) continue; // BitsPerSample
    if (entries.getUint16(i + 2, little) !== 3 || entries.getUint32(i + 4, little) !== 3) return false;
    const bitsOffset = entries.getUint32(i + 8, little);
    if (bitsOffset + 6 > blob.size) return false;
    const bits = await read(bitsOffset, 6);
    return [0, 2, 4].every(index => bits.getUint16(index, little) === 16);
  }
  return false;
}

/**
 * 智能渲染正片
 * 在混合模式下使用本地 GPU，否则使用服务器
 */
export async function smartRenderPositive(photoId, params, { format = 'jpeg', sourceType = 'original' } = {}) {
  if (!['jpeg', 'tiff16'].includes(format)) return { ok: false, error: 'Unsupported download format' };
  const expectedMime = format === 'jpeg' ? 'image/jpeg' : 'image/tiff';
  const contextKey = currentComputeContext();
  let result;
  const hasCompute = await isComputeAvailable();
  if (contextKey !== currentComputeContext()) return createError(ComputeErrorCodes.UPLOAD_FAILED, 'Server session changed');
  if (hasCompute) {
    const response = await authFetch(`${getApiBase()}/api/photos/${photoId}/render-positive`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ params, format, sourceType })
    });
    if (response.ok) {
      const blob = await response.blob();
      result = { ok: true, blob, contentType: blob.type, source: 'server' };
    } else {
      const error = await response.json().catch(() => ({}));
      if (response.status !== 503 || error.code !== 'E_NAS_NO_COMPUTE') {
        return { ok: false, error: error.message || error.error || `Render failed (HTTP ${response.status})` };
      }
    }
  }
  if (!result) {
    if (format === 'tiff16') return { ok: false, error: '当前渲染端无法输出 16 位 TIFF，请选择 JPEG。' };
    result = await localRenderPositive(photoId, params, { format, sourceType, contextKey });
  }
  if (contextKey !== currentComputeContext()) return createError(ComputeErrorCodes.UPLOAD_FAILED, 'Server session changed');
  if (!result.ok) return result;
  if (!result.blob || result.blob.type !== expectedMime) return { ok: false, error: '渲染结果格式与所选格式不符' };
  if (format === 'tiff16') {
    return await isRgb16Tiff(result.blob) ? result : { ok: false, error: '渲染结果不是 16 位 RGB TIFF' };
  }
  const header = new Uint8Array(await result.blob.slice(0, 3).arrayBuffer());
  return header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff
    ? result : { ok: false, error: '渲染结果不是 JPEG 图像' };
}

/**
 * 本地渲染正片（GPU 优先，CPU 回退）
 * 
 * 渲染顺序：
 * 1. 尝试 Electron GPU 渲染
 * 2. 失败则回退到 CPU 渲染（RenderCore）
 */
async function localRenderPositive(photoId, params, {
  format = 'jpeg', sourceType = 'original', outputDir, exclusive = false,
  quality, signal, contextKey = currentComputeContext(), preparedSource, onPersist
} = {}) {
  const isStale = () => signal?.aborted || contextKey !== currentComputeContext();
  const stopped = () => ({ ...createError(ComputeErrorCodes.UPLOAD_FAILED, '任务已取消或图库已切换'), retryable: false });
  if (isStale()) return stopped();
  const prefetched = preparedSource ? await preparedSource : null;
  if (isStale()) return stopped();
  const imageUrl = prefetched?.imageUrl || await getPhotoImageUrl(photoId, sourceType, signal);
  if (isStale()) return stopped();
  if (!imageUrl) return createError(ComputeErrorCodes.PHOTO_NOT_FOUND, `找不到所选图像源 (${sourceType})`);

  const recipe = { ...params, sourceType, inverted: getEffectiveInverted(sourceType, params?.inverted) };
  const gpuProcessor = format === 'jpeg' && !isRawFile(imageUrl) ? getLocalGpuProcessor() : null;
  let rendered;
  if (gpuProcessor) {
    try {
      const result = await gpuProcessor({
        params: Number.isFinite(quality) ? { ...recipe, jpegQuality: quality / 100 } : recipe,
        photoId, imageUrl, sourceType, apiBase: getApiBase(), authToken: getAuthToken(),
        previewMode: false, outputFormat: format, renderOnly: true,
      });
      if (isStale()) return stopped();
      const blob = result?.ok && (result.bytes
        ? new Blob([result.bytes], { type: result.contentType || FORMAT_MIME[format] })
        : result.blob);
      if (blob?.size) rendered = { ok: true, blob, contentType: blob.type, source: result.source || 'local-gpu' };
    } catch (error) {
      console.warn('[ComputeService] GPU render failed:', error.message);
    }
  }
  if (isStale()) return stopped();
  if (!rendered) {
    rendered = await CpuRenderService.localCpuRender({ imageUrl, params: recipe, format, maxWidth: 0, quality: Number.isFinite(quality) ? quality / 100 : undefined, signal, sourceResponse: prefetched?.response });
  }
  if (isStale()) return stopped();
  if (!rendered.ok || !outputDir) return rendered;
  const desktop = window.__electron;
  if (!desktop?.filmlabWriteExport) return createError(ComputeErrorCodes.UPLOAD_FAILED, '桌面文件写入器不可用');
  const ext = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/tiff': 'tiff' }[rendered.blob.type];
  if (!ext) return createError(ComputeErrorCodes.PROCESSING_FAILED, '无法识别导出格式');
  const bytes = await rendered.blob.arrayBuffer();
  if (isStale()) return stopped();

  const operationId = crypto.randomUUID();
  const cancelWrite = () => { desktop.filmlabCancelExport?.(operationId)?.catch(error => console.warn('[ComputeService] Cancel export:', error.message)); };
  signal?.addEventListener('abort', cancelWrite, { once: true });
  try {
    onPersist?.();
    const saved = await desktop.filmlabWriteExport({
      outputDir, filename: `filmlab_${photoId}.${ext}`, exclusive, operationId, bytes,
      apiBase: getApiBase(), authToken: getAuthToken()
    });
    if (!saved?.ok) return isStale() ? stopped() : createError(ComputeErrorCodes.UPLOAD_FAILED, saved?.error || '无法写入导出文件');
    return { ok: true, stored: false, filePath: saved.filePath, source: rendered.source, warning: rendered.warning, contentType: rendered.blob.type };
  } finally {
    signal?.removeEventListener('abort', cancelWrite);
  }
}

async function uploadRenderedExportToNas(blob, { directory, filename, id, signal, contextKey }) {
  if (!blob || !directory || !filename || !id) return createError(ComputeErrorCodes.UPLOAD_FAILED, 'Invalid NAS export request');
  if (contextKey !== `${getApiBase()}|${getAuthToken()}`) return createError(ComputeErrorCodes.UPLOAD_FAILED, 'Server session changed');
  const apiBase = getApiBase();
  const query = new URLSearchParams({ directory, filename, id });
  try {
    const response = await authFetch(`${apiBase}/api/export-storage?${query}`, {
      method: 'POST',
      headers: { 'Content-Type': blob.type || 'image/jpeg' },
      body: blob,
      signal
    });
    if (contextKey !== `${getApiBase()}|${getAuthToken()}`) return createError(ComputeErrorCodes.UPLOAD_FAILED, 'Server session changed');
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.ok) {
      return createError(ComputeErrorCodes.UPLOAD_FAILED, data.error || `NAS export failed: ${response.status}`, { status: response.status });
    }
    return { ok: true, filePath: data.filePath, filename: data.filename, source: 'remote-nas', stored: true };
  } catch (error) {
    return createError(ComputeErrorCodes.UPLOAD_FAILED, error.message || 'NAS export failed');
  }
}

/**
 * 清除能力缓存（配置变更后调用）
 */
export function clearCapabilityCache() {
  capabilityCache = null;
}

/**
 * 智能导出正片
 * 在混合模式下使用本地 GPU 渲染后上传，否则使用服务器
 * @param {number} photoId - 照片 ID
 * @param {object} params - FilmLab 参数
 * @param {object} options - 选项 (format, sourceType)
 * @returns {Promise<{ok: boolean, error?: string, photo?: object}>}
 */
export async function smartExportPositive(photoId, params, { format = 'jpeg', sourceType = 'original', preferLocal = false } = {}) {
  const contextKey = currentComputeContext();
  if (preferLocal) return localExportPositive(photoId, params, { format, sourceType, contextKey });
  const hasCompute = await isComputeAvailable();
  if (contextKey !== currentComputeContext()) return createError(ComputeErrorCodes.UPLOAD_FAILED, 'Server session changed');
  
  if (hasCompute) {
    // 服务器有计算能力，使用服务器导出
    const apiBase = getApiBase();
    try {
      const resp = await authFetch(`${apiBase}/api/filmlab/export`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ photoId, params, format, sourceType })
      });
      
      const data = await resp.json().catch(() => ({}));
      if (contextKey !== currentComputeContext()) return { ...createError(ComputeErrorCodes.UPLOAD_FAILED, '图库已切换，请在原图库查看结果'), retryable: false };
      if (resp.ok) {
        return { ok: true, ...data, source: 'server' };
      }
      
      // 检查是否是计算不可用错误
      if (resp.status === 503 && data.code === 'E_NAS_NO_COMPUTE') {
        return await localExportPositive(photoId, params, { format, sourceType, contextKey });
      }
      
      return { ok: false, error: data.message || data.error || `Server export failed: ${resp.status}` };
    } catch (e) {
      console.error('[ComputeService] Server export failed:', e);
      return { ok: false, error: e.message || 'Server export failed' };
    }
  }
  
  // 服务器无计算能力，使用本地处理
  return await localExportPositive(photoId, params, { format, sourceType, contextKey });
}

// Rendering may fall back to CPU. Persist the finished image exactly once, after
// verifying the request still belongs to the original server and account.
async function localExportPositive(photoId, params, { format = 'jpeg', sourceType = 'original', quality = 95, signal, contextKey = currentComputeContext(), preparedSource, onPersist } = {}) {
  const cancelled = () => signal?.aborted || contextKey !== currentComputeContext();
  if (cancelled()) return createError(ComputeErrorCodes.UPLOAD_FAILED, '任务已取消或服务器会话已切换');
  const rendered = await localRenderPositive(photoId, params, { format, sourceType, quality, signal, contextKey, preparedSource });
  if (!rendered.ok) return rendered;
  if (cancelled()) return createError(ComputeErrorCodes.UPLOAD_FAILED, '任务已取消或服务器会话已切换');
  onPersist?.();
  const uploaded = await uploadProcessedResult(rendered.blob, { photoId, signal });
  // The write may have committed even if its reply was lost. Never re-submit automatically.
  if (!uploaded.ok) return { ...uploaded, retryable: false };
  if (cancelled()) return { ...createError(ComputeErrorCodes.UPLOAD_FAILED, '服务器会话已切换，请在原图库查看结果'), retryable: false, uncertain: true };
  // Batch progress retains every result. Release the full-size encoded image once published.
  return { ok: true, source: rendered.source, contentType: rendered.blob.type, warning: rendered.warning,
    photo: uploaded.photo, filePath: uploaded.filePath, stored: true };
}

// ========================================
// Phase 3.4: 处理结果上传
// ========================================

/**
 * 上传处理结果到远程服务器
 * @param {Blob} blob - 处理后的图片 Blob
 * @param {Object} options - 上传选项
 * @returns {Promise<{ok: boolean, url?: string, error?: string}>}
 */
export async function uploadProcessedResult(blob, options = {}) {
  const { photoId } = options;
  
  if (!blob) {
    return createError(ComputeErrorCodes.PROCESSING_FAILED, 'No blob to upload');
  }
  
  try {
    if (!photoId) return createError(ComputeErrorCodes.UPLOAD_FAILED, 'photoId is required for library ingest');
    const apiBase = getApiBase();
    const formData = new FormData();
    const extension = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/tiff': 'tiff' }[blob.type];
    if (!extension) return createError(ComputeErrorCodes.PROCESSING_FAILED, 'Unsupported positive image format');
    formData.append('image', blob, `filmlab_${photoId}.${extension}`);
    const response = await authFetch(`${apiBase}/api/photos/${photoId}/ingest-positive`, {
      method: 'POST',
      body: formData, signal: options.signal
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.ok) {
      return { ...createError(ComputeErrorCodes.UPLOAD_FAILED, data.message || data.error || `HTTP ${response.status}`, { status: response.status }), uncertain: response.status >= 500 || (response.ok && data.ok !== true) };
    }
    return { ok: true, photo: data.photo, filePath: data.positive_abs_path || data.positive_rel_path, url: data.positive_rel_path, source: 'remote-upload' };
  } catch (e) {
    console.error('[ComputeService] Upload failed:', e);
    return { ...createError(ComputeErrorCodes.UPLOAD_FAILED, e.message), uncertain: true };
  }
}

/**
 * 智能处理并上传结果
 * 本地处理 + 上传到远程服务器
 */
export async function processAndUpload(photoId, params, options = {}) {
  const { 
    format = 'jpeg',
    quality = 95,
    sourceType = 'original',
    onProgress,
    uploadToServer = true,
    outputDir,
    exclusive = false, signal, contextKey, preparedSource, onPersist,
  } = options;
  
  // 阶段1: 本地处理
  if (onProgress) {
    onProgress({ phase: 'processing', percent: 0, message: '开始处理...' });
  }
  
  const result = uploadToServer
    ? await localExportPositive(photoId, params, { format, sourceType, quality, signal, contextKey, preparedSource, onPersist })
    : await localRenderPositive(photoId, params, { format, sourceType, outputDir, exclusive, quality, signal, contextKey, preparedSource, onPersist });
  
  if (!result.ok) {
    return result;
  }
  
  if (onProgress) {
    onProgress({ phase: 'processing', percent: 100, message: '处理完成' });
  }
  
  // 如果不需要上传，直接返回
  if (!uploadToServer) {
    return result;
  }
  
  if (onProgress) {
    onProgress({ phase: 'complete', percent: 100, message: '完成' });
  }
  return result;
}

// ========================================
// Phase 4.2: 进度反馈系统
// ========================================

/**
 * 注册进度回调
 * @param {string} taskId - 任务ID
 * @param {Function} callback - 进度回调函数
 * @returns {number} 回调ID
 */
export function registerProgressCallback(taskId, callback) {
  const id = ++progressCallbackId;
  progressCallbacks.set(id, { taskId, callback });
  return id;
}

/**
 * 取消注册进度回调
 * @param {number} callbackId - 回调ID
 */
export function unregisterProgressCallback(callbackId) {
  progressCallbacks.delete(callbackId);
}

/**
 * 触发进度更新
 * @param {string} taskId - 任务ID
 * @param {Object} progress - 进度信息
 */
export function emitProgress(taskId, progress) {
  for (const [, { taskId: tid, callback }] of progressCallbacks) {
    if (tid === taskId) {
      try {
        callback(progress);
      } catch (e) {
        console.warn('[ComputeService] Progress callback error:', e);
      }
    }
  }
}

/**
 * 创建带进度追踪的任务
 */
export function createProgressTask(taskId) {
  let currentPhase = 'init';
  let currentPercent = 0;
  
  return {
    taskId,
    
    update(phase, percent, message) {
      currentPhase = phase;
      currentPercent = percent;
      emitProgress(taskId, { phase, percent, message, timestamp: Date.now() });
    },
    
    getProgress() {
      return { phase: currentPhase, percent: currentPercent };
    },
    
    complete(result) {
      emitProgress(taskId, { 
        phase: 'complete', 
        percent: 100, 
        result,
        timestamp: Date.now() 
      });
    },
    
    error(err) {
      emitProgress(taskId, { 
        phase: 'error', 
        error: err,
        timestamp: Date.now() 
      });
    }
  };
}

// ========================================
// Phase 4.3: 批量处理支持
// ========================================

// Read only a bounded prefix before the decoder needs the source. An invalid
// Content-Length may leave an excess chunk, which is preserved for the decoder.
async function readAheadRawPrefix(response, valid) {
  const length = response.headers.get('content-length');
  const encoding = response.headers.get('content-encoding');
  const transferEncoding = response.headers.get('transfer-encoding');
  if (!length || !/^\d+$/.test(length) || Number(length) > 32 * 1024 * 1024 ||
      Number(length) === 0 || transferEncoding || (encoding && encoding.toLowerCase() !== 'identity') || !response.body?.getReader) return response;

  const reader = response.body.getReader();
  const prefix = new Uint8Array(Number(length));
  let used = 0, excess;
  while (used < prefix.length) {
    const part = await reader.read();
    if (!valid()) return response;
    if (part.done) return { ok: true, arrayBuffer: async () => prefix.slice(0, used).buffer };
    const count = Math.min(part.value.byteLength, prefix.length - used);
    prefix.set(part.value.subarray(0, count), used);
    used += count;
    if (count < part.value.byteLength) { excess = part.value.subarray(count); break; }
  }
  return { ok: true, async arrayBuffer() {
    const parts = [prefix];
    let size = prefix.byteLength;
    if (excess) { parts.push(excess); size += excess.byteLength; }
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      parts.push(part.value);
      size += part.value.byteLength;
    }
    if (parts.length === 1) return prefix.buffer;
    const all = new Uint8Array(size);
    let offset = 0;
    for (const part of parts) { all.set(part, offset); offset += part.byteLength; }
    return all.buffer;
  } };
}

/**
 * 批量处理照片
 * @param {Array} photoIds - 照片ID列表
 * @param {Object} params - 处理参数
 * @param {Object} options - 选项
 */
export async function batchProcess(photoIds, params, options = {}) {
  const {
    format = 'jpeg',
    concurrency: requestedConcurrency = 1,
    uploadToServer = true,
    onProgress,
    onItemComplete,
    onItemStart,
    signal,
    maxRetries = 1,
    outputDir, exclusive = false, nasDirectory, nasExportId, quality = 95,
  } = options;
  const contextKey = `${getApiBase()}|${getAuthToken()}`;
  const concurrency = Number.isFinite(requestedConcurrency) && requestedConcurrency >= 1 ? Math.floor(requestedConcurrency) : 1;
  
  const results = [];
  const total = photoIds.length;
  let completed = 0;
  let failed = 0;
  
  // 进度更新
  const updateProgress = () => {
    if (onProgress) {
      onProgress({
        total,
        completed,
        failed,
        percent: Math.round(((completed + failed) / total) * 100),
        current: completed + failed,
        status: signal?.aborted ? 'cancelled' : 'processing'
      });
    }
  };
  
  const nasStatusQuery = photoId => new URLSearchParams({
    directory: nasDirectory,
    filename: `filmlab_${photoId}.${format === 'tiff16' || format === 'png' ? 'png' : 'jpg'}`,
    id: `${nasExportId}-${photoId}`
  });

  // 处理单个照片
  const processOne = async (photoId, preparedSource, onPersist) => {
    if (signal?.aborted) return { photoId, ok: false, cancelled: true };
    onItemStart?.({ photoId });
    try {
      let result;
      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        if (signal?.aborted) return { photoId, ok: false, cancelled: true };
        if (nasDirectory) {
          if (contextKey !== `${getApiBase()}|${getAuthToken()}`) {
            result = createError(ComputeErrorCodes.UPLOAD_FAILED, 'Server session changed');
            break;
          }
          const nasId = `${nasExportId}-${photoId}`;
          const query = nasStatusQuery(photoId);
          const formatWarning = format === 'tiff16' ? 'TIFF16 not supported in CPU mode, using PNG as lossless alternative' : undefined;
          const prefetch = preparedSource ? await preparedSource : null;
          if (signal?.aborted || contextKey !== currentComputeContext()) {
            result = { ...createError(ComputeErrorCodes.UPLOAD_FAILED, '任务已取消或图库已切换'), retryable: false };
            break;
          }
          const statusResponse = prefetch?.statusResponse || await authFetch(`${getApiBase()}/api/export-storage/status?${query}`, { signal });
          const status = prefetch?.status || await statusResponse.json().catch(() => ({}));
          if (signal?.aborted || contextKey !== currentComputeContext()) {
            result = { ...createError(ComputeErrorCodes.UPLOAD_FAILED, '任务已取消或图库已切换'), retryable: false };
            break;
          }
          if (!statusResponse.ok || status.ok === false || typeof status.found !== 'boolean') {
            result = createError(ComputeErrorCodes.UPLOAD_FAILED, status.error || `NAS export status failed: ${statusResponse.status}`, { status: statusResponse.status });
          } else if (status.found) {
            result = { ok: true, filePath: status.filePath, filename: status.filename, source: 'remote-nas', stored: true, resumed: true, warning: formatWarning };
          } else {
            const rendered = await localRenderPositive(photoId, params, { format, quality, signal, contextKey, preparedSource });
            if (!rendered?.ok || !rendered.blob) {
              result = rendered || createError(ComputeErrorCodes.PROCESSING_FAILED, 'Render failed');
            } else {
              const extension = rendered.contentType === 'image/tiff' ? 'tiff' : rendered.contentType === 'image/png' ? 'png' : 'jpg';
              const filename = `filmlab_${photoId}.${extension}`;
              onPersist?.();
              const upload = await uploadRenderedExportToNas(rendered.blob, {
                directory: nasDirectory,
                filename,
                id: nasId,
                signal,
                contextKey
              });
              result = { ...upload, warning: rendered.warning || formatWarning };
            }
          }
        } else {
          result = await processAndUpload(photoId, params, { format, uploadToServer, outputDir, exclusive, quality, signal, contextKey, preparedSource, onPersist });
        }
        if (result.ok || result.retryable === false || attempt === maxRetries || signal?.aborted) break;
        preparedSource = undefined;
      }
      
      if (result.ok) {
        completed++;
      } else {
        failed++;
      }
      
      if (onItemComplete) {
        onItemComplete({ photoId, result });
      }
      
      updateProgress();
      return { photoId, ...result };
    } catch (e) {
      failed++;
      const result = {
        photoId,
        ok: false,
        error: e.message,
        code: ComputeErrorCodes.PROCESSING_FAILED
      };
      onItemComplete?.({ photoId, result });
      updateProgress();
      return result;
    }
  };
  
  // At most one compressed RAW source is read ahead; decoding remains serial.
  if (concurrency === 1) {
    let nextSource;
    try {
      for (let i = 0; i < photoIds.length && !signal?.aborted; i++) {
        const source = nextSource;
        nextSource = undefined;
        const prefetch = () => {
          if (nextSource || i + 1 >= photoIds.length || signal?.aborted || contextKey !== currentComputeContext()) return;
          const controller = new AbortController();
          const cancel = () => controller.abort();
          signal?.addEventListener('abort', cancel, { once: true });
          window.addEventListener?.('fg-auth-token-changed', cancel);
          window.addEventListener?.('fg-server-changing', cancel);
          const dispose = () => {
            signal?.removeEventListener('abort', cancel);
            window.removeEventListener?.('fg-auth-token-changed', cancel);
            window.removeEventListener?.('fg-server-changing', cancel);
            controller.abort();
          };
          const promise = (async () => {
            const valid = () => !controller.signal.aborted && contextKey === currentComputeContext();
            if (!valid()) return null;
            const nextId = photoIds[i + 1];
            let statusResponse, status;
            if (nasDirectory) {
              const query = nasStatusQuery(nextId);
              statusResponse = await authFetch(`${getApiBase()}/api/export-storage/status?${query}`, { signal: controller.signal });
              status = await statusResponse.json().catch(() => ({}));
              if (!valid() || !statusResponse.ok || status.ok !== true || status.found !== false) return { statusResponse, status };
            }
            const imageUrl = await getPhotoImageUrl(nextId, 'original', controller.signal);
            if (!valid() || !imageUrl || !isRawFile(imageUrl)) return { imageUrl, statusResponse, status };
            const response = await authFetch(imageUrl, { signal: controller.signal });
            if (!valid()) return null;
            if (!response.ok) { await response.body?.cancel(); return { imageUrl, statusResponse, status }; }
            const preparedResponse = await readAheadRawPrefix(response, valid);
            if (!valid()) return null;
            return { imageUrl, response: preparedResponse, statusResponse, status };
          })().catch(() => null);
          nextSource = { promise, dispose };
        };
        try {
          const result = await processOne(photoIds[i], source?.promise, prefetch);
          results.push(result);
        } finally {
          source?.dispose();
        }
      }
    } finally {
      nextSource?.dispose();
    }
  } else {
    for (let i = 0; i < photoIds.length; i += concurrency) {
      if (signal?.aborted) break;
      const batch = photoIds.slice(i, i + concurrency);
      results.push(...await Promise.all(batch.map(id => processOne(id))));
    }
  }
  
  return {
    ok: failed === 0 && !signal?.aborted,
    status: signal?.aborted ? 'cancelled' : 'completed',
    total,
    completed,
    failed,
    results
  };
}

const ComputeService = {
  // 能力检测
  getServerCapabilities,
  isComputeAvailable,
  isHybridMode,
  getLocalGpuProcessor,
  clearCapabilityCache,
  
  // 智能处理
  smartFilmlabPreview,
  smartFilmlabPreviewLatest,
  smartRenderPositive,
  smartExportPositive,
  
  // 上传
  uploadProcessedResult,
  processAndUpload,
  
  // 进度系统
  registerProgressCallback,
  unregisterProgressCallback,
  emitProgress,
  createProgressTask,
  
  // 批量处理
  batchProcess,
  
  // 错误码
  ComputeErrorCodes
};

export default ComputeService;
