const fs = require('fs');
const path = require('path');
const os = require('os');
const request = require('supertest');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fg-roll-stage-test-'));
process.env.DATA_ROOT = tmp;
process.env.LOCAL_TMP_ROOT = tmp;
jest.mock('../../db', () => {
  const sqlite3 = require('sqlite3');
  return require('../../utils/db-coordinator').coordinateDatabase(new sqlite3.Database(':memory:'));
});
jest.mock('../../services/gear-service', () => ({ addOrUpdateGear: jest.fn(), formatFixedLensDescription: jest.fn(), getFixedLensInfo: jest.fn(), cleanupFixedLensGear: jest.fn() }));
jest.mock('../../services/roll-service', () => ({ recomputeRollSequence: jest.fn().mockResolvedValue() }));
jest.mock('../../services/photo-upload-service', () => ({
  groupFilesByBaseName: files => files.map(main => ({ main })), sortGroups: groups => groups,
  LocationCache: class { constructor() { this.rollLocationIds = new Set(); } getRollLocationIds() { return []; } },
  processFileForRoll: jest.fn(),
}));
const db = require('../../db');
const photoService = require('../../services/photo-upload-service');
const router = require('../rolls');
const { buildApp } = require('./_helpers');
const app = buildApp(a => a.use('/api/rolls', router));
const run = sql => new Promise((resolve, reject) => db.run(sql, function(err) { err ? reject(err) : resolve(this); }));
const get = sql => new Promise((resolve, reject) => db.get(sql, (err, row) => err ? reject(err) : resolve(row)));
beforeAll(async () => {
  await run('CREATE TABLE rolls (id INTEGER PRIMARY KEY, title, start_date, end_date, camera, lens, photographer, filmId, film_type, notes, film_item_id, camera_equip_id, lens_equip_id, flash_equip_id, scanner_equip_id, scan_resolution, scan_software, scan_lab, scan_date, scan_cost, scan_notes, format, film_back_equip_id, folderName, coverPath)');
  await run('CREATE TABLE photos (id INTEGER PRIMARY KEY, roll_id, frame_number, filename, full_rel_path, thumb_rel_path, negative_rel_path, original_rel_path, positive_rel_path, positive_thumb_rel_path, negative_thumb_rel_path, is_negative_source, caption, taken_at, date_taken, time_taken, location_id, detail_location, country, city, camera, lens, photographer, aperture, shutter_speed, iso, focal_length, latitude, longitude, scanner_equip_id, scan_resolution, scan_software, scan_date, scan_bit_depth, source_make, source_model, source_software, source_lens, source_type, capture_offset, capture_subseconds)');
});
afterAll(async () => { await new Promise(resolve => db.close(resolve)); fs.rmSync(tmp, { recursive: true, force: true }); });
test('slow staging leaves database available and publishes a complete roll', async () => {
  let release, started;
  const ready = new Promise(r => { started = r; });
  const gate = new Promise(r => { release = r; });
  photoService.processFileForRoll.mockImplementationOnce(async ({ file, folderName, localTmpDir }) => {
    started(); await gate;
    const src = path.join(localTmpDir, 'processed.jpg'); fs.writeFileSync(src, 'processed');
    return { stagedOps: [{ type: 'move', src, dest: path.join(tmp, 'uploads', 'rolls', folderName, 'full', 'stage_01.jpg') }], stagedTempArtifacts: [], photoData: { frameNumber: '01', finalName: 'stage_01.jpg', fullRelPath: `rolls/${folderName}/full/stage_01.jpg` } };
  });
  const response = request(app).post('/api/rolls').field('title', 'staged').attach('files', Buffer.from('image'), 'image.jpg').then(x => x);
  await ready;
  const row = await Promise.race([get('SELECT COUNT(*) AS count FROM rolls'), new Promise((_, reject) => setTimeout(() => reject(new Error('query blocked by staging')), 1000))]);
  expect(row.count).toBe(0);
  release();
  const result = await response;
  expect(result.status).toBe(201);
  expect(fs.readFileSync(path.join(tmp, 'uploads', 'rolls', String(result.body.roll.id), 'full', `${result.body.roll.id}_01.jpg`), 'utf8')).toBe('processed');
});
test('processing failure leaves no roll or staging directory', async () => {
  const before = (await get('SELECT COUNT(*) AS count FROM rolls')).count;
  photoService.processFileForRoll.mockRejectedValueOnce(new Error('processing failed'));
  const result = await request(app).post('/api/rolls').attach('files', Buffer.from('bad'), 'bad.jpg');
  expect(result.status).toBe(500);
  expect((await get('SELECT COUNT(*) AS count FROM rolls')).count).toBe(before);
  expect(fs.readdirSync(path.join(tmp, 'uploads', 'rolls')).filter(name => name.startsWith('.roll-stage-'))).toEqual([]);
});

