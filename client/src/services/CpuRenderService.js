/**
 * CPU Render Service - 本地 CPU 渲染服务
 * 
 * 当 GPU 不可用时，使用 RenderCore 进行纯 JavaScript CPU 渲染。
 * 此模块提供与 GPU 渲染相同的接口，确保渲染结果一致性。
 * 
 * @module CpuRenderService
 * @since 2026-01-31
 */

import { RenderCore, processCanvasChunkedSync, processBlock, PREVIEW_MAX_WIDTH_CLIENT, EXPORT_MAX_WIDTH, stableSerializeParams, getStrictSourcePath, requiresServerDecode, detectFileType, storedJpegParts } from '@filmgallery/shared';
import { getApiBase, authFetch, buildUploadUrl } from '../api';
import { getAuthSessionId } from '../api/core';
import JpegEncoder from './jpegEncoder.worker?worker&inline';

const _yieldChannel = typeof MessageChannel !== 'undefined' 
  ? new MessageChannel() 
  : null;
const pendingYields = [];
if (_yieldChannel) _yieldChannel.port1.onmessage = () => pendingYields.shift()?.();
const _yieldToMain = _yieldChannel 
  ? () => new Promise(resolve => {
      pendingYields.push(resolve);
      _yieldChannel.port2.postMessage(null);
    })
  : () => new Promise(resolve => setTimeout(resolve, 0));

// ============================================================================
// 常量定义
// ============================================================================

// P1-22: 从 shared 导入避免漂移（旧本地常量：PREVIEW_MAX_WIDTH=1400, EXPORT_MAX_WIDTH=4000
// 与 shared PREVIEW_MAX_WIDTH_CLIENT=1200, EXPORT_MAX_WIDTH=8000 不一致）
const PREVIEW_MAX_WIDTH = PREVIEW_MAX_WIDTH_CLIENT;
const JPEG_QUALITY = 0.95;
const JPEG_HQ_QUALITY = 1.0;
const JPEG_WORKER_MIN_PIXELS = 1024 * 1024;

// ============================================================================
// 图像加载工具
// ============================================================================

/**
 * 加载图片到 Canvas
 * @param {string} imageUrl - 图片 URL
 * @param {number|null} maxWidth - 最大宽度限制（null 表示不限制）
 * @returns {Promise<{canvas, ctx, width, height, originalWidth, originalHeight, image}>}
 */
export async function prepareFilmSourceBlob(blob) {
  const signature = new Uint8Array(await blob.slice(0, 2).arrayBuffer());
  if (signature[0] !== 0xff || signature[1] !== 0xd8) return { blob };
  const parts = storedJpegParts(new Uint8Array(await blob.arrayBuffer()));
  return { blob: parts.length === 1 ? blob : new Blob(parts, { type: 'image/jpeg' }), decoderOffset: 0 };
}

