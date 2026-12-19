import { instantiate, INTENT_PERCEPTUAL, TYPE_GRAY_8, TYPE_GRAY_16, TYPE_RGB_8, TYPE_RGB_16, TYPE_RGB_16_SE, TYPE_RGBA_8, TYPE_CMYK_8, TYPE_CMYK_16 } from 'lcms-wasm';
import wasmUrl from 'lcms-wasm/dist/lcms.wasm?url&inline';
// libvips' public-domain generic CMYK profile (Graeme Gill). The original
// ICC header, attribution and transforms are retained; the optional device
// measurement text tags targ/DevD/CIED are omitted from this offline copy.
import defaultCmykUrl from './profiles/default-cmyk.icc?url&inline';

const gray = { space: 'GRAY', colors: 1, formats: { 8: TYPE_GRAY_8, 16: TYPE_GRAY_16 } };
const models = {
  0: gray, 1: gray,
  2: { space: 'RGB', colors: 3, formats: { 8: TYPE_RGB_8, 16: TYPE_RGB_16 } },
  5: { space: 'CMYK', colors: 4, formats: { 8: TYPE_CMYK_8, 16: TYPE_CMYK_16 } },
};

// UTIF has decompressed these interleaved samples and normalized uint16 to
// little endian. Keep that precision until LittleCMS produces display sRGB.
export async function convertTiffToSrgb(page, { factor = 1, bigEndian = false } = {}) {
  const photometric = page.t262?.[0];
  const model = models[photometric];
  const bits = page.t258?.[0] ?? 1;
  const samples = page.t277?.[0] ?? model?.colors;
  if (!model?.formats[bits] || page.t258?.some(depth => depth !== bits) ||
      page.t339?.some(format => format !== 1) || (photometric === 5 && (page.t332?.[0] ?? 1) !== 1)) {
    throw new Error('当前客户端支持嵌入 ICC 的 8/16 位整数 RGB、灰度和 CMYK TIFF，请将此扫描转换为带 sRGB 配置的 TIFF 后重试。');
  }
  const area = page.width * page.height;
  if (samples < model.colors || page.data?.byteLength !== area * samples * (bits / 8)) {
    throw new Error('TIFF 像素通道或数据长度不匹配。');
  }
  const extra = Array.from(page.t338 || []);
  const alphaIndex = extra.findIndex(type => type === 1 || type === 2);
  const alphaChannel = alphaIndex < 0 ? -1 : model.colors + alphaIndex;
  if (alphaChannel >= samples) throw new Error('TIFF 透明度通道无效。');
  const associated = alphaIndex >= 0 && extra[alphaIndex] === 1;
  const maximum = bits === 16 ? 65535 : 255;
  const packedRgb16 = photometric === 2 && bits === 16 && samples === 3;
  let cms, profilePtr, inputProfile, workingProfile, transform;
  try {
    if (page.t34675 || photometric === 5) {
      const profile = page.t34675 || new Uint8Array(await (await fetch(defaultCmykUrl)).arrayBuffer());
      const header = new DataView(profile.buffer, profile.byteOffset, profile.byteLength);
      if (profile.byteLength < 132 || header.getUint32(0) < 132 || header.getUint32(0) > profile.byteLength) {
        throw new Error('TIFF 的 ICC 配置文件头或长度无效。');
      }
      cms = await instantiate({ locateFile: () => wasmUrl, wasmBinary: await (await fetch(wasmUrl)).arrayBuffer() });
      // The convenience opener copies the whole profile onto the WASM stack.
      // Keep scanner profiles on the heap for the lifetime of the transform.
      profilePtr = cms._malloc(profile.byteLength);
      if (!profilePtr) throw new Error('无法为 TIFF 的 ICC 配置分配内存。');
      cms.HEAPU8.set(profile, profilePtr);
      inputProfile = cms._cmsOpenProfileFromMem(profilePtr, profile.byteLength);
      if (!inputProfile) throw new Error('无法读取 TIFF 的嵌入 ICC 配置。');
      if (cms.cmsGetColorSpaceASCII(inputProfile) !== model.space) {
        throw new Error('TIFF 嵌入 ICC 的颜色空间与图像通道不符。');
      }
      workingProfile = cms.cmsCreate_sRGBProfile();
      if (!workingProfile) throw new Error('无法创建 TIFF 转换所需的 sRGB 配置。');
      // Match Sharp/libvips: perceptual intent, no black-point compensation.
      const inputFormat = bigEndian ? TYPE_RGB_16_SE : model.formats[bits];
      transform = cms.cmsCreateTransform(inputProfile, inputFormat, workingProfile, packedRgb16 ? TYPE_RGBA_8 : TYPE_RGB_8, INTENT_PERCEPTUAL, 0);
      if (!transform) throw new Error('无法将此 TIFF 的 ICC 配置转换为 sRGB。');
    }
    if (packedRgb16) return convertPackedRgb16(page, factor, bigEndian, cms, transform);
    const source = bits === 16
      ? new Uint16Array(page.data.buffer, page.data.byteOffset, page.data.byteLength / 2)
      : page.data;
    const output = new ImageData(page.width, page.height);
    const blockSize = 65536;
    for (let start = 0; start < area; start += blockSize) {
      const count = Math.min(blockSize, area - start);
      let packed;
      if (samples === model.colors && photometric !== 0) {
        packed = source.subarray(start * samples, (start + count) * samples);
      } else {
        packed = new source.constructor(count * model.colors);
        for (let i = 0; i < count; i++) {
          const pos = (start + i) * samples;
          const alpha = alphaChannel < 0 ? maximum : source[pos + alphaChannel];
          for (let ch = 0; ch < model.colors; ch++) {
            let v = source[pos + ch];
            if (photometric === 0) v = maximum - v;
            if (associated) v = alpha ? Math.min(maximum, Math.round(v * maximum / alpha)) : 0;
            packed[i * model.colors + ch] = v;
          }
        }
      }
      const rgb = transform ? cms.cmsDoTransform(transform, packed, count) : packed;
      const outChannels = transform ? 3 : model.colors;
      const outScale = transform || bits === 8 ? 1 : 255 / maximum;
      for (let i = 0; i < count; i++) {
        const dst = (start + i) * 4;
        const pos = i * outChannels;
        output.data[dst] = rgb[pos] * outScale;
        output.data[dst + 1] = rgb[pos + (outChannels === 1 ? 0 : 1)] * outScale;
        output.data[dst + 2] = rgb[pos + (outChannels === 1 ? 0 : 2)] * outScale;
        output.data[dst + 3] = alphaChannel < 0 ? 255 : Math.round(source[(start + i) * samples + alphaChannel] * 255 / maximum);
      }
    }
    return output;
  } finally {
    if (transform) cms.cmsDeleteTransform(transform);
    if (workingProfile) cms.cmsCloseProfile(workingProfile);
    if (inputProfile) cms.cmsCloseProfile(inputProfile);
    if (profilePtr) cms._free(profilePtr);
  }
}

