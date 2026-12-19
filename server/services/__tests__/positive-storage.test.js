const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const sharp = require('sharp');

let root, db, runAsync, getAsync, storePositive, executeImport, image, photo;
const previous = { DATA_ROOT: process.env.DATA_ROOT, DB_PATH: process.env.DB_PATH, ALLOWED_BROWSE_PATHS: process.env.ALLOWED_BROWSE_PATHS };
beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'fg-positive-'));
  process.env.DATA_ROOT = root;
  process.env.DB_PATH = path.join(root, 'film.db');
  process.env.ALLOWED_BROWSE_PATHS = root;
  db = require('../../db');
  ({ runAsync, getAsync } = require('../../utils/db-helpers'));
  ({ storePositive } = require('../positive-storage'));
  ({ executeImport } = require('../import-service'));
  await require('../../utils/run-all-migrations').runAllMigrations();
  await runAsync("INSERT INTO rolls (id, title) VALUES (1, 'test')");
  await runAsync("INSERT INTO photos (id, roll_id, filename) VALUES (1, 1, 'scan.jpg'), (2, 1, 'scan2.jpg'), (3, 1, 'scan3.jpg'), (4, 1, 'scan4.jpg')");
  image = path.join(root, 'input.jpg');
  await sharp({ create: { width: 8, height: 8, channels: 3, background: 'red' } }).jpeg().toFile(image);
  photo = await getAsync('SELECT * FROM photos WHERE id=1');
});
afterAll(async () => {
  if (db) {
    await require('../../utils/prepared-statements').finalizeAll();
    await new Promise((resolve, reject) => db.close(err => err ? reject(err) : resolve()));
  }
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  if (root) await fs.rm(root, { recursive: true, force: true });
});

test('an interrupted copy, stale writer and failed database write preserve the published positive', async () => {
  const first = await storePositive(photo, image);
  const published = await getAsync('SELECT * FROM photos WHERE id=1');
  const dir = path.dirname(first.positive_abs_path);
  const files = (await fs.readdir(dir)).sort();
  const bytes = await fs.readFile(first.positive_abs_path);
  await expect(storePositive(photo, image)).rejects.toMatchObject({ status: 409 });
  await expect(storePositive(published, image, { signal: AbortSignal.abort() })).rejects.toThrow();
  await runAsync("CREATE TRIGGER fail_positive BEFORE UPDATE ON photos BEGIN SELECT RAISE(ABORT,'injected failure'); END");
  try { await expect(storePositive(published, image)).rejects.toThrow('injected failure'); }
  finally { await runAsync('DROP TRIGGER fail_positive'); }
  await require('../photo-file-cleanup').drainCleanup();
  expect((await fs.readdir(dir)).sort()).toEqual(files);
  expect(await fs.readFile(first.positive_abs_path)).toEqual(bytes);
  expect((await getAsync('SELECT positive_rel_path FROM photos WHERE id=1')).positive_rel_path).toBe(first.positive_rel_path);
});

test.each(['.partial', '-thumb.jpg', '.jpg', '.owner'])('existing allocation file %s is never overwritten or removed', async suffix => {
  const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const directory = path.join(root, 'uploads', 'rolls', '1', 'positive');
  await fs.mkdir(directory, { recursive: true });
  const target = path.join(directory, `2-${id}${suffix}`);
  await fs.writeFile(target, 'existing');
  await expect(storePositive(await getAsync('SELECT * FROM photos WHERE id=2'), image, { allocationId: id })).rejects.toMatchObject({ code: 'EEXIST' });
  expect(await fs.readFile(target, 'utf8')).toBe('existing');
  await fs.unlink(target);
  await require('../photo-file-cleanup').drainCleanup();
});

test('recovery never deletes files without an ownership marker', async () => {
  const id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const target = path.join(root, 'uploads', 'rolls', '1', 'positive', `2-${id}.jpg`);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, 'unrelated');
  await require('../positive-storage').discardIncompletePositive(1, 2, id);
  expect(await fs.readFile(target, 'utf8')).toBe('unrelated');
  await fs.unlink(target);
});