export async function loadImageToCanvas(imageUrl, maxWidth = null, signal, { alpha = true, autoOrient = false, boundLongEdge = false, fineRawPreview = false, sourceResponse } = {}) {
  signal?.throwIfAborted();
  if (/^(blob:|data:)/i.test(imageUrl)) return loadBrowserImage(imageUrl, maxWidth, alpha, boundLongEdge, signal);
  const response = sourceResponse || await authFetch(imageUrl, { signal });
  if (!response.ok) throw new Error(`读取图像失败 (HTTP ${response.status})`);
  if (requiresServerDecode(imageUrl)) {
    const { decodeFilmSource } = await import('./filmSourceDecode');
    return decodeFilmSource(await response.arrayBuffer(), detectFileType(imageUrl), maxWidth, signal, alpha, { autoOrient, boundLongEdge, fineRawPreview });
  }
  const input = await response.blob();
  const { blob, decoderOffset } = autoOrient ? { blob: input } : await prepareFilmSourceBlob(input);
  const objectUrl = URL.createObjectURL(blob);
  try {
    return { ...await loadBrowserImage(objectUrl, maxWidth, alpha, boundLongEdge, signal), decoderOffset };
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

function loadBrowserImage(imageUrl, maxWidth, alpha, boundLongEdge, signal) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    
    // 设置超时
    const stop = error => {
      cleanup();
      img.removeAttribute('src');
      reject(error);
    };
    const abort = () => stop(signal.reason);
    const timeout = setTimeout(() => stop(new Error('Image load timeout')), 30000);
    const cleanup = () => {
      clearTimeout(timeout);
      img.onload = null;
      img.onerror = null;
      signal?.removeEventListener('abort', abort);
    };
    signal?.addEventListener('abort', abort, { once: true });

    img.onload = () => {
      cleanup();
      try {
        const edge = boundLongEdge ? Math.max(img.width, img.height) : img.width;
        const scale = maxWidth ? Math.min(1, maxWidth / edge) : 1;
        const w = Math.max(1, Math.round(img.width * scale));
        const h = Math.max(1, Math.round(img.height * scale));

        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d', { willReadFrequently: true, colorSpace: 'srgb', alpha });
        if (!ctx) throw new Error('无法为此图像分配画布');
        ctx.drawImage(img, 0, 0, w, h);

        resolve({
          canvas,
          ctx,
          width: w,
          height: h,
          originalWidth: img.width,
          originalHeight: img.height,
          image: img
        });
      } catch (error) {
        reject(error);
      }
    };
    
    img.onerror = () => stop(new Error('读取图像失败'));
    
    img.src = imageUrl;
  });
}

// ============================================================================
// 几何变换工具
// ============================================================================

/**
 * 应用几何变换（旋转 + 裁剪）
 * @param {HTMLCanvasElement} sourceCanvas - 源 Canvas
 * @param {Object} params - 参数对象
 * @returns {HTMLCanvasElement} 变换后的 Canvas
 */
export function applyGeometry(sourceCanvas, params) {
  // P0-5: 补 rotationOffset（FilmLab.jsx 所有几何用 rotation+orientation+rotationOffset）
  // 旧实现漏 rotationOffset，CPU fallback 旋转角度与 GPU/主路径不一致
  const rotation = (params.rotation || 0) + (params.orientation || 0) + (params.rotationOffset || 0);
  const cropRect = params.cropRect || { x: 0, y: 0, w: 1, h: 1 };
  
  // 无需变换的情况
  if (rotation === 0 && 
      cropRect.x === 0 && cropRect.y === 0 && 
      cropRect.w === 1 && cropRect.h === 1) {
    return sourceCanvas;
  }
  
  const rad = (rotation * Math.PI) / 180;
  const sin = Math.abs(Math.sin(rad));
  const cos = Math.abs(Math.cos(rad));
  
  const srcW = sourceCanvas.width;
  const srcH = sourceCanvas.height;
  const rotatedW = srcW * cos + srcH * sin;
  const rotatedH = srcW * sin + srcH * cos;
  
  // 计算裁剪区域（像素坐标）
  let cropX = Math.round(cropRect.x * rotatedW);
  let cropY = Math.round(cropRect.y * rotatedH);
  let cropW = Math.max(1, Math.round(cropRect.w * rotatedW));
  let cropH = Math.max(1, Math.round(cropRect.h * rotatedH));
  
  // 边界检查
  cropX = Math.max(0, Math.min(cropX, Math.round(rotatedW) - 1));
  cropY = Math.max(0, Math.min(cropY, Math.round(rotatedH) - 1));
  cropW = Math.min(cropW, Math.round(rotatedW) - cropX);
  cropH = Math.min(cropH, Math.round(rotatedH) - cropY);
  
  const outCanvas = document.createElement('canvas');
  outCanvas.width = cropW;
  outCanvas.height = cropH;
  const ctx = outCanvas.getContext('2d');
  
  ctx.save();
  ctx.translate(-cropX, -cropY);
  ctx.translate(rotatedW / 2, rotatedH / 2);
  ctx.rotate(rad);
  ctx.drawImage(sourceCanvas, -srcW / 2, -srcH / 2);
  ctx.restore();
  
  return outCanvas;
}

