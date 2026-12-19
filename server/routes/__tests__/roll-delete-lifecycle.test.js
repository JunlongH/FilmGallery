const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const request = require('supertest');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fg-roll-delete-'));
const dbPath = path.join(tmp, 'test.sqlite');
process.env.DATA_ROOT = tmp;
process.env.SERVER_MODE = 'nas';
process.env.TEST_DB_PATH = dbPath;
jest.mock('../../db', () => require('../../utils/db-coordinator').coordinateDatabase(new (require('sqlite3').Database)(process.env.TEST_DB_PATH)));
const db = require('../../db');
const { runAsync, getAsync } = require('../../utils/db-helpers');
const { buildApp } = require('./_helpers');
const app = buildApp(a => a.use('/api/rolls', require('../rolls')));
const uploads = path.join(tmp, 'uploads');
let closed = false;
const file = (relative, content = relative) => {
  const target = path.join(uploads, relative);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
  return target;
};

beforeAll(async () => {
  await runAsync('PRAGMA foreign_keys=ON');
  await runAsync('CREATE TABLE rolls(id INTEGER PRIMARY KEY, folderName, cover_photo, coverPath, start_date, created_at, display_seq)');
  await runAsync('CREATE TABLE photos(id INTEGER PRIMARY KEY, roll_id REFERENCES rolls(id), filename, full_rel_path, thumb_rel_path, original_rel_path, negative_rel_path, positive_rel_path, positive_thumb_rel_path, negative_thumb_rel_path, deleted_at)');
  await runAsync('CREATE TABLE albums(id INTEGER PRIMARY KEY, cover_photo_id REFERENCES photos(id))');
  await runAsync('CREATE TABLE album_photos(album_id, photo_id REFERENCES photos(id))');
  await runAsync('CREATE TABLE photo_tags(photo_id REFERENCES photos(id), tag_id)');
  await runAsync('CREATE TABLE tags(id INTEGER PRIMARY KEY)');
  await runAsync('CREATE TABLE roll_locations(roll_id REFERENCES rolls(id))');
  await runAsync('CREATE TABLE roll_gear(roll_id REFERENCES rolls(id))');
  await runAsync('CREATE TABLE film_items(roll_id REFERENCES rolls(id), updated_at)');
  await runAsync('CREATE TABLE films(id INTEGER PRIMARY KEY, thumbPath, thumbnail_url)');
});
afterAll(async () => {
  if (!closed) await new Promise(resolve => db.close(resolve));
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('route deletes only owned unshared registered files and cleans relationships', async () => {
  const shared = file('rolls/1/shared.jpg');
  const trash = file('rolls/1/trash-shared.jpg');
  const cover = file('rolls/1/cover-shared.jpg');
  const unique = file('rolls/1/unique.jpg');
  const unregistered = file('rolls/1/unregistered.jpg');
  const external = path.join(tmp, 'outside-original.raw');
  fs.writeFileSync(external, 'external');
  await runAsync("INSERT INTO rolls(id,folderName) VALUES (1,'1'),(2,'2')");
  await runAsync("UPDATE rolls SET coverPath='/uploads/rolls/1/cover-shared.jpg' WHERE id=2");
  await runAsync(`INSERT INTO photos(id,roll_id,full_rel_path,original_rel_path,deleted_at) VALUES
    (1,1,'rolls/1/shared.jpg',NULL,NULL), (2,1,'rolls/1/trash-shared.jpg',NULL,NULL),
    (3,1,'rolls/1/cover-shared.jpg',NULL,NULL), (4,1,'rolls/1/unique.jpg',?,NULL),
    (5,2,'rolls/1/shared.jpg',NULL,NULL), (6,2,'rolls/1/trash-shared.jpg',NULL,'deleted')`, [external]);
  await runAsync('INSERT INTO albums VALUES (1,4)');
  await runAsync('INSERT INTO album_photos VALUES (1,4)');
  await runAsync('INSERT INTO photo_tags VALUES (4,1)');
  await runAsync('INSERT INTO tags VALUES (1)');
  await runAsync('INSERT INTO roll_locations VALUES (1)');
  await runAsync('INSERT INTO roll_gear VALUES (1)');
  await runAsync('INSERT INTO film_items(roll_id) VALUES (1)');
  const result = await request(app).delete('/api/rolls/1');
  expect(result.status).toBe(200);
  expect(result.body.deleted).toBe(1);
  expect(await getAsync('SELECT id FROM rolls WHERE id=1')).toBeNull();
  expect((await getAsync('SELECT COUNT(*) AS count FROM photos WHERE roll_id=1')).count).toBe(0);
  expect((await getAsync('SELECT cover_photo_id FROM albums WHERE id=1')).cover_photo_id).toBeNull();
  expect((await getAsync('SELECT COUNT(*) AS count FROM album_photos')).count).toBe(0);
  expect((await getAsync('SELECT roll_id FROM film_items')).roll_id).toBeNull();
  expect(fs.existsSync(unique)).toBe(false);
  for (const target of [shared, trash, cover, unregistered, external]) expect(fs.existsSync(target)).toBe(true);
  for (const id of [1, 9999]) {
    const missing = await request(app).delete(`/api/rolls/${id}`);
    expect(missing.status).toBe(200);
    expect(missing.body.deleted).toBe(0);
  }
  for (const id of ['0', '-1', '1.5', 'not-a-number']) {
    expect((await request(app).delete(`/api/rolls/${id}`)).status).toBe(400);
  }
  for (const target of [shared, trash, cover, unregistered, external]) expect(fs.existsSync(target)).toBe(true);
});

test('database failure rolls back the roll, photos, references and queued cleanup', async () => {
  const target = file('rolls/3/fail.jpg');
  await runAsync("INSERT INTO rolls(id,folderName) VALUES (3,'3')");
  await runAsync("INSERT INTO photos(id,roll_id,full_rel_path) VALUES (30,3,'rolls/3/fail.jpg')");
  await runAsync('INSERT INTO albums VALUES (3,30)');
  await runAsync("CREATE TRIGGER reject_roll BEFORE DELETE ON rolls WHEN OLD.id=3 BEGIN SELECT RAISE(ABORT,'injected'); END");
  expect((await request(app).delete('/api/rolls/3')).status).toBe(500);
  await runAsync('DROP TRIGGER reject_roll');
  expect(await getAsync('SELECT id FROM rolls WHERE id=3')).toBeTruthy();
  expect(await getAsync('SELECT id FROM photos WHERE id=30')).toBeTruthy();
  expect((await getAsync('SELECT cover_photo_id FROM albums WHERE id=3')).cover_photo_id).toBe(30);
  expect(await getAsync('SELECT path FROM photo_file_cleanup WHERE path=?', ['rolls/3/fail.jpg'])).toBeNull();
  expect(fs.existsSync(target)).toBe(true);
});

test('overlapping requests delete one roll once and preserve its neighbour', async () => {
  const owned = file('rolls/5/owned.jpg');
  const neighbour = file('rolls/6/keep.jpg');
  await runAsync("INSERT INTO rolls(id,folderName) VALUES (5,'5'),(6,'6')");
  await runAsync("INSERT INTO photos(id,roll_id,full_rel_path) VALUES (51,5,'rolls/5/owned.jpg'),(61,6,'rolls/6/keep.jpg')");
  const responses = await Promise.all([request(app).delete('/api/rolls/5'), request(app).delete('/api/rolls/5')]);
  expect(responses.map(result => result.status)).toEqual([200, 200]);
  expect(responses.map(result => result.body.deleted).sort()).toEqual([0, 1]);
  expect(fs.existsSync(owned)).toBe(false);
  expect(fs.existsSync(neighbour)).toBe(true);
  expect(await getAsync('SELECT roll_id FROM photos WHERE id=61')).toEqual({ roll_id: 6 });
});

test('pending cleanup survives process shutdown and is retried on restart', async () => {
  const target = file('rolls/4/restart.jpg');
  await runAsync("INSERT INTO rolls(id,folderName) VALUES (4,'4')");
  await runAsync("INSERT INTO photos(id,roll_id,full_rel_path) VALUES (40,4,'rolls/4/restart.jpg')");
  const original = fs.promises.unlink;
  const spy = jest.spyOn(fs.promises, 'unlink').mockImplementation((name, ...args) => name === target
    ? Promise.reject(Object.assign(new Error('injected'), { code: 'EACCES' })) : original(name, ...args));
  const result = await request(app).delete('/api/rolls/4');
  spy.mockRestore();
  expect(result.status).toBe(200);
  expect(fs.existsSync(target)).toBe(true);
  expect(await getAsync('SELECT path FROM photo_file_cleanup WHERE path=?', ['rolls/4/restart.jpg'])).toBeTruthy();
  await new Promise(resolve => db.close(resolve));
  closed = true;
  const fixture = path.join(__dirname, '../../services/__tests__/photo-cleanup-child.js');
  const child = spawnSync(process.execPath, [fixture, 'retry'], { env: { ...process.env, TEST_DB_PATH: dbPath, DATA_ROOT: tmp, SERVER_MODE: 'nas' }, encoding: 'utf8' });
  expect({ status: child.status, stderr: child.stderr }).toEqual({ status: 0, stderr: '' });
  expect(fs.existsSync(target)).toBe(false);
});