function convertPackedRgb16({ width, height, data }, factor, bigEndian, cms, transform) {
  const output = new ImageData(Math.ceil(width / factor), Math.ceil(height / factor));
  const sums = factor > 1 ? new Float64Array(output.width * 3) : null;
  const bandRows = Math.min(height, Math.max(1, Math.floor(65536 / width)));
  const capacity = bandRows * width;
  let inputPtr, outputPtr;
  try {
    if (transform) {
      inputPtr = cms._malloc(capacity * 6);
      outputPtr = cms._malloc(capacity * 4);
      if (!inputPtr || !outputPtr) throw new Error('无法为 TIFF 的颜色转换分配内存。');
    }
    let rgba = transform ? cms.HEAPU8.subarray(outputPtr, outputPtr + capacity * 4) : new Uint8Array(capacity * 4);
    rgba.fill(255);
    for (let y = 0; y < height; y += bandRows) {
      const rows = Math.min(bandRows, height - y);
      const count = rows * width;
      const start = y * width * 6;
      if (transform) {
        cms.HEAPU8.set(data.subarray(start, start + count * 6), inputPtr);
        cms._cmsDoTransform(transform, inputPtr, outputPtr, count);
        if (rgba.buffer !== cms.HEAPU8.buffer) rgba = cms.HEAPU8.subarray(outputPtr, outputPtr + capacity * 4);
      } else {
        let hi = start + (bigEndian ? 0 : 1), lo = start + (bigEndian ? 1 : 0);
        for (let dst = 0; dst < count * 4; dst += 4) {
          for (let ch = 0; ch < 3; ch++, hi += 2, lo += 2) {
            rgba[dst + ch] = (((data[hi] << 8) | data[lo]) + 128) / 257;
          }
        }
      }
      if (factor === 1) output.data.set(rgba.subarray(0, count * 4), y * width * 4);
      else accumulatePreviewRows(output, rgba, sums, width, height, y, rows, factor);
    }
    return output;
  } finally {
    if (outputPtr) cms._free(outputPtr);
    if (inputPtr) cms._free(inputPtr);
  }
}

function accumulatePreviewRows(output, rgba, sums, width, height, startRow, rows, factor) {
  for (let row = 0; row < rows; row++) {
    const y = startRow + row;
    const boxRows = y % factor + 1;
    const complete = boxRows === factor || y === height - 1;
    const destRow = Math.floor(y / factor) * output.width;
    let src = row * width * 4;
    for (let x = 0; x < output.width; x++) {
      const cells = Math.min(factor, width - x * factor);
      let r = 0, g = 0, b = 0;
      for (let i = 0; i < cells; i++, src += 4) {
        r += rgba[src]; g += rgba[src + 1]; b += rgba[src + 2];
      }
      const sum = x * 3;
      sums[sum] += r; sums[sum + 1] += g; sums[sum + 2] += b;
      if (complete) {
        const dst = 4 * (destRow + x);
        const samples = cells * boxRows;
        output.data[dst] = sums[sum] / samples;
        output.data[dst + 1] = sums[sum + 1] / samples;
        output.data[dst + 2] = sums[sum + 2] / samples;
        output.data[dst + 3] = 255;
      }
    }
    if (complete) sums.fill(0);
  }
}
