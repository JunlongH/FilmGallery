import { getAuthRevision, getAuthToken } from '../../api/client';
import { galleryImageSource } from '../../utils/galleryImageSource';

const MAX_BYTES = 2 * 1024 * 1024;

async function readThumbnail(uri: string, baseUrl: string, backupUrl: string | undefined, signal: AbortSignal) {
  const { headers } = galleryImageSource(uri, baseUrl, backupUrl, getAuthToken(), getAuthRevision());
  const response = await fetch(uri, { headers, signal });
  if (!response.ok || Number(response.headers.get('content-length')) > MAX_BYTES) return null;
  const blob = await response.blob();
  try {
    const type = (response.headers.get('content-type') || blob.type || '').split(';')[0].trim().toLowerCase();
    if (blob.size > MAX_BYTES || !/^image\/(jpeg|png|webp|gif|avif)$/.test(type)) return null;
    return await new Promise<string | null>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const result = reader.result;
        const separator = typeof result === 'string' ? result.indexOf(',') : -1;
        resolve(typeof result === 'string' && separator >= 0 ? `data:${type};base64,${result.slice(separator + 1)}` : null);
      };
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(blob);
    });
  } finally {
    (blob as Blob & { close?: () => void }).close?.();
  }
}

export async function loadMapThumbnail(urls: string[], baseUrl: string, backupUrl: string | undefined, signal: AbortSignal) {
  for (const uri of urls) {
    if (signal.aborted) break;
    const image = await readThumbnail(uri, baseUrl, backupUrl, signal).catch(() => null);
    if (image) return image;
  }
  return null;
}