test('rejects tmpFiles traversal and symlinks without touching outside files', async () => {
  const outside = path.join(tmp, 'outside.jpg');
  fs.writeFileSync(outside, 'untouched');
  const local = path.join(tmp, 'uploads-tmp');
  const traversal = await request(app).post('/api/rolls').send({ tmpFiles: [{ tmpName: '../outside.jpg' }] });
  expect(traversal.status).toBe(400);
  let symlinkMade = false;
  try { fs.symlinkSync(outside, path.join(local, 'link.jpg')); symlinkMade = true; } catch (err) { if (!['EPERM', 'EACCES'].includes(err.code)) throw err; }
  if (symlinkMade) {
    const linked = await request(app).post('/api/rolls').send({ tmpFiles: [{ tmpName: 'link.jpg' }] });
    expect(linked.status).toBe(400);
  }
  expect(fs.readFileSync(outside, 'utf8')).toBe('untouched');
});
test('preuploads survive a late database failure and can be retried once', async () => {
  const upload = path.join(tmp, 'uploads-tmp', 'reusable.jpg');
  fs.writeFileSync(upload, 'original image');
  const post = () => request(app).post('/api/rolls').send({
    title: 'retried', tmpFiles: [{ tmpName: 'reusable.jpg', originalName: 'Scan 01.jpg' }]
  });
  const processImage = async ({ file, folderName }) => {
    expect(file.originalName).toBe('Scan 01.jpg');
    return {
      stagedOps: [{ type: 'move', src: file.tmpPath, dest: path.join(tmp, 'uploads', 'rolls', folderName, 'originals', 'stage_01.jpg') }],
      stagedTempArtifacts: [], photoData: { frameNumber: '01', finalName: 'stage_01.jpg', originalRelPath: `rolls/${folderName}/originals/stage_01.jpg` }
    };
  };
  photoService.processFileForRoll.mockImplementationOnce(processImage).mockImplementationOnce(processImage);
  const originalGet = db.get.bind(db);
  const spy = jest.spyOn(db, 'get').mockImplementation((sql, ...args) => {
    if (sql === 'SELECT * FROM rolls WHERE id = ?') {
      queueMicrotask(() => args.at(-1)(new Error('receipt read failed')));
      return db;
    }
    return originalGet(sql, ...args);
  });
  try {
    expect((await post()).status).toBe(500);
  } finally { spy.mockRestore(); }
  expect(await get("SELECT COUNT(*) AS count FROM rolls WHERE title = 'retried'")).toEqual({ count: 0 });
  expect(fs.readFileSync(upload, 'utf8')).toBe('original image');
  const result = await post();
  expect(result.status).toBe(201);
  const { original_rel_path } = await get(`SELECT original_rel_path FROM photos WHERE roll_id = ${result.body.roll.id}`);
  expect(fs.readFileSync(path.join(tmp, 'uploads', original_rel_path), 'utf8')).toBe('original image');
  expect(fs.existsSync(upload)).toBe(false);
});

test('one missing preupload rejects the whole selection before processing', async () => {
  const upload = path.join(tmp, 'uploads-tmp', 'available.jpg');
  fs.writeFileSync(upload, 'keep');
  const before = await get('SELECT COUNT(*) AS count FROM rolls');
  const result = await request(app).post('/api/rolls').send({ tmpFiles: ['available.jpg', 'missing.jpg'] });
  expect(result.status).toBe(400);
  expect(result.body.error).toContain('missing.jpg');
  expect(await get('SELECT COUNT(*) AS count FROM rolls')).toEqual(before);
  expect(fs.readFileSync(upload, 'utf8')).toBe('keep');
});

test.each([
  ['fileMetadata', '{'], ['tmpFiles', '{}'], ['tmpFiles', '[null]'],
  ['start_date', '2026-03-31']
])('early validation cleans a multipart upload (%s, %s)', async (field, value) => {
  const dir = path.join(tmp, 'uploads-tmp');
  const before = fs.readdirSync(dir).sort();
  const result = await request(app).post('/api/rolls').field('end_date', '2026-01-01').field(field, value)
    .attach('files', Buffer.from('direct upload'), 'direct.jpg');
  expect(result.status).toBe(400);
  expect(fs.readdirSync(dir).sort()).toEqual(before);
});

test('disconnect during image processing leaves no roll, removes staging and keeps the preupload', async () => {
  const upload = path.join(tmp, 'uploads-tmp', 'disconnected.jpg');
  fs.writeFileSync(upload, 'keep');
  let processing, release;
  const started = new Promise(resolve => { processing = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  photoService.processFileForRoll.mockImplementationOnce(async () => {
    processing();
    await gate;
    return { stagedOps: [], stagedTempArtifacts: [], photoData: {} };
  });
  const pending = request(app).post('/api/rolls').send({ title: 'disconnected', tmpFiles: ['disconnected.jpg'] });
  pending.end(() => {});
  await started;
  pending.abort();
  await new Promise(resolve => setTimeout(resolve, 20));
  release();
  const directory = path.join(tmp, 'uploads', 'rolls');
  for (let i = 0; i < 100 && fs.readdirSync(directory).some(name => name.startsWith('.roll-stage-')); i++) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  expect(fs.readdirSync(directory).some(name => name.startsWith('.roll-stage-'))).toBe(false);
  expect(await get("SELECT COUNT(*) AS count FROM rolls WHERE title = 'disconnected'")).toEqual({ count: 0 });
  expect(fs.readFileSync(upload, 'utf8')).toBe('keep');
  await new Promise(resolve => pending.app.close(resolve));
});
