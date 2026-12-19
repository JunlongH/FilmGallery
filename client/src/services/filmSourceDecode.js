import FilmSourceWorker from './filmSource.worker?worker&inline';

// The inline worker also runs from a packaged Electron file:// page.
export async function decodeFilmSource(buffer, type, maxWidth, signal, alpha = true, options = {}) {
  signal?.throwIfAborted();
  const worker = new FilmSourceWorker();
  let onAbort;
  try {
    const { bitmap, originalWidth, originalHeight, metadata, orientation, supportsFastRawPreview } = await new Promise((resolve, reject) => {
      worker.onmessage = ({ data }) => data.error ? reject(new Error(data.error)) : resolve(data);
      worker.onerror = event => reject(new Error(event.message || '图像解码进程未能启动'));
      worker.onmessageerror = () => reject(new Error('无法读取已解码的图像'));
      onAbort = () => reject(signal.reason);
      signal?.addEventListener('abort', onAbort, { once: true });
      worker.postMessage({ ...options, buffer, type, maxWidth }, [buffer]);
    });
    try {
      const canvas = document.createElement('canvas');
      const { width: w, height: h } = bitmap;
      const swap = orientation >= 5 && orientation <= 8;
      canvas.width = swap ? h : w;
      canvas.height = swap ? w : h;
      const ctx = canvas.getContext('2d', { willReadFrequently: true, colorSpace: 'srgb', alpha });
      if (!ctx) throw new Error('无法为此图像分配画布');
      const transform = {
        2: [-1, 0, 0, 1, w, 0], 3: [-1, 0, 0, -1, w, h], 4: [1, 0, 0, -1, 0, h],
        5: [0, 1, 1, 0, 0, 0], 6: [0, 1, -1, 0, h, 0],
        7: [0, -1, -1, 0, h, w], 8: [0, -1, 1, 0, 0, w],
      }[orientation];
      if (transform) ctx.setTransform(...transform);
      ctx.drawImage(bitmap, 0, 0);
      ctx.resetTransform();
      return { canvas, ctx, width: canvas.width, height: canvas.height, originalWidth, originalHeight, metadata, supportsFastRawPreview };
    } finally {
      bitmap.close();
    }
  } finally {
    signal?.removeEventListener('abort', onAbort);
    worker.terminate();
  }
}