// P1-14: 模块级 RenderCore 缓存 —— 避免每次 processCanvasWithRenderCore* 都 new + prepareLUTs
// 单条目缓存（LRU）：params 序列化键相同则复用，不同则重建。旧实例由 GC 回收。
let _cachedRenderCore = null;
let _cachedRenderCoreKey = '';

function getCachedRenderCore(params) {
  // Compare immutable LUT buffers by identity. Serializing two 65³ arrays
  // on every slider change is expensive, and a sampled hash can miss edits.
  const slotSettings = lut => lut && { ...lut, data: null };
  const key = stableSerializeParams({ ...params, lut1: slotSettings(params.lut1), lut2: slotSettings(params.lut2) });
  if (!_cachedRenderCore || _cachedRenderCoreKey !== key ||
      _cachedRenderCore.params.lut1?.data !== params.lut1?.data ||
      _cachedRenderCore.params.lut2?.data !== params.lut2?.data) {
    _cachedRenderCore = new RenderCore(params);
    _cachedRenderCore.prepareLUTs();
    _cachedRenderCoreKey = key;
  }
  return _cachedRenderCore;
}

// ============================================================================
// RenderCore 像素处理
// ============================================================================

/**
 * 使用 RenderCore 处理 Canvas 像素 (Float Pipeline)
 * Uses processPixelFloat() for consistency with GPU and server rendering.
 * Input pixels are treated as sRGB 8-bit, linearized internally.
 *
 * @param {HTMLCanvasElement} canvas - 要处理的 Canvas
 * @param {Object} params - RenderCore 参数
 * @returns {HTMLCanvasElement} 处理后的 Canvas（同一个）
 */
export function processCanvasWithRenderCore(canvas, params) {
  // SSOT 循环逻辑在 packages/shared/renderChunked.js（chunkRows=全图 = 同步单块）
  // P1-14: 复用 RenderCore 实例（getCachedRenderCore 内部按 params key 缓存）
  const core = getCachedRenderCore(params);
  processCanvasChunkedSync(canvas, params, { chunkRows: canvas.height || 64, core });
  return canvas;
}

/**
 * 异步分块处理 Canvas（与 processCanvasWithRenderCore 等价，但周期性让出主线程）。
 * 用于大图导出，避免 4000 万像素全分辨率导出阻塞 UI 数秒。
 *
 * @param {HTMLCanvasElement} canvas - 要处理的 Canvas
 * @param {Object} params - RenderCore 参数
 * @param {Object} [opts]
 * @param {number} [opts.chunkRows=64] - 每块处理的行数（让出频率）
 * @param {AbortSignal} [opts.signal] - P1-23: 统一 abort 机制（替代 shouldAbort 回调）
 * @param {() => boolean} [opts.shouldAbort] - 已废弃，保留向后兼容（signal 优先）
 * @returns {Promise<HTMLCanvasElement>} 处理后的 Canvas（同一个）
 */
export async function processCanvasWithRenderCoreAsync(canvas, params, opts = {}) {
  const { chunkRows = 64, shouldAbort = null, signal = null } = opts;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  const width = canvas.width;
  const height = canvas.height;
  // P1-14: 复用 RenderCore 实例（getCachedRenderCore 内部按 params key 缓存）
  const core = getCachedRenderCore(params);

  // P1-23: 统一 abort 检查（signal 优先，shouldAbort 向后兼容）
  const isAborted = () => (signal && signal.aborted) || (shouldAbort && shouldAbort());

  // 按行分块处理，每块后 await 让出主线程。
  // 块内处理复用 SSOT processBlock（与同步版数值一致）。
  for (let y0 = 0; y0 < height; y0 += chunkRows) {
    if (isAborted()) throw new DOMException('Render aborted', 'AbortError');
    const y1 = Math.min(y0 + chunkRows, height);
    const blockHeight = y1 - y0;
    const imageData = ctx.getImageData(0, y0, width, blockHeight);
    processBlock(imageData.data, core);
    ctx.putImageData(imageData, 0, y0);
    await _yieldToMain();
  }
  return canvas;
}

