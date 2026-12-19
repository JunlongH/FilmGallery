function createRenderOnlyResult(result = {}) {
  if (!result.ok || !result.jpegBytes) return { ok: false, error: result.error || 'no_jpeg_bytes' };
  const bytes = result.jpegBytes instanceof Uint8Array
    ? result.jpegBytes
    : new Uint8Array(result.jpegBytes);
  if (!bytes.byteLength) return { ok: false, error: 'empty_render_result' };
  return {
    ok: true,
    bytes,
    contentType: 'image/jpeg',
    source: 'local-gpu',
    width: result.width,
    height: result.height,
  };
}

module.exports = { createRenderOnlyResult };
