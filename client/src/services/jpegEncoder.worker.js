self.onmessage = async ({ data: { bitmap, quality } }) => {
  try {
    const surface = new OffscreenCanvas(bitmap.width, bitmap.height);
    surface.getContext('bitmaprenderer').transferFromImageBitmap(bitmap);
    const blob = await surface.convertToBlob({ type: 'image/jpeg', quality });
    if (blob.type !== 'image/jpeg' || !blob.size) throw new Error('JPEG encoding failed');
    self.postMessage({ blob });
  } catch (error) {
    self.postMessage({ error: error.message });
  } finally {
    bitmap.close();
  }
};