// ============================================================================
// Canvas 转 Blob
// ============================================================================

/**
 * 将 Canvas 转换为 Blob
 * @param {HTMLCanvasElement} canvas - 源 Canvas
 * @param {string} format - 输出格式: 'jpeg' | 'png' | 'tiff16'
 * @param {number} quality - JPEG 质量 (0-1)
 * @returns {Promise<{blob: Blob, contentType: string, warning?: string}>}
 */
export async function canvasToBlob(canvas, format = 'jpeg', quality = JPEG_QUALITY, { background = false, signal } = {}) {
  if (background && format === 'jpeg' && canvas.width * canvas.height >= JPEG_WORKER_MIN_PIXELS &&
      typeof OffscreenCanvas !== 'undefined' && typeof createImageBitmap === 'function' && typeof Worker !== 'undefined') {
    let worker, bitmap, cancel;
    try {
      signal?.throwIfAborted();
      bitmap = await createImageBitmap(canvas);
      signal?.throwIfAborted();
      worker = new JpegEncoder();
      const blob = await new Promise((resolve, reject) => {
        cancel = () => reject(signal.reason);
        signal?.addEventListener('abort', cancel, { once: true });
        worker.onerror = () => reject(new Error('JPEG encoder unavailable'));
        worker.onmessageerror = () => reject(new Error('JPEG encoder result unavailable'));
        worker.onmessage = ({ data }) => data.error ? reject(new Error(data.error)) : resolve(data.blob);
        worker.postMessage({ bitmap, quality }, [bitmap]);
      });
      return { blob, contentType: blob.type };
    } catch (error) {
      signal?.throwIfAborted();
      console.warn('[CpuRenderService] Falling back to canvas JPEG encoder:', error.message);
    } finally {
      if (cancel) signal?.removeEventListener('abort', cancel);
      worker?.terminate();
      bitmap?.close();
    }
  }
  if (!['jpeg', 'png', 'tiff16'].includes(format)) throw new Error(`Unsupported format: ${format}`);
  const contentType = format === 'jpeg' ? 'image/jpeg' : 'image/png';
  const blob = await new Promise(resolve => canvas.toBlob(resolve, contentType, format === 'jpeg' ? quality : undefined));
  if (!blob) throw new Error(`Failed to create ${contentType} blob`);
  const result = { blob, contentType };
  if (format === 'tiff16') result.warning = 'TIFF16 not supported in CPU mode, using PNG as lossless alternative';
  return result;
}

// ============================================================================
// 完整渲染流程
// ============================================================================

/**
 * 本地 CPU 预览渲染
 * @param {Object} options - 渲染选项
 * @returns {Promise<{ok: boolean, blob?: Blob, error?: string, source: string}>}
 */
const previewSources = new WeakMap();

