const sharp = require('sharp');
const littleEndian = require('node:os').endianness() === 'LE';

function colorInputError(message) {
  return Object.assign(new Error(message), { status: 422, code: 'UNSUPPORTED_SOURCE_COLOR' });
}

function sharpFromSrgb8(data, { width, height, channels }) {
  return sharp(data, { raw: { width, height, channels } }).withIccProfile('srgb');
}

// RenderCore's TIFF buffers are explicitly little-endian. Sharp infers raw
// depth from the typed array constructor, not from raw.depth, and rgb16 is
// required to prevent its default conversion to 8-bit sRGB during encoding.
function sharpFrom16Bit(input, { width, height, channels }) {
  let samples = input;
  if (Buffer.isBuffer(input)) {
    if (input.length !== width * height * channels * 2) throw new Error('Invalid 16-bit pixel buffer length');
    if (littleEndian && input.byteOffset % 2 === 0) {
      samples = new Uint16Array(input.buffer, input.byteOffset, input.length / 2);
    } else {
      samples = new Uint16Array(input.length / 2);
      for (let i = 0; i < samples.length; i++) samples[i] = input.readUInt16LE(i * 2);
    }
  }
  if (!(samples instanceof Uint16Array) || samples.length !== width * height * channels) {
    throw new Error('Invalid 16-bit pixel samples');
  }
  // Sharp uses P3 as the fallback profile for raw RGB16 input. Going through
  // float linear sRGB selects the sRGB fallback without quantising to uchar.
  return sharp(samples, { raw: { width, height, channels } })
    .pipelineColourspace('scrgb').toColourspace('rgb16').withIccProfile('srgb');
}

// Open sources with ignoreIcc:true. This disables Sharp's automatic RGB16 ->
// P3 conversion; the explicit transform below reads the original embedded ICC.
async function readRenderPixels(image, { rgba8 = false, preserveAlpha = false } = {}) {
  const metadata = await image.metadata();
  const is16bit = metadata.depth === 'ushort' || metadata.depth === 'float';
  const rgbSpace = is16bit ? 'rgb16' : 'srgb';
  if (is16bit && metadata.space === 'cmyk') {
    throw colorInputError('当前渲染器无法保留高位深 CMYK 的精度。请先转换为带 ICC 的 16 位 RGB TIFF。');
  }
  if (metadata.icc?.length) {
    // The ICC transform needs the source's original band layout for a
    // greyscale or CMYK profile. Its result is always RGB (+ optional alpha).
    const profile = metadata.icc;
    const signature = profile.toString('ascii', 16, 20);
    const gray = metadata.space === 'b-w' || metadata.space === 'grey16';
    const expected = gray ? 'GRAY' : metadata.space === 'cmyk' ? 'CMYK' : 'RGB ';
    const size = profile.length >= 132 ? profile.readUInt32BE(0) : 0;
    const tags = size >= 132 ? profile.readUInt32BE(128) : 0;
    if (!tags || size > profile.length || 132 + tags * 12 > size ||
        profile.toString('ascii', 36, 40) !== 'acsp' || signature !== expected) {
      throw colorInputError('嵌入的 ICC 配置文件无效或与图像通道不匹配');
    }
    let space = rgbSpace;
    if (signature === 'GRAY') space = is16bit ? 'grey16' : 'b-w';
    if (signature === 'CMYK') {
      image.pipelineColourspace('cmyk');
      space = 'cmyk';
    }
    image.toColourspace(space).withIccProfile('srgb', { attach: false });
  } else {
    image.toColourspace(rgbSpace);
  }
  let profileWarning;
  const onWarning = message => {
    if (/profile|\bICC\b/i.test(message)) profileWarning = message;
  };
  image.on('warning', onWarning);
  let decoded;
  try {
    decoded = await image.raw({ depth: is16bit ? 'ushort' : 'uchar' }).toBuffer({ resolveWithObject: true });
  } finally {
    image.removeListener('warning', onWarning);
  }
  if (profileWarning) throw colorInputError('无法转换图像 ICC 配置文件：' + profileWarning);
  const { data, info } = decoded;
  if (info.channels !== 3 && info.channels !== 4) throw colorInputError('无法将源图像的颜色通道转换为 RGB');
  if (rgba8 && (info.channels !== 4 || is16bit)) {
    const samples = is16bit ? new Uint16Array(data.buffer, data.byteOffset, data.byteLength / 2) : data;
    const divisor = is16bit ? 257 : 1;
    const rgba = Buffer.allocUnsafe(info.width * info.height * 4);
    for (let i = 0, j = 0; i < samples.length; i += info.channels, j += 4) {
      rgba[j] = Math.round(samples[i] / divisor);
      rgba[j + 1] = Math.round(samples[i + 1] / divisor);
      rgba[j + 2] = Math.round(samples[i + 2] / divisor);
      rgba[j + 3] = info.channels === 4 ? Math.round(samples[i + 3] / divisor) : 255;
    }
    return { data: rgba, info: { ...info, channels: 4, depth: 'uchar', size: rgba.length }, is16bit: false };
  }
  if (info.channels === 4 && !rgba8 && !preserveAlpha) {
    // Composite straight alpha on black in sRGB before exposure, inversion and curves.
    const max = is16bit ? 65535 : 255;
    const samples = is16bit ? new Uint16Array(data.buffer, data.byteOffset, data.byteLength / 2) : data;
    const rgb = Buffer.allocUnsafe(info.width * info.height * (is16bit ? 6 : 3));
    const output = is16bit ? new Uint16Array(rgb.buffer, rgb.byteOffset, rgb.length / 2) : rgb;
    for (let i = 0, j = 0; i < samples.length; i += 4, j += 3) {
      const alpha = samples[i + 3] / max;
      output[j] = Math.round(samples[i] * alpha);
      output[j + 1] = Math.round(samples[i + 1] * alpha);
      output[j + 2] = Math.round(samples[i + 2] * alpha);
    }
    return { data: rgb, info: { ...info, channels: 3, size: rgb.length }, is16bit };
  }
  return { data, info, is16bit };
}

function decodeSrgbRgba8(input) {
  return readRenderPixels(sharp(input, { ignoreIcc: true }), { rgba8: true });
}

module.exports = { sharpFrom16Bit, sharpFromSrgb8, readRenderPixels, decodeSrgbRgba8 };
