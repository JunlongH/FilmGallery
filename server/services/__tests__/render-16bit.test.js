const fs = require('fs');
const os = require('os');
const path = require('path');
const sharp = require('sharp');
const request = require('supertest');
const express = require('express');
const { RenderCore } = require('../../../packages/shared');

jest.mock('../../utils/db-helpers', () => ({
  getAsync: jest.fn(), allAsync: jest.fn(), runAsync: jest.fn(),
  validatePhotoUpdate: jest.fn(), paginateQuery: jest.fn(),
}));
jest.mock('../../db', () => ({ get: jest.fn() }));
jest.mock('../../utils/prepared-statements', () => ({ getAsync: jest.fn().mockResolvedValue({ id: 1 }) }));
jest.mock('../positive-storage', () => ({ storePositive: jest.fn().mockResolvedValue({}) }));

const samples = [1001, 2051, 5001, 1002, 2052, 5002, 32769, 50001, 65534];
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fg-tiff16-'));
process.env.DATA_ROOT = dir;
const { sharpFrom16Bit, sharpFromSrgb8, readRenderPixels, decodeSrgbRgba8 } = require('../render-16bit');
const { ExportQueue } = require('../export-queue');
const db = require('../../db');
const helpers = require('../../utils/db-helpers');
const router = require('../../routes/photos');
const { renderPhoto } = require('../render-service');
const row = { id: 1, roll_id: 1, source_type: 'film', frame_number: '01', original_rel_path: 'input.tiff' };
const source = path.join(dir, 'uploads', 'input.tiff');
let srgbIcc;

async function pixels(tiff) {
  const metadata = await sharp(tiff).metadata();
  expect(metadata.depth).toBe('ushort');
  expect(metadata.bitsPerSample).toBe(16);
  const raw = await sharp(tiff, { ignoreIcc: true }).toColourspace('rgb16').raw({ depth: 'ushort' }).toBuffer();
  return Array.from(new Uint16Array(raw.buffer, raw.byteOffset, raw.byteLength / 2));
}
function expected(params = {}) {
  const core = new RenderCore(params); core.prepareLUTs();
  const result = [];
  for (let i = 0; i < samples.length; i += 3) {
    result.push(...core.processPixelFloat(samples[i] / 65535, samples[i + 1] / 65535, samples[i + 2] / 65535).map(v => Math.round(Math.max(0, Math.min(1, v)) * 65535)));
  }
  return result;
}
beforeAll(async () => {
  fs.mkdirSync(path.dirname(source), { recursive: true });
  const reference = await sharp({ create: { width: 1, height: 1, channels: 3, background: 'white' } })
    .withIccProfile('srgb').png().toBuffer();
  srgbIcc = (await sharp(reference).metadata()).icc;
  await sharpFrom16Bit(new Uint16Array(samples), { width: 3, height: 1, channels: 3 }).tiff({ compression: 'lzw' }).toFile(source);
  helpers.getAsync.mockResolvedValue(row);
  db.get.mockImplementation((_sql, _params, cb) => cb(null, row));
});
afterAll(() => { delete process.env.DATA_ROOT; fs.rmSync(dir, { recursive: true, force: true }); });

test.each([1, 2])('encodes 16-bit little endian bytes starting at offset %i', async offset => {
  const bytes = Buffer.alloc(samples.length * 2 + offset);
  samples.forEach((v, i) => bytes.writeUInt16LE(v, i * 2 + offset));
  const encoded = await sharpFrom16Bit(bytes.subarray(offset), { width: 3, height: 1, channels: 3 }).tiff({ compression: 'lzw' }).toBuffer();
  expect(await pixels(encoded)).toEqual(samples);
  expect((await sharp(encoded).metadata()).icc).toEqual(srgbIcc);
  const raw = await readRenderPixels(sharp(encoded, { ignoreIcc: true }));
  expect(raw.is16bit).toBe(true);
  expect(Array.from(new Uint16Array(raw.data.buffer, raw.data.byteOffset, raw.data.byteLength / 2))).toEqual(samples);
});

test('sRGB ICC tagging preserves the complete 16-bit RGB code range', async () => {
  const width = 65536;
  const ramp = new Uint16Array(width * 3);
  for (let x = 0; x < width; x++) {
    ramp.set([x, 65535 - x, (x * 73) % 65536], x * 3);
  }
  const tiff = await sharpFrom16Bit(ramp, { width, height: 1, channels: 3 })
    .tiff({ compression: 'lzw' }).toBuffer();
  const result = await readRenderPixels(sharp(tiff, { ignoreIcc: true }));
  expect(result.data.equals(Buffer.from(ramp.buffer))).toBe(true);
});

