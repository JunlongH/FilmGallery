import { authFetch, buildUploadUrl, getApiBase, getAuthSessionId, jsonFetch, postForBlob } from './core';
import { normalizeParams } from '@filmgallery/shared/digitalDevelop';
import { PREVIEW_MAX_WIDTH_SERVER } from '@filmgallery/shared/constants';

function currentSession() {
  return JSON.stringify([getApiBase(), getAuthSessionId()]);
}

function check(context, signal) {
  signal?.throwIfAborted();
  if (context.session !== currentSession()) throw new Error('图库连接已更改，请重新打开数码显影。');
}

export async function getDevelopParams(photoId, { signal } = {}) {
  const session = currentSession();
  const result = await jsonFetch(`/api/digital-develop/${photoId}/params?context=1`, { signal });
  const context = { ...result, photoId, session };
  check(context, signal);
  return context;
}

async function thumbFromJpeg(blob) {
  const bitmap = await createImageBitmap(blob);
  try {
    const canvas = document.createElement('canvas');
    canvas.width = Math.min(400, bitmap.width);
    canvas.height = Math.max(1, Math.round(bitmap.height * canvas.width / bitmap.width));
    const ctx = canvas.getContext('2d', { alpha: false, colorSpace: 'srgb' });
    if (!ctx) throw new Error('无法创建数码缩略图');
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    return await new Promise((resolve, reject) => canvas.toBlob(
      image => image ? resolve(image) : reject(new Error('无法编码数码缩略图')), 'image/jpeg', 0.8));
  } finally { bitmap.close(); }
}

async function appendExportMetadata(jpeg, photoId, context, signal) {
  const path = `/api/digital-develop/${photoId}/export-metadata?sourceKey=${encodeURIComponent(context.sourceKey)}`;
  const response = await authFetch(path, { signal });
  if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error || `无法读取数码照片元数据 (HTTP ${response.status})`);
  if (!response.headers.get('content-type')?.startsWith('application/octet-stream')) throw new Error('服务器返回了无效的照片元数据');
  const metadata = new Uint8Array(await response.arrayBuffer());
  check(context, signal);
  if (!metadata.length) return jpeg;
  for (let pos = 0; pos < metadata.length; ) {
    const length = metadata[pos + 2] * 256 + metadata[pos + 3];
    if (metadata[pos] !== 255 || ![0xe1, 0xed].includes(metadata[pos + 1]) || !Number.isFinite(length)
        || length < 2 || pos + 2 + length > metadata.length) throw new Error('JPEG 元数据段损坏');
    pos += 2 + length;
  }
  // A fresh Canvas JPEG contains no EXIF from the source. Preserve its JFIF
  // marker first, then insert metadata before its unchanged ICC and image data.
  const header = new Uint8Array(await jpeg.slice(0, 6).arrayBuffer());
  if (header[0] !== 255 || header[1] !== 0xd8) throw new Error('数码导出需要 JPEG 图像');
  const offset = header[2] === 255 && header[3] === 0xe0 ? 4 + header[4] * 256 + header[5] : 2;
  return new Blob([jpeg.slice(0, offset), metadata, jpeg.slice(offset)], { type: 'image/jpeg' });
}

async function develop(action, photoId, params, { context, signal } = {}) {
  context ||= await getDevelopParams(photoId, { signal });
  check(context, signal);
  if (photoId !== context.photoId) throw new Error('所选照片已更改，请重新打开数码显影。');
  const { isComputeAvailable } = await import('../services/ComputeService');
  const server = await isComputeAvailable();
  check(context, signal);
  const expected = { revision: context.revision, sourceKey: context.sourceKey };
  const body = { photo_id: photoId, params_json: params };
  if (server) {
    const route = '/api/digital-develop/' + action;
    const result = action === 'save'
      ? await jsonFetch(route, { method: 'POST', signal, headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...body, ...(context.revision ? { expected } : {}) }) })
      : await postForBlob(route, body, { signal });
    check(context, signal);
    return result;
  }
  if (!context.sourceUrl?.startsWith('/uploads/') || !context.revision || !context.sourceKey) {
    throw new Error('服务器未提供数码原图及版本信息，请更新 FilmGallery 服务端。');
  }
  const cpu = await import('../services/CpuRenderService');
  check(context, signal);
  const options = { imageUrl: buildUploadUrl(context.sourceUrl), params: normalizeParams(params, photoId), signal, autoOrient: true };
  const rendered = action === 'preview'
    ? await cpu.localCpuPreview({ ...options, maxWidth: PREVIEW_MAX_WIDTH_SERVER, sourceCacheKey: context })
    : await cpu.localCpuRender({ ...options, format: 'jpeg', maxWidth: 0, quality: 0.95 });
  check(context, signal);
  if (!rendered.ok || !rendered.blob) throw new Error(rendered.error || '无法生成数码显影图像');
  if (action === 'preview') return rendered.blob;
  if (action === 'export') return appendExportMetadata(rendered.blob, photoId, context, signal);

  const form = new FormData();
  form.append('photo_id', String(photoId));
  form.append('revision', expected.revision);
  form.append('sourceKey', expected.sourceKey);
  form.append('positive', rendered.blob, 'positive.jpg');
  form.append('params_json', JSON.stringify(params));
  form.append('thumb', await thumbFromJpeg(rendered.blob), 'thumb.jpg');
  check(context, signal);
  const response = await authFetch('/api/digital-develop/ingest', { method: 'POST', body: form, signal });
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    const error = new Error(data.error || data.message || `数码显影请求失败 (HTTP ${response.status})`);
    error.status = response.status;
    throw error;
  }
  const result = await response.json();
  check(context, signal);
  return result;
}

export const developPreview = (photoId, params, options) => develop('preview', photoId, params, options);
export const developSave = (photoId, params, options) => develop('save', photoId, params, options);
export const developExport = (photoId, params, options) => develop('export', photoId, params, options);