export async function localCpuPreview({ imageUrl, params, maxWidth = PREVIEW_MAX_WIDTH, signal, autoOrient = false, sourceCacheKey, fineRawPreview = false }) {
  try {
    const startTime = performance.now();
    
    // 加载图片
    signal?.throwIfAborted();
    const cached = sourceCacheKey && previewSources.get(sourceCacheKey);
    const sameSource = cached && cached.imageUrl === imageUrl && cached.maxWidth === maxWidth &&
      cached.autoOrient === autoOrient && cached.fineRawPreview === fineRawPreview;
    let source = sameSource ? cached.source : null;
    if (!source) {
      source = await loadImageToCanvas(imageUrl, maxWidth, signal, { alpha: false, boundLongEdge: true, autoOrient, fineRawPreview });
      signal?.throwIfAborted();
      if (sourceCacheKey) {
        // Retain only the scaled canvas, so the full-size HTMLImage can be released.
        previewSources.set(sourceCacheKey, { imageUrl, maxWidth, autoOrient, fineRawPreview,
          source: { canvas: source.canvas, decoderOffset: source.decoderOffset, supportsFastRawPreview: source.supportsFastRawPreview } });
      }
    }
    let { canvas } = source;
    const { decoderOffset } = source;
    const hasRecipe = Object.keys(params || {}).length > 0;
    if (sourceCacheKey && hasRecipe) {
      canvas = document.createElement('canvas');
      canvas.width = source.canvas.width;
      canvas.height = source.canvas.height;
      const ctx = canvas.getContext('2d', { willReadFrequently: true, colorSpace: 'srgb', alpha: false });
      ctx.drawImage(source.canvas, 0, 0);
    }

    // 像素处理（异步分块，避免大图阻塞主线程）
    if (hasRecipe) await processCanvasWithRenderCoreAsync(canvas, params, { signal });
    signal?.throwIfAborted();

    // 应用几何变换
    const finalCanvas = applyGeometry(canvas, { ...params, rotationOffset: decoderOffset ?? params?.rotationOffset });

    // 转换为 Blob
    const { blob } = await canvasToBlob(finalCanvas, 'jpeg', JPEG_QUALITY, { background: true, signal });
    signal?.throwIfAborted();
    
    const elapsed = performance.now() - startTime;
    if (process.env.NODE_ENV !== 'production') console.log(`[CpuRenderService] CPU preview completed in ${elapsed.toFixed(0)}ms`);
    
    return { ok: true, blob, width: finalCanvas.width, height: finalCanvas.height, source: 'local-cpu', supportsFastRawPreview: !!source.supportsFastRawPreview };
  } catch (e) {
    console.error('[CpuRenderService] CPU preview failed:', e);
    return { ok: false, error: e.message || 'CPU preview failed', source: 'local-cpu' };
  }
}

/**
 * 本地 CPU 高质量渲染
 * @param {Object} options - 渲染选项
 * @returns {Promise<{ok: boolean, blob?: Blob, contentType?: string, error?: string, source: string, warning?: string}>}
 */
export async function localCpuRender({ imageUrl, params, format = 'jpeg', maxWidth = null, quality = JPEG_HQ_QUALITY, signal, autoOrient = false, sourceResponse }) {
  let canvas, finalCanvas;
  try {
    const startTime = performance.now();
    
    // 加载图片（不限制宽度以保持原始分辨率）
    // 如果 maxWidth 为 0，明确表示不限制宽度；否则使用传入值或默认限制
    const effectiveMaxWidth = (maxWidth === 0) ? 0 : (maxWidth || EXPORT_MAX_WIDTH);
    const source = await loadImageToCanvas(imageUrl, effectiveMaxWidth, signal, { alpha: format !== 'jpeg', autoOrient, sourceResponse });
    canvas = source.canvas;

    // 像素处理（异步分块，避免大图阻塞主线程）
    await processCanvasWithRenderCoreAsync(canvas, params, { signal });
    signal?.throwIfAborted();

    // 应用几何变换
    finalCanvas = applyGeometry(canvas, { ...params, rotationOffset: source.decoderOffset ?? params?.rotationOffset });
    if (canvas !== finalCanvas) canvas.width = 0;

    // 转换为 Blob
    const outputQuality = format === 'jpeg' ? quality : undefined;
    const { blob, contentType, warning } = await canvasToBlob(finalCanvas, format, outputQuality, { background: true, signal });
    signal?.throwIfAborted();
    
    const elapsed = performance.now() - startTime;
    if (process.env.NODE_ENV !== 'production') console.log(`[CpuRenderService] CPU render completed in ${elapsed.toFixed(0)}ms, size: ${(blob.size / 1024).toFixed(0)}KB`);
    
    return { 
      ok: true, 
      blob, 
      contentType, 
      width: finalCanvas.width,
      height: finalCanvas.height,
      source: 'local-cpu',
      ...(warning && { warning })
    };
  } catch (e) {
    console.error('[CpuRenderService] CPU render failed:', e);
    return { ok: false, error: e.message || 'CPU render failed', source: 'local-cpu' };
  } finally {
    if (finalCanvas) finalCanvas.width = 0;
    else if (canvas) canvas.width = 0;
  }
}

