// Return the normalized upload path, null for a clearly external reference,
// or undefined when the reference cannot be interpreted safely.
function normalizeUploadReference(value) {
  if (!value) return null;
  if (typeof value !== 'string') return undefined;
  try {
    const hasAnyScheme = /^[a-z][a-z0-9+.-]*:/i.test(value);
    const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(value);
    if (hasAnyScheme && !hasScheme) return undefined;
    const url = new URL(value.replace(/\\/g, '/'), 'http://filmgallery.invalid/');
    if (hasScheme && !['http:', 'https:'].includes(url.protocol)) return undefined;
    let pathname = decodeURIComponent(url.pathname);
    if (pathname.startsWith('/uploads/')) pathname = pathname.slice('/uploads/'.length);
    else if (hasScheme) return null; // A normal external URL outside /uploads.
    else pathname = pathname.replace(/^\//, '');
    if (!pathname || pathname.split('/').some(part => part === '..' || part === '.')) return undefined;
    return pathname;
  } catch (_) { return undefined; }
}

function isManagedPositivePath(value, photoId) {
  const match = /^rolls\/(\d+)\/positive\/(\d+)-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?:-thumb)?\.(?:jpg|png|tif)$/i.exec(value || '');
  return !!match && (photoId === undefined || match[2] === String(photoId));
}
module.exports = { normalizeUploadReference, isManagedPositivePath };