test('16-bit Display P3 scans convert to sRGB before grading, including in the flat proxy', async () => {
  const p3 = [39100, 29400, 24800]; // warm skin swatch
  const input = new Uint16Array(16 * 16 * 3);
  for (let i = 0; i < input.length; i += 3) input.set(p3, i);
  const file = path.join(dir, 'uploads', 'wide-gamut.tiff');
  // Sharp assumes untagged raw RGB16 is Display P3 when placing an ICC.
  await sharp(input, { raw: { width: 16, height: 16, channels: 3 } })
    .toColourspace('rgb16').withIccProfile('p3').tiff({ compression: 'lzw' }).toFile(file);
  const original = fs.readFileSync(file);
  const { data } = await readRenderPixels(sharp(file, { ignoreIcc: true }));
  const srgb = Array.from(new Uint16Array(data.buffer, data.byteOffset, 3));
  // From the D65 Display-P3 -> XYZ -> sRGB matrix and the sRGB transfer function.
  const reference = [40893, 28900, 23994];
  srgb.forEach((v, i) => expect(Math.abs(v - reference[i])).toBeLessThan(45));
  const record = { ...row, original_rel_path: 'wide-gamut.tiff' };
  const filmlab = require('../../routes/filmlab');
  const app = express().use(express.json()).use('/api/photos', router).use('/api/filmlab', filmlab);
  helpers.getAsync.mockResolvedValueOnce(record).mockResolvedValueOnce(record).mockResolvedValueOnce(record);
  const preview = await request(app).post('/api/filmlab/preview').send({ photoId: 1, params: {} }).expect(200);
  expect((await sharp(preview.body).metadata()).icc).toEqual(srgbIcc);
  const jpegPixel = await sharp(preview.body, { ignoreIcc: true }).raw().toBuffer();
  reference.forEach((v, i) => expect(Math.abs(jpegPixel[i] - v / 257)).toBeLessThan(3));

  const params = { exposure: -12 };
  const core = new RenderCore(params);
  const expected = core.processPixelFloat(...srgb.map(v => v / 65535)).map(v => Math.round(v * 65535));
  const download = await request(app).post('/api/photos/1/render-positive').send({ params, format: 'tiff16' }).expect(200);
  expect((await sharp(download.body).metadata()).icc).toEqual(srgbIcc);
  expect((await pixels(download.body)).slice(0, 3)).toEqual(expected);
  const jpeg = await request(app).post('/api/photos/1/render-positive').send({ params, format: 'jpeg' }).expect(200);
  expect((await sharp(jpeg.body).metadata()).icc).toEqual(srgbIcc);
  expect(fs.readFileSync(file)).toEqual(original);
});

test('greyscale and CMYK profiles are interpreted in their source band layout; alpha survives RGBA8 decode', async () => {
  // Single-channel 16-bit PNG, D50 grayscale ICC with a linear TRC.
  const gray = await readRenderPixels(sharp(path.join(__dirname, 'fixtures/linear-gray16.png'), { ignoreIcc: true }));
  expect(gray.info.channels).toBe(3);
  const graySamples = new Uint16Array(gray.data.buffer, gray.data.byteOffset, gray.data.length / 2);
  for (const [i, sample] of [3000, 12000, 40000].entries()) {
    const target = 65535 * (1.055 * Math.pow(sample / 65535, 1 / 2.4) - 0.055);
    for (let c = 0; c < 3; c++) expect(Math.abs(graySamples[i * 3 + c] - target)).toBeLessThan(300);
  }
  const cmyk = await sharpFromSrgb8(Buffer.from([197, 100, 75]), { width: 1, height: 1, channels: 3 })
    .withIccProfile('cmyk').jpeg({ quality: 100 }).toBuffer();
  expect((await sharp(cmyk).metadata()).space).toBe('cmyk');
  const rgba = await decodeSrgbRgba8(cmyk);
  const cmykReference = await sharp(cmyk).raw().toBuffer();
  expect([...rgba.data]).toEqual([...cmykReference, 255]);
  const translucent = await sharpFrom16Bit(new Uint16Array([48000, 17000, 32000, 2134]),
    { width: 1, height: 1, channels: 4 }).png().toBuffer();
  expect([...(await decodeSrgbRgba8(translucent)).data]).toEqual([187, 66, 125, 8]);
});

