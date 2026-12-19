import UTIF from 'utif2';
import { LibRaw } from '@colorhythm/libraw-wasm';
import wasmUrl from '@colorhythm/libraw-wasm/libraw.wasm?url&inline';
import { convertTiffToSrgb } from './tiffColor';

async function decodeRaw(buffer, rawPreview, previewLongEdge, fineRawPreview) {
  // Supplying the embedded bytes also works offline and without COOP/COEP.
  const wasm = await (await fetch(wasmUrl)).arrayBuffer();
  await LibRaw.initialize(wasm);
  const raw = new LibRaw();
  try {
    await raw.waitUntilReady();
    raw.open(buffer);
    const w = raw.getActiveWidth(), h = raw.getActiveHeight();
    const transpose = Boolean(raw.getFlip() & 4);
    const sourceWidth = transpose ? h : w, sourceHeight = transpose ? w : h;
    const filters = raw.getFilters() >>> 0;
    const repeatingCell = filters > 255 && (filters >>> 8) === (filters & 0xffffff);
    const cell = repeatingCell && String.fromCharCode(...[0, 2, 4, 6].map(shift => raw.getCdesc((filters >>> shift) & 3)));
    const bayer = raw.getColors() === 3 && /^(RGGB|BGGR|GBRG|GRBG)$/.test(cell);
    let supportsFastRawPreview = previewLongEdge > 0 && Math.max(w, h) >= 3 * previewLongEdge &&
      bayer && raw.getPixelAspect() === 1 && !raw.getIsFoveon();
    let metadata;
    if (rawPreview) {
      const camera = raw.getIParams();
      const timestamp = Number(raw.getImgOther().timestamp);
      metadata = { camera: camera.model || camera.normalized_model, date: timestamp > 0 ? new Date(timestamp * 1000).toISOString() : null };
    }
    const render = halfSize => {
      raw.setHalfSize(halfSize ? 1 : 0);
      raw.setOutputColor(1); // sRGB
      raw.setOutputBps(8);
      raw.setUseCameraWb(true);
      raw.setGamma(0, 1 / 2.4);
      raw.setGamma(1, 12.92);
      raw.setNoAutoBright(1);
      raw.unpack();
      raw.dcrawProcess();
      return raw.dcrawMakeMemImage();
    };
    const useHalfSize = rawPreview || (supportsFastRawPreview && !fineRawPreview);
    let image = render(useHalfSize);
    const matchesHalf = useHalfSize && image.width === Math.ceil(sourceWidth / 2) && image.height === Math.ceil(sourceHeight / 2);
    if (useHalfSize && !matchesHalf) {
      supportsFastRawPreview = false;
      if (!rawPreview && (image.width !== sourceWidth || image.height !== sourceHeight)) {
        image = null;
        raw.open(buffer);
        image = render(false);
      }
    } else if (!useHalfSize && (image.width !== sourceWidth || image.height !== sourceHeight)) {
      supportsFastRawPreview = false;
    }
    const { width, height, colors, bits, data } = image;
    if (bits !== 8 || ![1, 3].includes(colors) || data.length !== width * height * colors) {
      throw new Error('无法读取此 RAW 的像素格式');
    }
    const rgba = new Uint8ClampedArray(width * height * 4);
    for (let i = 0, j = 0; i < data.length; i += colors, j += 4) {
      rgba[j] = data[i];
      rgba[j + 1] = data[i + (colors === 1 ? 0 : 1)];
      rgba[j + 2] = data[i + (colors === 1 ? 0 : 2)];
      rgba[j + 3] = 255;
    }
    return { pixels: new ImageData(rgba, width, height), metadata, supportsFastRawPreview,
      sourceWidth: matchesHalf ? sourceWidth : width, sourceHeight: matchesHalf ? sourceHeight : height };
  } finally {
    raw.dispose();
  }
}

// UTIF logs unknown codecs and can zero-fill truncated strips instead of throwing.
function prepareTiffStorage(page, buffer) {
  const compression = page.t259?.[0] ?? 1;
  if (![1, 2, 3, 4, 5, 6, 7, 8, 9, 32767, 32773, 32809, 32946, 34316, 34676, 34713, 34892].includes(compression)) {
    throw new Error(`当前客户端不支持此 TIFF 压缩方式（${compression}）。`);
  }
  const tiled = Boolean(page.t322);
  const offsets = tiled ? page.t324 : page.t273;
  const lengths = tiled ? page.t325 : page.t279;
  const width = page.t256[0], height = page.t257[0];
  const rows = Math.min(page.t278?.[0] ?? height, height);
  const expected = tiled ? Math.ceil(width / page.t322[0]) * Math.ceil(height / page.t323?.[0]) : Math.ceil(height / rows);
  if (!offsets?.length || offsets.length !== expected || (lengths && lengths.length !== expected)) {
    throw new Error('TIFF 图块或条带目录不完整。');
  }
  const pixelBits = page.t258 ? page.t258.reduce((sum, bits) => sum + bits, 0) : 1;
  const rowBytes = Math.ceil((tiled ? page.t322[0] : width) * pixelBits / 8);
  const reversed = compression === 1 && page.t266?.[0] === 2 ? [] : null;
  for (let i = 0; i < offsets.length; i++) {
    const nrows = tiled ? page.t323[0] : Math.min(rows, height - i * rows);
    const rawBytes = nrows * rowBytes;
    const length = lengths?.[i] ?? (compression === 1 && !tiled && expected === 1 ? rawBytes : 0);
    if (!length || offsets[i] + length > buffer.byteLength || (compression === 1 && length < rawBytes)) {
      throw new Error('TIFF 图块或条带数据不完整。');
    }
    if (reversed) reversed.push([offsets[i], offsets[i] + rawBytes]);
  }
  if (reversed) {
    const table = new Uint8Array(256);
    for (let i = 1; i < table.length; i++) table[i] = (table[i >>> 1] >>> 1) | ((i & 1) << 7);
    if (page.t34675) page.t34675 = page.t34675.slice();
    const bytes = new Uint8Array(buffer);
    let previousEnd = 0;
    for (const [start, end] of reversed.sort((a, b) => a[0] - b[0])) {
      for (let i = Math.max(previousEnd, start); i < end; i++) bytes[i] = table[bytes[i]];
      previousEnd = Math.max(previousEnd, end);
    }
    page.t266 = [1];
  }
}