test('recovery preserves a marked file now referenced by another photo', async () => {
  const id = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const rel = `rolls/1/positive/2-${id}.jpg`;
  const target = path.join(root, 'uploads', rel);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, 'shared');
  const stat = await fs.lstat(target, { bigint: true });
  const marker = target.replace(/\.jpg$/, '.owner');
  await fs.writeFile(marker, JSON.stringify([{ suffix: '.jpg', dev: String(stat.dev), ino: String(stat.ino) }]));
  await runAsync('UPDATE photos SET original_rel_path=? WHERE id=3', [rel]);
  await require('../positive-storage').discardIncompletePositive(1, 2, id);
  await require('../photo-file-cleanup').drainCleanup();
  expect(await fs.readFile(target, 'utf8')).toBe('shared');
  await runAsync('UPDATE photos SET original_rel_path=NULL WHERE id=3');
  await fs.unlink(target);
});

test('recovery retains its marker if durable queue insertion fails', async () => {
  const id = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const target = path.join(root, 'uploads', 'rolls', '1', 'positive', `2-${id}.jpg`);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, 'owned');
  const stat = await fs.lstat(target, { bigint: true });
  const marker = target.replace(/\.jpg$/, '.owner');
  await fs.writeFile(marker, JSON.stringify([{ suffix: '.jpg', dev: String(stat.dev), ino: String(stat.ino) }]));
  await require('../photo-file-cleanup').ensureQueue();
  await runAsync("CREATE TRIGGER fail_cleanup_enqueue BEFORE INSERT ON photo_file_cleanup BEGIN SELECT RAISE(ABORT, 'queue failure'); END");
  try { await expect(require('../positive-storage').discardIncompletePositive(1, 2, id)).rejects.toThrow('queue failure'); }
  finally { await runAsync('DROP TRIGGER fail_cleanup_enqueue'); }
  expect(await fs.readFile(marker, 'utf8')).toContain(String(stat.ino));
  expect(await fs.readFile(target, 'utf8')).toBe('owned');
  await require('../positive-storage').discardIncompletePositive(1, 2, id);
  await require('../photo-file-cleanup').drainCleanup();
  await expect(fs.stat(target)).rejects.toMatchObject({ code: 'ENOENT' });
});

test('equipment references protect a replaced managed positive', async () => {
  await runAsync("INSERT INTO rolls (id, title) VALUES (29, 'equipment reference')");
  await runAsync("INSERT INTO photos (id, roll_id, filename) VALUES (29, 29, 'scan.jpg')");
  const first = await storePositive(await getAsync('SELECT * FROM photos WHERE id=29'), image);
  await runAsync('INSERT INTO equip_cameras (name, image_path) VALUES (?, ?)', ['Shared photo', '/uploads/' + first.positive_rel_path]);
  await storePositive(await getAsync('SELECT * FROM photos WHERE id=29'), image);
  await require('../photo-file-cleanup').drainCleanup();
  expect(await fs.stat(first.positive_abs_path)).toBeTruthy();
});

test('replacement rolls back when the old positive cannot be queued', async () => {
  await runAsync("INSERT INTO rolls (id, title) VALUES (30, 'queue rollback')");
  await runAsync("INSERT INTO photos (id, roll_id, filename) VALUES (30, 30, 'scan.jpg')");
  const first = await storePositive(await getAsync('SELECT * FROM photos WHERE id=30'), image);
  const previous = await getAsync('SELECT * FROM photos WHERE id=30');
  await runAsync("CREATE TRIGGER fail_retirement BEFORE INSERT ON photo_file_cleanup BEGIN SELECT RAISE(ABORT, 'retirement failure'); END");
  try { await expect(storePositive(previous, image)).rejects.toThrow('retirement failure'); }
  finally { await runAsync('DROP TRIGGER fail_retirement'); }
  expect((await getAsync('SELECT positive_rel_path FROM photos WHERE id=30')).positive_rel_path).toBe(first.positive_rel_path);
  expect(await fs.stat(first.positive_abs_path)).toBeTruthy();
});

