// Local recovery data is scoped to the authenticated server session without storing credentials.
export async function localDownloadKey(base, token, rollId) {
  if (!token || !globalThis.crypto?.subtle) throw new Error('本机恢复存储不可用');
  const bytes = new TextEncoder().encode(`${base.replace(/\/+$/, '')}\n${token}`);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  return `__fg_local_download:${Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('')}:${String(rollId)}`;
}
export function saveLocalDownload(key, job) {
  localStorage.setItem(key, JSON.stringify(job));
}
export function loadLocalDownload(key) {
  try { return JSON.parse(localStorage.getItem(key) || 'null'); } catch { return null; }
}
export function removeLocalDownload(key) { localStorage.removeItem(key); }
export function prepareLocalResume(job, retryCurrent) {
  if (!job || !Array.isArray(job.photos) || !Array.isArray(job.results) || !Array.isArray(job.errors)) throw new Error('恢复记录无效');
  if (job.current && !retryCurrent) {
    job.errors.push({ photoId: job.current.photoId, error: '中断时结果不确定，用户选择跳过' });
    job.failed = job.errors.length;
  }
  job.current = null;
  job.cancelled = false;
  job.status = 'processing';
  return job;
}