test('damaged and incompatible ICC profiles fail before rendering', async () => {
  const tiff = await sharpFromSrgb8(Buffer.from([200, 80, 27]), { width: 1, height: 1, channels: 3 })
    .tiff({ compression: 'none' }).toBuffer();
  const offset = tiff.indexOf(srgbIcc);
  expect(offset).toBeGreaterThan(0);
  for (const [index, replacement] of [[36, 'oops'], [16, 'CMYK']]) {
    const broken = Buffer.from(tiff);
    broken.write(replacement, offset + index);
    await expect(decodeSrgbRgba8(broken)).rejects.toThrow(/ICC/);
  }
  for (const field of [0, 128]) {
    const missingTags = Buffer.from(tiff);
    missingTags.writeUInt32BE(0, offset + field);
    await expect(decodeSrgbRgba8(missingTags)).rejects.toThrow(/ICC/);
  }
  const unsupported = 'cmyk16.tif';
  fs.copyFileSync(path.join(__dirname, 'fixtures', unsupported), path.join(dir, 'uploads', unsupported));
  helpers.getAsync.mockResolvedValueOnce({ ...row, original_rel_path: unsupported });
  const app = express().use(express.json()).use('/api/filmlab', require('../../routes/filmlab'))
    .use(require('../../middleware/error-handler').errorHandler);
  const result = await request(app).post('/api/filmlab/preview').send({ photoId: 1 }).expect(422);
  expect(result.body.error).toMatch(/高位深 CMYK/);
});

test('opaque exports apply straight alpha on black before grading; PNG keeps transparency', async () => {
  const rgba = new Uint16Array(16 * 8 * 4);
  for (let i = 0; i < rgba.length / 4; i++) {
    rgba.set([54000, 17000, 7000, i % 16 < 8 ? 32768 : 0], i * 4);
  }
  const file = path.join(dir, 'uploads', 'alpha.png');
  await sharpFrom16Bit(rgba, { width: 16, height: 8, channels: 4 }).png().toFile(file);
  const record = { ...row, original_rel_path: 'alpha.png' };
  helpers.getAsync.mockResolvedValueOnce(record).mockResolvedValueOnce(record);
  const app = express().use(express.json()).use('/api/filmlab', require('../../routes/filmlab')).use('/api/photos', router);
  const proxy = await request(app).post('/api/filmlab/preview').send({ photoId: 1 }).expect(200);
  const thumb = await sharp(proxy.body, { ignoreIcc: true }).raw().toBuffer();
  const params = { exposure: -20, inverted: true };
  const reference = new RenderCore(params);
  const download = await request(app).post('/api/photos/1/render-positive').send({ params, format: 'tiff16' }).expect(200);
  const actual = await pixels(download.body);
  for (const [x, gray] of [[2, [27000, 8500, 3500]], [13, [0, 0, 0]]]) {
    gray.forEach((v, c) => expect(Math.abs(thumb[3 * x + c] - v / 257)).toBeLessThan(3));
    const answer = reference.processPixelFloat(...gray.map(v => v / 65535)).map(v => Math.round(v * 65535));
    expect(actual.slice(3 * x, 3 * x + 3)).toEqual(answer);
  }
  const queueOut = path.join(dir, 'alpha-export.png');
  await new ExportQueue()._exportPhoto(file, queueOut, params, { format: 'PNG', quality: 95 });
  const png = await readRenderPixels(sharp(queueOut, { ignoreIcc: true }), { preserveAlpha: true });
  expect(png.info.channels).toBe(4);
  const samples = new Uint16Array(png.data.buffer, png.data.byteOffset, png.data.length / 2);
  expect([samples[3], samples[13 * 4 + 3]]).toEqual([32768, 0]);
});

test('render service and both photo endpoints emit full precision TIFF', async () => {
  const expectedPixels = expected();
  const output = await renderPhoto({ photoId: 1, format: 'tiff16' });
  expect(await pixels(output.buffer)).toEqual(expectedPixels);
  const app = express(); app.use(express.json()); app.use('/api/photos', router);
  const rendered = await request(app).post('/api/photos/1/render-positive').send({ format: 'tiff16' });
  expect(rendered.status).toBe(200);
  expect(await pixels(rendered.body)).toEqual(expectedPixels);
  const exported = await request(app).post('/api/photos/1/export-positive').send({ format: 'tiff16' });
  expect(exported.status).toBe(200);
  expect(await pixels(path.join(dir, 'uploads', exported.body.tiff_rel_path))).toEqual(expectedPixels);
});