test('batch FilmLab publication reuses the legacy scan and leaves its filename and bytes intact', async () => {
  const { uploadsDir } = require('../../config/paths');
  const { renderToLibrary } = require('../render-service');
  const scan = 'rolls/1/full/batch_pos.jpg';
  const file = path.join(uploadsDir, scan);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.copyFile(image, file);
  await runAsync("INSERT INTO photos(id, roll_id, filename, full_rel_path) VALUES(128, 1, 'batch_pos.jpg', ?)", [scan]);
  const first = await renderToLibrary(128, { exposure: -31 });
  const jpeg = await fs.readFile(path.join(uploadsDir, first.positivePath));
  expect((await sharp(jpeg).metadata()).icc).toBeDefined();
  const second = await renderToLibrary(128, { exposure: -31 });
  expect(await fs.readFile(path.join(uploadsDir, second.positivePath))).toEqual(jpeg);
  expect(await fs.readFile(file)).toEqual(await fs.readFile(image));
  expect(await getAsync('SELECT * FROM photos WHERE id=128')).toMatchObject({
    filename: 'batch_pos.jpg', full_rel_path: scan, positive_rel_path: second.positivePath,
  });
});

test('FilmLab preview and competing publishes preserve a legacy scan with the old output filename', async () => {
  const express = require('express');
  const request = require('supertest');
  const { uploadsDir } = require('../../config/paths');
  const app = express().use(express.json()).use('/api/filmlab', require('../../routes/filmlab'));
  const scan = 'rolls/1/full/1_08.jpg';
  const directory = path.join(uploadsDir, 'rolls/1/full');
  await fs.mkdir(directory, { recursive: true });
  await fs.copyFile(image, path.join(uploadsDir, scan));
  await runAsync("INSERT INTO photos (id, roll_id, frame_number, filename, full_rel_path) VALUES (8, 1, '08', '1_08.jpg', ?)", [scan]);
  const payload = { photoId: 8, sourceType: 'original', params: { exposure: -50 }, maxWidth: 3 };
  const preview = await request(app).post('/api/filmlab/preview').send(payload).expect(200);
  expect(await sharp(preview.body).metadata()).toMatchObject({ format: 'jpeg', width: 3, height: 3 });
  expect((await getAsync('SELECT positive_rel_path FROM photos WHERE id=8')).positive_rel_path).toBeNull();

  // Both requests must have selected the same previous positive before either commits.
  const pool = require('../render-worker-pool');
  const processImage = pool.processImage;
  let arrivals = 0;
  let release;
  const bothSelected = new Promise(resolve => { release = resolve; });
  const barrier = jest.spyOn(pool, 'processImage').mockImplementation(async (...args) => {
    if (++arrivals === 2) release();
    await bothSelected;
    return processImage(...args);
  });
  let results;
  try {
    results = await Promise.all(['/render', '/export'].map(route =>
      request(app).post('/api/filmlab' + route).send(payload)));
  } finally {
    release();
    barrier.mockRestore();
  }
  expect(results.map(result => result.status).sort()).toEqual([200, 409]);
  const result = results.find(item => item.status === 200);
  const row = await getAsync('SELECT * FROM photos WHERE id=8');
  expect(row).toMatchObject({ full_rel_path: scan, positive_rel_path: result.body.path, filename: '1_08.jpg' });
  expect(await fs.readFile(path.join(uploadsDir, scan))).toEqual(await fs.readFile(image));
  expect(await sharp(path.join(uploadsDir, row.positive_rel_path)).metadata()).toMatchObject({ format: 'jpeg', width: 8, height: 8 });
  expect(await fs.stat(path.join(uploadsDir, row.positive_thumb_rel_path))).toBeDefined();
});

test('cancel between two external imports leaves the completed photo available and the next untouched', async () => {
  const controller = new AbortController();
  const matches = [1, 2].map(photoId => ({ photoId, file: image, status: photoId === 1 ? 'conflict' : 'matched' }));
  const result = await executeImport(1, matches, { signal: controller.signal, onProgress: () => controller.abort() });
  expect(result.success).toBe(1);
  expect(result.failed).toBe(0);
  expect((await getAsync('SELECT positive_rel_path FROM photos WHERE id=2')).positive_rel_path).toBeNull();
});

