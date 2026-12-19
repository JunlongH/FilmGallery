const fs = require('fs');
const path = require('path');
const os = require('os');
const request = require('supertest');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fg-raw-route-'));
process.env.DATA_ROOT = root;
process.env.DB_PATH = path.join(root, 'film.db');
process.env.SERVER_MODE = 'nas';
jest.mock('../../services/raw-decoder', () => ({
  SUPPORTED_EXTENSIONS: ['.dng'], isAvailable: jest.fn().mockResolvedValue(true),
  isRawFile: name => name.endsWith('.dng'), decode: jest.fn(),
  extractMetadata: jest.fn().mockResolvedValue({ make: 'Scan', camera: 'Copy stand' }),
}));
jest.mock('../../services/scan-exif-service', () => ({ extractScannerInfo: jest.fn().mockResolvedValue(null) }));
const raw = require('../../services/raw-decoder');
const { buildApp } = require('./_helpers');
const { runAsync, getAsync } = require('../../utils/db-helpers');
const app = buildApp(a => {
  a.use(require('../../middleware/compute-guard').computeGuard);
  a.use('/api/raw', require('../raw'));
});
const input = Buffer.from('simulated raw decoder input');
const send = (id, save) => request(app).post('/api/raw/import').field('rollId', String(id))
  .field('saveOriginalRaw', String(save)).field('quality', '0').field('colorSpace', 'adobe')
  .field('whiteBalance', 'auto').field('halfSize', String(save)).attach('file', input, 'scan.dng');
let tiff;
beforeAll(async () => {
  expect((await require('../../utils/run-all-migrations').runAllMigrations()).failed).toBe(0);
  await runAsync("INSERT INTO rolls (id,camera) VALUES (1,'Film body')");
  tiff = await require('sharp')({create:{width:16,height:16,channels:3,background:'#888'}}).tiff().toBuffer();
  raw.decode.mockResolvedValue(tiff);
});
afterAll(async () => {
  await require('../../utils/prepared-statements').finalizeAll();
  await new Promise((resolve, reject) => require('../../db').close(err => err ? reject(err) : resolve()));
  fs.rmSync(root, { recursive: true, force: true });
});

test.each([false, true])('imports TIFF and gallery preview atomically, retaining the optional original: %s', async save => {
  const { body } = await send(1, save).expect(200);
  expect(body).toMatchObject({ success: true, metadata: {camera:'Copy stand'}, processingTimeMs: expect.any(Number) });
  expect(raw.decode).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
    outputFormat:'tiff', outputBps:16, demosaicQuality:0, outputColorSpace:2, useAutoWB:true, useCameraWB:false, halfSize:save,
  }));
  expect(fs.readFileSync(body.path)).toEqual(tiff);
  const row = await getAsync('SELECT * FROM photos WHERE id=?', [body.photoId]);
  expect(row).toMatchObject({ roll_id:1, source_type:'film', camera:null, source_model:'Copy stand' });
  const abs = rel => path.join(root, 'uploads', rel);
  expect(abs(row.full_rel_path)).toBe(body.path);
  expect((await require('sharp')(abs(row.positive_rel_path)).metadata()).format).toBe('jpeg');
  expect(fs.existsSync(abs(row.thumb_rel_path))).toBe(true);
  if (save) {
    expect(fs.readFileSync(body.rawPath)).toEqual(input);
    expect(abs(row.original_rel_path)).toBe(body.rawPath);
  } else {
    expect(row.original_rel_path).toBe(row.full_rel_path);
    expect(body.rawPath).toBeNull();
  }
});

test('standalone preview returns a bounded sRGB JPEG and metadata from one staged upload; errors clean up', async () => {
  const standalone = buildApp(a => a.use('/api/raw', require('../raw')));
  const post = () => request(standalone).post('/api/raw/preview').attach('file', input, 'scan.dng');
  const source = await require('sharp')({ create: { width: 1600, height: 800, channels: 3, background: '#886644' } }).png().toBuffer();
  raw.decode.mockResolvedValueOnce(source);
  const { body } = await post().expect(200);
  expect(body.result.metadata.camera).toBe('Copy stand');
  const jpeg = Buffer.from(body.result.previewUrl.split(',')[1], 'base64');
  expect(await require('sharp')(jpeg).metadata()).toMatchObject({ width: 1024, height: 512, format: 'jpeg', hasProfile: true });
  const staged = raw.decode.mock.lastCall[0];
  expect(raw.extractMetadata.mock.lastCall[0]).toBe(staged);
  raw.decode.mockRejectedValueOnce(new Error('invalid RAW'));
  await post().expect(500);
  expect(fs.readdirSync(path.dirname(staged))).toEqual([]);
});

test('invalid roll and failed decode or insert leave no extra rows, assets or staged uploads', async () => {
  const uploads = path.join(root, 'uploads');
  const files = () => fs.readdirSync(uploads, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile()).map(entry => path.join(entry.parentPath, entry.name)).sort();
  const before = files();
  await send(1771, false).expect(404);
  raw.decode.mockRejectedValueOnce(new Error('decode failed'));
  await send(1, false).expect(500);
  await runAsync("CREATE TRIGGER reject_photo BEFORE INSERT ON photos BEGIN SELECT RAISE(ABORT,'forced'); END");
  await send(1, true).expect(500);
  expect(files()).toEqual(before);
  expect((await getAsync('SELECT COUNT(*) AS n FROM photos')).n).toBe(2);
});
