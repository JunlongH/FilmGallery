const fs = require('fs');
const os = require('os');
const path = require('path');
const sharp = require('sharp');
const request = require('supertest');
const { buildApp } = require('./_helpers');

const mockRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'filmgallery-download-names-'));
process.env.ALLOWED_BROWSE_PATHS = mockRoot;
jest.mock('../../db', () => ({ get: jest.fn(), all: jest.fn() }));
jest.mock('../../config/paths', () => ({ ...jest.requireActual('../../config/paths'), uploadsDir: mockRoot }));
jest.mock('../../services/exif-service', () => ({
  buildExifData: jest.fn(() => ({})), writeExifWithExiftool: jest.fn().mockResolvedValue(true)
}));

const db = require('../../db');
const { batchDownload } = require('../../services/download-service');
const app = buildApp(a => {
  a.use('/api/photos', require('../photos'));
  a.use('/api/batch-download', require('../batch-download'));
});
const raw = Buffer.from([0x49, 0x49, 0x2a, 0x00, 1, 2, 3]);
const photo = { id: 7, filename: '磁盘记录.ARW', original_filename: '影集 中文.ARW',
  original_rel_path: 'original.arw', positive_rel_path: 'display.jpg' };
let jpeg;

beforeAll(async () => {
  jpeg = await sharp({ create: { width: 4, height: 4, channels: 3, background: 'teal' } }).jpeg().toBuffer();
  fs.writeFileSync(path.join(mockRoot, 'display.jpg'), jpeg);
  fs.writeFileSync(path.join(mockRoot, 'original.arw'), raw);
});
beforeEach(() => {
  db.get.mockImplementation((_sql, _ids, cb) => cb(null, photo));
  db.all.mockImplementation((sql, _ids, cb) => cb(null, sql.includes('photo_tags') ? [] : [photo]));
});
afterAll(() => fs.rmSync(mockRoot, { recursive: true, force: true }));

function assertAsset(response, name, type, asset, bytes) {
  expect(response.status).toBe(200);
  expect(response.headers['content-type']).toBe(type);
  expect(response.headers['x-filmgallery-asset']).toBe(asset);
  const unicode = response.headers['content-disposition'].match(/filename\*=UTF-8''([^;]+)/i);
  expect(unicode && decodeURIComponent(unicode[1])).toBe(name);
  expect(response.body).toEqual(bytes);
}

test('single JPEG export uses the rendered extension and a UTF-8 attachment name', async () => {
  assertAsset(await request(app).post('/api/photos/7/download-with-exif'),
    '影集 中文.jpg', 'image/jpeg', 'positive', jpeg);
});

test('original byte download and derived fallback report their respective formats', async () => {
  const url = '/api/batch-download/single/7?type=original';
  assertAsset(await request(app).get(url), '影集 中文.arw', 'image/x-sony-arw', 'original', raw);
  db.get.mockImplementation((_sql, _ids, cb) => cb(null, { ...photo, original_rel_path: 'missing.arw' }));
  assertAsset(await request(app).get(url), '影集 中文.jpg', 'image/jpeg', 'positive', jpeg);
});

test('non-JPEG pass-through handles Unicode attachment names and full-image fallback', async () => {
  const buffer = await sharp(jpeg).tiff().toBuffer();
  fs.writeFileSync(path.join(mockRoot, 'print.tif'), buffer);
  db.get.mockImplementation((_sql, _ids, cb) => cb(null, { ...photo, positive_rel_path: null, full_rel_path: 'print.tif' }));
  assertAsset(await request(app).post('/api/photos/7/download-with-exif'),
    '影集 中文.tif', 'image/tiff', 'full', buffer);
});

test('ordinary batch downloader writes the real fallback extension and leaves bytes intact', async () => {
  const output = path.join(mockRoot, 'exports');
  fs.mkdirSync(output);
  db.all.mockImplementation((_sql, _ids, cb) => cb(null, [{ ...photo, original_rel_path: null }]));
  const result = await batchDownload([7], 'original', output);
  expect(result.failed).toBe(0);
  expect(result.files.map(file => path.basename(file))).toEqual(['影集 中文.jpg']);
  expect(fs.readFileSync(result.files[0])).toEqual(jpeg);
});