test('single downloads use the selected full-size file and both LUTs without changing the library', async () => {
  const app = express().use(express.json()).use('/api/photos', router);
  const negative = 'negative-wide.png';
  await sharp({ create: { width: 4101, height: 3, channels: 3, background: '#803020' } })
    .png().toFile(path.join(dir, 'uploads', negative));
  const record = { ...row, original_rel_path: null, positive_rel_path: row.original_rel_path, negative_rel_path: negative };
  const lut = rgb => ({ size: 2, data: Array.from({ length: 8 }, () => rgb).flat() });
  const params = { lut1: lut([0.2, 0.4, 0.8]), lut1Intensity: 0.36,
    lut2: lut([0.6, 0.25, 0.5]), lut2Intensity: 0.42, rotation: 90, cropRect: { x: 0, y: 0, w: 1, h: 2 / 3 } };
  const store = require('../positive-storage').storePositive;
  store.mockClear();
  helpers.runAsync.mockClear();
  const beforeFiles = fs.readdirSync(path.join(dir, 'uploads')).sort();
  const beforeSource = fs.readFileSync(source);
  helpers.getAsync.mockResolvedValueOnce(record).mockResolvedValueOnce(record);
  const tiff = await request(app).post('/api/photos/1/render-positive')
    .send({ sourceType: 'positive', format: 'tiff16', params: { ...params, inverted: true } });
  expect(tiff.status).toBe(200);
  expect(await sharp(tiff.body).metadata()).toMatchObject({ format: 'tiff', bitsPerSample: 16, width: 1, height: 2 });
  expect(await pixels(tiff.body)).toEqual(expected(params).slice(0, 6));
  const jpeg = await request(app).post('/api/photos/1/render-positive')
    .send({ sourceType: 'negative', format: 'jpeg', params: {} });
  expect(jpeg.status).toBe(200);
  expect([...jpeg.body.subarray(0, 3)]).toEqual([0xff, 0xd8, 0xff]);
  expect(await sharp(jpeg.body).metadata()).toMatchObject({ format: 'jpeg', width: 4101, height: 3 });
  expect(helpers.runAsync).not.toHaveBeenCalled();
  expect(store).not.toHaveBeenCalled();
  expect(fs.readdirSync(path.join(dir, 'uploads')).sort()).toEqual(beforeFiles);
  expect(fs.readFileSync(source)).toEqual(beforeSource);
});

test('soft-deleted photos cannot be rendered even while their original file still exists', async () => {
  const sqlite = new (require('sqlite3').Database)(':memory:');
  try {
    await new Promise((resolve, reject) => sqlite.exec(`
      CREATE TABLE photos(id, roll_id, source_type, original_rel_path, positive_rel_path, full_rel_path, negative_rel_path, deleted_at);
      INSERT INTO photos VALUES(1, 1, 'film', 'input.tiff', null, null, null, CURRENT_TIMESTAMP);`,
    error => error ? reject(error) : resolve()));
    helpers.getAsync.mockImplementationOnce((sql, args) => new Promise((resolve, reject) =>
      sqlite.get(sql, args, (error, photo) => error ? reject(error) : resolve(photo))));
    const app = express().use(express.json()).use('/api/photos', router);
    expect(fs.existsSync(source)).toBe(true);
    expect((await request(app).post('/api/photos/1/render-positive').send({ format: 'jpeg' })).status).toBe(404);
  } finally {
    await new Promise(resolve => sqlite.close(resolve));
  }
});

test('batch queue preserves 16-bit TIFF and PNG samples', async () => {
  const queue = new ExportQueue();
  for (const format of ['TIFF', 'PNG']) {
    const dest = path.join(dir, 'output.' + format.toLowerCase());
    await queue._exportPhoto(source, dest, {}, { format, quality: 95, maxWidth: null });
    expect((await sharp(dest).metadata()).icc).toEqual(srgbIcc);
    expect(await pixels(dest)).toEqual(expected());
  }
});

test('batch TIFF from an 8-bit source is still encoded as 16-bit', async () => {
  const input = path.join(dir, 'input8.png');
  const output = path.join(dir, 'from8.tiff');
  const inputSamples = [12, 35, 78, 101, 128, 220];
  await sharp(Buffer.from(inputSamples), { raw: { width: 2, height: 1, channels: 3 } }).png().toFile(input);
  await new ExportQueue()._exportPhoto(input, output, {}, { format: 'TIFF', quality: 95, maxWidth: null });
  const core = new RenderCore({}); core.prepareLUTs();
  const expected8 = [];
  for (let i = 0; i < inputSamples.length; i += 3) {
    expected8.push(...core.processPixelFloat(inputSamples[i] / 255, inputSamples[i + 1] / 255, inputSamples[i + 2] / 255).map(v => Math.round(Math.max(0, Math.min(1, v)) * 65535)));
  }
  expect(await pixels(output)).toEqual(expected8);
});