test('the import API reports partial results and the filename that needs retrying', async () => {
  const express = require('express');
  const request = require('supertest');
  const app = express().use(express.json()).use('/api/import', require('../../routes/import'));
  const bad = path.join(root, 'damaged.jpg');
  await fs.writeFile(bad, 'incomplete upload');
  const submit = await request(app).post('/api/import/execute').send({
    rollId: 1,
    matches: [{ file: image, photoId: 3, status: 'matched' }, { file: bad, photoId: 4, status: 'matched' }],
  }).expect(200);
  const url = '/api/import/' + submit.body.jobId;
  let progress;
  for (let i = 0; i < 100; i++) {
    progress = (await request(app).get(url + '/progress').expect(200)).body;
    if (progress.status !== 'processing') break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  expect(progress).toMatchObject({ status: 'partial', completed: 1, failed: 1 });
  expect(progress.errors[0]).toMatchObject({ file: bad, photoId: 4 });
  const firstPositive = await getAsync('SELECT positive_rel_path FROM photos WHERE id=3');
  const firstResult = progress.results[0];
  await request(app).post(url + '/retry').expect(200);
  for (let i = 0; i < 100; i++) {
    progress = (await request(app).get(url + '/progress').expect(200)).body;
    if (progress.status !== 'processing') break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  expect(progress).toMatchObject({ status: 'partial', completed: 1, failed: 1, results: [firstResult] });
  expect(await getAsync('SELECT positive_rel_path FROM photos WHERE id=3')).toEqual(firstPositive);
  await fs.copyFile(image, bad);
  await request(app).post(url + '/retry').expect(200);
  for (let i = 0; i < 100; i++) {
    progress = (await request(app).get(url + '/progress').expect(200)).body;
    if (progress.status !== 'processing') break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  expect(progress).toMatchObject({ status: 'completed', completed: 2, failed: 0 });
  expect(progress.results).toHaveLength(2);
  expect(progress.results[0]).toEqual(firstResult);
  expect(await getAsync('SELECT positive_rel_path FROM photos WHERE id=3')).toEqual(firstPositive);
  await request(app).post(url + '/retry').expect(409);
  await request(app).delete(url).expect(200);
});

test('whole-roll import and batch exports exclude photos already in the recycle bin', async () => {
  const express = require('express');
  const request = require('supertest');
  const app = express().use(express.json());
  app.use('/download', require('../../routes/batch-download'));
  app.use('/render', require('../../routes/batch-render'));
  await runAsync("INSERT INTO rolls(id,title) VALUES(91,'archived frames')");
  await runAsync("INSERT INTO photos(id,roll_id,filename,deleted_at) VALUES(91,91,'hidden.jpg',CURRENT_TIMESTAMP)");
  expect(await require('../import-service').getPhotosForRoll(91)).toEqual([]);
  const availability = await request(app).get('/download/availability').query({ rollId: 91, scope: 'all' }).expect(200);
  expect(availability.body.total).toBe(0);
  await request(app).post('/render/library').send({ rollId: 91, scope: 'selected', photoIds: [91] }).expect(400);
});

test('photo edits and labels roll back together when a tag write fails', async () => {
  const express = require('express');
  const request = require('supertest');
  const app = express().use(express.json()).use('/api/photos', require('../../routes/photos'));
  await request(app).put('/api/photos/1').send({ rating: 1, tags: ['first'] }).expect(200);
  await runAsync("CREATE TRIGGER fail_tag BEFORE INSERT ON photo_tags BEGIN SELECT RAISE(ABORT,'injected tag failure'); END");
  try { await request(app).put('/api/photos/1').send({ rating: 2, tags: ['new'] }).expect(500); }
  finally { await runAsync('DROP TRIGGER fail_tag'); }
  expect((await getAsync('SELECT rating FROM photos WHERE id=1')).rating).toBe(1);
  expect((await getAsync('SELECT name FROM tags JOIN photo_tags ON tags.id=tag_id WHERE photo_id=1')).name).toBe('first');
});

test('photo edits preserve independent tags and restore existing gear when replacement fails', async () => {
  const express = require('express');
  const request = require('supertest');
  const app = express().use(express.json()).use('/api/photos', require('../../routes/photos'));
  await runAsync("INSERT INTO tags (name) VALUES ('reserved')");
  await request(app).put('/api/photos/1').send({ camera: 'Nikon', tags: ['film'] }).expect(200);
  expect(await getAsync("SELECT id FROM tags WHERE name='reserved'")).toBeDefined();
  await runAsync("CREATE TRIGGER reject_gear BEFORE INSERT ON roll_gear BEGIN SELECT RAISE(ABORT,'injected gear failure'); END");
  try { await request(app).put('/api/photos/1').send({ camera: 'Nikon F3', tags: ['new'] }).expect(500); }
  finally { await runAsync('DROP TRIGGER reject_gear'); }
  expect(await getAsync('SELECT camera FROM photos WHERE id=1')).toEqual({ camera: 'Nikon' });
  expect(await getAsync("SELECT value FROM roll_gear WHERE roll_id=1 AND type='camera'")).toEqual({ value: 'Nikon' });
  expect(await getAsync('SELECT name FROM tags JOIN photo_tags ON tags.id=tag_id WHERE photo_id=1')).toEqual({ name: 'film' });
});

test('cover selection cannot publish a stale reference during positive retirement', async () => {
  const { setRollCover } = require('../roll-service');
  await runAsync("INSERT INTO rolls (id, title) VALUES (21, 'cover race')");
  await runAsync("INSERT INTO photos (id, roll_id, filename) VALUES (21, 21, 'scan.jpg')");
  const first = await storePositive(await getAsync('SELECT * FROM photos WHERE id=21'), image);
  const prior = await getAsync('SELECT * FROM photos WHERE id=21');
  let unblock, retirementStarted;
  const entered = new Promise(resolve => { retirementStarted = resolve; });
  const resume = new Promise(resolve => { unblock = resolve; });
  const realUnlink = fs.unlink.bind(fs);
  const unlink = jest.spyOn(fs, 'unlink');
  unlink.mockImplementation(async file => {
    if (file === first.positive_abs_path) { retirementStarted(); await resume; }
    return realUnlink(file);
  });
  try {
    const stored = await storePositive(prior, image);
    const retirement = require('../photo-file-cleanup').drainCleanup();
    await entered;
    const cover = setRollCover(21, { photoId: 21 });
    unblock();
    const [, result] = await Promise.all([retirement, cover]);
    expect(result.cover_photo).toBe(stored.positive_rel_path);
    expect(await fs.stat(path.join(root, 'uploads', result.cover_photo))).toBeTruthy();
    await expect(setRollCover(21, { filename: first.positive_rel_path })).rejects.toThrow('Photo not found');
    await expect(setRollCover(21, { filename: 'https://example.test/uploads/' + first.positive_rel_path + '?v=1' })).rejects.toThrow('Photo not found');
    expect((await getAsync('SELECT cover_photo FROM rolls WHERE id=21')).cover_photo).toBe(stored.positive_rel_path);
  } finally { unblock(); unlink.mockRestore(); }
});

test('a cover already referencing an old positive keeps that file during replacement', async () => {
  const { setRollCover } = require('../roll-service');
  await runAsync("INSERT INTO rolls (id, title) VALUES (22, 'cover retention')");
  await runAsync("INSERT INTO photos (id, roll_id, filename) VALUES (22, 22, 'scan.jpg')");
  const first = await storePositive(await getAsync('SELECT * FROM photos WHERE id=22'), image);
  await setRollCover(22, { photoId: 22 });
  await storePositive(await getAsync('SELECT * FROM photos WHERE id=22'), image);
  await require('../photo-file-cleanup').drainCleanup();
  expect((await getAsync('SELECT cover_photo FROM rolls WHERE id=22')).cover_photo).toBe(first.positive_rel_path);
  expect(await fs.stat(first.positive_abs_path)).toBeTruthy();
});

test('a film thumbnail referencing an old positive retains the file', async () => {
  await runAsync("INSERT INTO rolls (id, title) VALUES (23, 'film cover retention')");
  await runAsync("INSERT INTO photos (id, roll_id, filename) VALUES (23, 23, 'scan.jpg')");
  const first = await storePositive(await getAsync('SELECT * FROM photos WHERE id=23'), image);
  await runAsync('INSERT INTO films (name, thumbPath, thumbnail_url) VALUES (?, ?, ?)', ['Reference', '/uploads/' + first.positive_rel_path, null]);
  await storePositive(await getAsync('SELECT * FROM photos WHERE id=23'), image);
  await require('../photo-file-cleanup').drainCleanup();
  expect(await fs.stat(first.positive_abs_path)).toBeTruthy();
});


test('absolute cover URL with a query string defers retirement', async () => {
  const { setRollCover } = require('../roll-service');
  await runAsync("INSERT INTO rolls (id, title) VALUES (24, 'URL cover retention')");
  await runAsync("INSERT INTO photos (id, roll_id, filename) VALUES (24, 24, 'scan.jpg')");
  const first = await storePositive(await getAsync('SELECT * FROM photos WHERE id=24'), image);
  const url = 'https://example.test/uploads/' + first.positive_rel_path + '?v=1';
  await setRollCover(24, { filename: url });
  await storePositive(await getAsync('SELECT * FROM photos WHERE id=24'), image);
  await require('../photo-file-cleanup').drainCleanup();
  expect((await getAsync('SELECT coverPath FROM rolls WHERE id=24')).coverPath).toBe(url);
  expect(await fs.stat(first.positive_abs_path)).toBeTruthy();
});


test('relative cover URL with a query string defers retirement', async () => {
  const { setRollCover } = require('../roll-service');
  await runAsync('UPDATE rolls SET coverPath = NULL, cover_photo = NULL WHERE id = 24');
  await runAsync("INSERT INTO rolls (id, title) VALUES (25, 'relative URL cover')");
  await runAsync("INSERT INTO photos (id, roll_id, filename) VALUES (25, 25, 'scan.jpg')");
  const first = await storePositive(await getAsync('SELECT * FROM photos WHERE id=25'), image);
  await setRollCover(25, { filename: '/uploads/' + first.positive_rel_path + '?v=1' });
  await storePositive(await getAsync('SELECT * FROM photos WHERE id=25'), image);
  await require('../photo-file-cleanup').drainCleanup();
  expect(await fs.stat(first.positive_abs_path)).toBeTruthy();
});

test('an unrelated absolute cover URL does not block another photo retirement', async () => {
  const { setRollCover } = require('../roll-service');
  await runAsync("INSERT INTO rolls (id, title) VALUES (26, 'unrelated cover')");
  await runAsync("INSERT INTO photos (id, roll_id, filename) VALUES (26, 26, 'scan.jpg')");
  const first = await storePositive(await getAsync('SELECT * FROM photos WHERE id=26'), image);
  const retained = await getAsync('SELECT * FROM photos WHERE id=24');
  await setRollCover(24, { filename: 'https://example.test/uploads/' + retained.positive_rel_path + '?cache=1' });
  await storePositive(await getAsync('SELECT * FROM photos WHERE id=26'), image);
  await require('../photo-file-cleanup').drainCleanup();
  await expect(fs.stat(first.positive_abs_path)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await fs.stat(path.join(root, 'uploads', retained.positive_rel_path))).toBeTruthy();
});

test('a legacy custom filename is never reclaimed', async () => {
  await runAsync("INSERT INTO rolls (id, title) VALUES (27, 'legacy')");
  await runAsync("INSERT INTO photos (id, roll_id, filename, positive_rel_path) VALUES (27, 27, 'scan.jpg', 'rolls/27/positive/27-scan.jpg')");
  const legacy = path.join(root, 'uploads', 'rolls', '27', 'positive', '27-scan.jpg');
  await fs.mkdir(path.dirname(legacy), { recursive: true });
  await fs.copyFile(image, legacy);
  await storePositive(await getAsync('SELECT * FROM photos WHERE id=27'), image);
  expect(await fs.stat(legacy)).toBeTruthy();
});

test('an unparseable cover reference conservatively delays retirement', async () => {
  await runAsync("INSERT INTO rolls (id, title, coverPath) VALUES (28, 'unknown URL', 'https://bad/%zz')");
  await runAsync("INSERT INTO photos (id, roll_id, filename) VALUES (28, 28, 'scan.jpg')");
  const first = await storePositive(await getAsync('SELECT * FROM photos WHERE id=28'), image);
  await storePositive(await getAsync('SELECT * FROM photos WHERE id=28'), image);
  expect(await fs.stat(first.positive_abs_path)).toBeTruthy();
});

test('upload references decode paths while preserving unknown schemes', () => {
  const { normalizeUploadReference } = require('../../utils/upload-reference');
  const expected = 'rolls/2/positive/2-example.jpg';
  expect(normalizeUploadReference('https://example.test/uploads/rolls/%32/positive/2-example.jpg?v=1')).toBe(expected);
  expect(normalizeUploadReference('/uploads/rolls/2/positive/2-example.jpg#preview')).toBe(expected);
  expect(normalizeUploadReference('uploads/rolls/2/positive/2-example.jpg')).toBe(expected);
  expect(normalizeUploadReference('https://example.test/avatar.png')).toBeNull();
  expect(normalizeUploadReference('data:image/png,abc')).toBeUndefined();
  expect(normalizeUploadReference('https://example.test/uploads/%zz')).toBeUndefined();
});
