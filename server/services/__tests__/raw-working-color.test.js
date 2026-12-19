const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const sharp = require('sharp');
const { encodeNativeImage } = require('../libraw-working-profile');
const { readRenderPixels } = require('../render-16bit');
const raw = require('../raw-decoder');
const { colorDng } = require('../../../tests/fixtures/filmlab-color-dng.cjs');

const codes = Uint16Array.of(30000, 10001, 44100, 30001, 10002, 44101);
const samples = { width: 2, height: 1, bits: 16, colors: 3, data: Buffer.from(codes.buffer) };

test('four camera-native color channels are never treated as RGB and alpha', async () => {
  await expect(encodeNativeImage({ ...samples, colors: 4, data: Buffer.alloc(16) }, 'tiff', 0))
    .rejects.toThrow(/sRGB/);
});

test.each([0, 1, 2, 3, 4, 5])('space %i retains every native 16-bit sample', async space => {
  const encoded = await encodeNativeImage(samples, 'tiff', space);
  const metadata = await sharp(encoded).metadata();
  expect(metadata).toMatchObject({ format: 'tiff', depth: 'ushort', bitsPerSample: 16, hasProfile: space !== 0 });
  const bytes = await sharp(encoded, { ignoreIcc: true }).toColourspace('rgb16').raw({ depth: 'ushort' }).toBuffer();
  expect(bytes).toEqual(samples.data);
});

test.each([2, 3, 4, 5])('space %i has the same working ICC in TIFF and JPEG', async space => {
  const tiff = await sharp(await encodeNativeImage(samples, 'tiff', space)).metadata();
  const jpeg = await sharp(await encodeNativeImage(samples, 'jpeg', space)).metadata();
  expect(tiff.icc).toEqual(jpeg.icc);
  expect(tiff.icc.toString('ascii', 16, 20)).toBe('RGB ');
  // The localized working-space name includes the actual RGB transfer curve.
  expect(tiff.icc.includes(Buffer.from('sRGB TRC', 'utf16le').swap16())).toBe(true);
});

function interior(data, channels) {
  return [16, 48, 80].flatMap(x => {
    const pos = (32 * 96 + x) * channels;
    return [...data.subarray(pos, pos + 3)];
  });
}

let native;
try { native = require('@filmgallery/libraw-native'); } catch { /* optional platform binary */ }
const nativeTest = native?.isAvailable() ? test : test.skip;

nativeTest.each(['tiff', 'jpeg'])('native DNG %s colors survive all working-space choices', async format => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'filmlab-raw-icc-'));
  const file = path.join(dir, 'swatches.dng');
  try {
    fs.writeFileSync(file, colorDng());
    const options = { outputFormat: format, quality: 100 };
    let expected, externalExpected;
    for (const space of [1, 2, 3, 4, 5]) {
      const encoded = await raw.decode(file, space === 1 ? options : { ...options, outputColorSpace: space });
      const image = await readRenderPixels(sharp(encoded, { ignoreIcc: true }), { rgba8: true });
      const rgb = interior(image.data, 4);
      const managed = await sharp(encoded).withIccProfile('srgb', { attach: false }).toColourspace('srgb').raw().toBuffer();
      const external = interior(managed, 3);
      if (space === 1) {
        expected = rgb;
        externalExpected = external;
        expect(Math.max(...rgb) - Math.min(...rgb)).toBeGreaterThan(100);
      }
      const tolerance = format === 'tiff' ? 1 : 6;
      rgb.forEach((value, i) => expect(Math.abs(value - expected[i])).toBeLessThanOrEqual(tolerance));
      external.forEach((value, i) => expect(Math.abs(value - externalExpected[i])).toBeLessThanOrEqual(tolerance));
    }
  } finally {
    if (fs.existsSync(file)) fs.unlinkSync(file);
    fs.rmdirSync(dir);
  }
});