/**
 * 本地 CPU 导出渲染（含上传）
 * 
 * Unified result shape (matches electron-main.js GPU export):
 *   { ok, source, stored, photo, filePath, blob, contentType, width, height }
 * - source: always 'local-cpu' or 'local-cpu-uploaded'
 * - stored: true if uploaded to backend, false if local-only
 * - blob: the rendered Blob (for download without re-fetch)
 * - width/height: rendered image dimensions
 *
 * @param {Object} options - 渲染选项
 * @param {Function} uploadFn - 上传函数
 * @returns {Promise<{ok: boolean, photo?: object, filePath?: string, error?: string, source: string}>}
 */
export async function localCpuExport({ photoId, imageUrl, params, format = 'jpeg' }, uploadFn) {
  try {
    // 渲染图片 (Explicitly disable size limit for export)
    const renderResult = await localCpuRender({ imageUrl, params, format, maxWidth: 0 });
    
    if (!renderResult.ok) {
      return renderResult;
    }
    
    // 上传到服务器
    if (uploadFn) {
      const ext = format === 'tiff16' ? 'png' : (format === 'jpeg' ? 'jpg' : format);
      const uploadResult = await uploadFn(renderResult.blob, {
        photoId,
        filename: `filmlab_${photoId}_${Date.now()}.${ext}`,
        type: 'positive'
      });
      
      if (!uploadResult.ok) {
        // 上传失败但渲染成功
        return { 
          ok: false, 
          error: uploadResult.error || 'Upload failed',
          blob: renderResult.blob,
          source: 'local-cpu',
          stored: false,
        };
      }
      
      return {
        ok: true,
        photo: uploadResult.photo,
        filePath: uploadResult.filePath,
        source: 'local-cpu-uploaded',
        stored: true,
        blob: renderResult.blob,
        contentType: renderResult.contentType,
      };
    }
    
    // 无上传函数，仅返回渲染结果
    return {
      ok: true,
      blob: renderResult.blob,
      contentType: renderResult.contentType,
      source: 'local-cpu',
      stored: false,
    };
  } catch (e) {
    console.error('[CpuRenderService] CPU export failed:', e);
    return { ok: false, error: e.message || 'CPU export failed', source: 'local-cpu', stored: false };
  }
}

// ============================================================================
// 辅助函数
// ============================================================================

/**
 * 获取照片的图片 URL
 * @param {number} photoId - 照片 ID
 * @param {string} sourceType - 源类型: 'original' | 'negative' | 'positive'
 * @returns {Promise<string|null>}
 */
export async function getPhotoImageUrl(photoId, sourceType = 'original', signal) {
  try {
    const apiBase = getApiBase();
    const session = getAuthSessionId();
    const res = await authFetch(`${apiBase}/api/photos/single/${photoId}`, { signal });
    if (res.ok) {
      const photo = await res.json();
      if (photo.deleted_at || apiBase !== getApiBase() || session !== getAuthSessionId()) return null;
      return buildUploadUrl(getStrictSourcePath(photo, sourceType).path);
    }
  } catch (e) {
    console.error('[CpuRenderService] Failed to get photo info:', e);
  }
  return null;
}

/**
 * 检查 CPU 渲染是否可用
 * @returns {boolean}
 */
export function isCpuRenderAvailable() {
  // CPU 渲染在所有支持 Canvas 的环境中可用
  if (typeof document === 'undefined') return false;
  
  try {
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    return !!ctx;
  } catch {
    return false;
  }
}

// ============================================================================
// 导出
// ============================================================================

const CpuRenderService = {
  // 核心渲染函数
  localCpuPreview,
  localCpuRender,
  localCpuExport,
  
  // 工具函数
  loadImageToCanvas,
  applyGeometry,
  processCanvasWithRenderCore,
  canvasToBlob,
  getPhotoImageUrl,
  isCpuRenderAvailable,
  
  // 常量
  PREVIEW_MAX_WIDTH,
  EXPORT_MAX_WIDTH,
  JPEG_QUALITY,
  JPEG_HQ_QUALITY
};

export default CpuRenderService;