function contiguousRgb16(page, buffer) {
  if (page.t322 || (page.t259?.[0] ?? 1) !== 1 || (page.t317?.[0] ?? 1) !== 1 || (page.t266?.[0] ?? 1) !== 1 ||
      page.t262?.[0] !== 2 || page.t277?.[0] !== 3 || page.t258?.length !== 3 ||
      !page.t258.every(bits => bits === 16) || page.t339?.some(format => format !== 1)) return false;
  const width = page.t256[0], height = page.t257[0];
  const rows = Math.min(page.t278?.[0] ?? height, height);
  const start = page.t273[0];
  for (let i = 1; i < page.t273.length; i++) {
    if (page.t273[i] !== start + i * rows * width * 6) return false;
  }
  page.width = width;
  page.height = height;
  page.data = new Uint8Array(buffer, start, width * height * 6);
  return true;
}

async function decodeTiff(buffer, { maxWidth, boundLongEdge } = {}) {
  const pages = UTIF.decode(buffer);
  const page = pages.find(ifd => ifd.t256 && ifd.t257 && !(ifd.t254?.[0] & 1));
  if (!page) throw new Error('TIFF 缺少主图像');
  if (page.t284?.[0] === 2) throw new Error('当前客户端无法解码分平面 TIFF，请使用交错通道的扫描文件。');
  const jpeg = [6, 7, 34892].includes(page.t259?.[0]);
  // UTIF only handles general YCbCr subsampling inside the JPEG decoder.
  if (page.t262?.[0] === 6 && !jpeg) {
    throw new Error('当前客户端无法可靠解码非 JPEG 压缩的 YCbCr TIFF，请先转换为 RGB TIFF。');
  }
  // The JPEG decoder forces RGB and discards the K channel before ICC can run.
  if (page.t262?.[0] === 5 && jpeg) {
    throw new Error('当前客户端无法保留 JPEG 压缩 CMYK TIFF 的四色通道，请使用 LZW 或无损 Deflate TIFF。');
  }
  prepareTiffStorage(page, buffer);
  const direct = contiguousRgb16(page, buffer);
  if (!direct) UTIF.decodeImage(buffer, page, pages);
  // UTIF.toRGBA8 also loses the alpha stride of unsigned Gray16 + alpha.
  const interleavedScan = [0, 1, 2].includes(page.t262?.[0]) && [8, 16].includes(page.t258?.[0]);
  const orientation = page.t274?.[0] || 1;
  if (page.t34675 || page.t262?.[0] === 5 || interleavedScan) {
    const edge = Math.max(page.width, page.height);
    const factor = boundLongEdge && maxWidth > 0 ? Math.max(1, 2 ** Math.floor(Math.log2(edge / (1.25 * maxWidth)))) : 1;
    const bigEndian = direct && new Uint8Array(buffer, 0, 1)[0] === 0x4d;
    return { pixels: await convertTiffToSrgb(page, { factor, bigEndian }),
      sourceWidth: page.width, sourceHeight: page.height, orientation };
  }
  const rgba = UTIF.toRGBA8(page);
  // FilmLab recipes and server exports use unrotated TIFF source coordinates.
  return { pixels: new ImageData(new Uint8ClampedArray(rgba.buffer, rgba.byteOffset, rgba.byteLength), page.width, page.height), orientation };
}

self.onmessage = async ({ data: { buffer, type, maxWidth, rawPreview, autoOrient, boundLongEdge, fineRawPreview } }) => {
  try {
    const decoded = type === 'raw'
      ? await decodeRaw(buffer, rawPreview, boundLongEdge ? maxWidth : 0, fineRawPreview)
      : await decodeTiff(buffer, { maxWidth, autoOrient, boundLongEdge });
    const { pixels, metadata, orientation = 1, sourceWidth = pixels.width, sourceHeight = pixels.height } = decoded;
    const swap = autoOrient && orientation >= 5 && orientation <= 8;
    const originalWidth = swap ? sourceHeight : sourceWidth;
    const originalHeight = swap ? sourceWidth : sourceHeight;
    const edge = rawPreview || boundLongEdge ? Math.max(originalWidth, originalHeight) : originalWidth;
    const scale = maxWidth > 0 ? Math.min(1, maxWidth / edge) : 1;
    const bitmap = await createImageBitmap(pixels, {
      resizeWidth: Math.min(pixels.width, Math.max(1, Math.round(sourceWidth * scale))),
      resizeHeight: Math.min(pixels.height, Math.max(1, Math.round(sourceHeight * scale))),
      resizeQuality: 'high',
    });
    self.postMessage({ bitmap, originalWidth, originalHeight, metadata, supportsFastRawPreview: decoded.supportsFastRawPreview, orientation: autoOrient ? orientation : 1 }, [bitmap]);
  } catch (error) {
    self.postMessage({ error: error.message || '无法解码图像' });
  }
};
