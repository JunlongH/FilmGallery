'use strict';

// The native decoder applies the sRGB transfer function to every output space.
// Its RGB primaries differ from stock profiles named Adobe RGB or ProPhoto.
// ICC D50 colorant columns in signed 16.16 = round(65536 * xyzd50_srgb *
// inverse(out_rgb)), using the matrices in LibRaw src/tables/colorconst.cpp.
const spaces = {
  2: ['LibRaw Adobe RGB primaries, sRGB TRC', [[39963, 20391, 1277], [13451, 41003, 3991], [9778, 4143, 48803]]],
  3: ['LibRaw WideGamut D65, sRGB TRC', [[46934, 16922, 0], [6613, 47509, 3394], [9644, 1105, 50676]]],
  4: ['LibRaw ProPhoto D65, sRGB TRC', [[52281, 18879, 0], [8859, 46653, 2], [2052, 4, 54069]]],
  5: ['LibRaw D65 XYZ channels, sRGB TRC', [[68670, 1936, -606], [1502, 64913, 987], [-3287, -1118, 49281]]],
};

function makeProfile(template, space) {
  const [name, columns] = spaces[space];
  // Keep Sharp's working sRGB profile's TRCs, PCS and chromatic adaptation.
  // Append a full en-US description; ICC v4 strings use UTF-16BE.
  const title = Buffer.from(name, 'utf16le').swap16();
  const start = (template.length + 3) & ~3;
  const mlucSize = 28 + title.length;
  const profile = Buffer.alloc((start + mlucSize + 3) & ~3);
  template.copy(profile);
  profile.writeUInt32BE(profile.length, 0);
  profile.fill(0, 84, 100); // optional profile ID must not identify sRGB
  profile.write('mluc', start);
  profile.writeUInt32BE(1, start + 8);
  profile.writeUInt32BE(12, start + 12);
  profile.write('enUS', start + 16);
  profile.writeUInt32BE(title.length, start + 20);
  profile.writeUInt32BE(28, start + 24);
  title.copy(profile, start + 28);
  const found = new Set();
  for (let i = 0; i < template.readUInt32BE(128); i++) {
    const entry = 132 + 12 * i;
    const tag = template.toString('ascii', entry, entry + 4);
    if (tag === 'desc') {
      profile.writeUInt32BE(start, entry + 4);
      profile.writeUInt32BE(mlucSize, entry + 8);
      found.add(tag);
    }
    const channel = ['rXYZ', 'gXYZ', 'bXYZ'].indexOf(tag);
    if (channel < 0) continue;
    const offset = template.readUInt32BE(entry + 4);
    if (template.toString('ascii', offset, offset + 4) !== 'XYZ ') throw new Error('Unexpected sRGB colorant');
    columns[channel].forEach((value, axis) => profile.writeInt32BE(value, offset + 8 + axis * 4));
    found.add(tag);
  }
  if (found.size !== 4) throw new Error('Incomplete sRGB profile template');
  return profile;
}

// Only called on single-image files just encoded by Sharp with the sRGB ICC
// placeholder. Assigning an ICC changes no sample, compressed strip or scan.
function assignWorkingProfile(encoded, format, space) {
  if (format === 'tiff') {
    const little = encoded.toString('ascii', 0, 2) === 'II';
    const view = new DataView(encoded.buffer, encoded.byteOffset, encoded.length);
    if (view.getUint16(2, little) !== 42) throw new Error('Expected a classic TIFF');
    const ifd = view.getUint32(4, little);
    const count = view.getUint16(ifd, little);
    for (let i = 0; i < count; i++) {
      const entry = ifd + 2 + i * 12;
      if (view.getUint16(entry, little) !== 34675) continue;
      const offset = view.getUint32(entry + 8, little);
      const length = view.getUint32(entry + 4, little);
      const profile = makeProfile(encoded.subarray(offset, offset + length), space);
      const pad = encoded.length % 2;
      if (encoded.length + pad + profile.length > 0xffffffff) throw new Error('Profile exceeds classic TIFF size limit');
      view.setUint32(entry + 4, profile.length, little);
      view.setUint32(entry + 8, encoded.length + pad, little);
      return Buffer.concat([encoded, Buffer.alloc(pad), profile]);
    }
  } else {
    // Stop at SOS; the small placeholder is always a single APP2 segment.
    for (let pos = 2; pos + 18 <= encoded.length && encoded[pos] === 0xff; ) {
      const marker = encoded[pos + 1];
      if (marker === 0xda || marker === 0xd9) break;
      const length = encoded.readUInt16BE(pos + 2);
      const end = pos + 2 + length;
      if (length < 2 || end > encoded.length) break;
      if (marker === 0xe2 && encoded.toString('ascii', pos + 4, pos + 16) === 'ICC_PROFILE\0'
          && encoded[pos + 16] === 1 && encoded[pos + 17] === 1) {
        const profile = makeProfile(encoded.subarray(pos + 18, end), space);
        encoded.writeUInt16BE(16 + profile.length, pos + 2);
        return Buffer.concat([encoded.subarray(0, pos + 18), profile, encoded.subarray(end)]);
      }
      pos = end;
    }
  }
  throw new Error('Missing ICC in encoded RAW image');
}

async function encodeNativeImage({ width, height, colors: channels, bits, data }, format, space, options = {}) {
  if (channels !== 1 && channels !== 3) {
    throw Object.assign(new Error('此相机的原生通道无法存储为灰度或三通道 RGB 图像，请选择 sRGB 后重试。'), { status: 422 });
  }
  const sharp = require('sharp');
  const { sharpFrom16Bit, sharpFromSrgb8 } = require('./render-16bit');
  const raw = { width, height, channels };
  const custom = Object.hasOwn(spaces, space) && channels === 3;
  // Encode known RGB samples without changing their numeric codes, then assign
  // the matching ICC. Camera-native channels have no universal RGB profile.
  const known = space === 1 || custom;
  let image;
  if (bits === 16) {
    const samples = new Uint16Array(data.buffer, data.byteOffset, data.byteLength / 2);
    image = known ? sharpFrom16Bit(samples, raw) : sharp(samples, { raw });
    if (format === 'tiff' && !known) image.toColourspace('rgb16');
  } else {
    image = known ? sharpFromSrgb8(data, raw) : sharp(data, { raw });
  }
  const encoded = format === 'tiff'
    ? await image.tiff({ compression: options.compression || 'lzw' }).toBuffer()
    : await image.jpeg({ quality: options.quality || 95, progressive: options.progressive || false }).toBuffer();
  return custom ? assignWorkingProfile(encoded, format, space) : encoded;
}

module.exports = { encodeNativeImage };
