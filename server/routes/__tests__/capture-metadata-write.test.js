const request = require('supertest');
const { buildApp } = require('./_helpers');

jest.mock('../../db', () => require('../../utils/db-coordinator').coordinateDatabase(new (require('sqlite3').Database)(':memory:')));
const db = require('../../db');
const { getAsync, runAsync } = require('../../utils/db-helpers');
const { captureDateSql, captureTimeSql, resolveCaptureTime } = require('../../utils/capture-time');
const router = require('../photos');
const app = buildApp(a => a.use('/api/photos', router));
const put = patch => request(app).put('/api/photos/1').send(patch);

beforeAll(async () => {
  await runAsync('CREATE TABLE rolls(id INTEGER PRIMARY KEY,start_date,end_date,camera,lens,photographer,camera_equip_id,lens_equip_id)');
  await runAsync('CREATE TABLE photos(id INTEGER PRIMARY KEY, roll_id, source_type, date_taken, time_taken, taken_at, capture_offset, capture_subseconds, latitude, longitude, altitude, lens, lens_equip_id, lens_unknown INTEGER DEFAULT 0, camera, camera_equip_id, camera_unknown INTEGER DEFAULT 0, photographer, photographer_unknown INTEGER DEFAULT 0, source_make, source_model, source_lens, source_artist, notes, copyright, flash_state)');
  await runAsync('CREATE TABLE equip_lenses(id INTEGER PRIMARY KEY,name,brand,model,deleted_at)');
  await runAsync('CREATE TABLE equip_cameras(id INTEGER PRIMARY KEY,name,brand,model,has_fixed_lens,fixed_lens_focal_length,fixed_lens_max_aperture,deleted_at)');
  await runAsync('CREATE TABLE roll_gear(roll_id, type, value, UNIQUE(roll_id,type,value))');
  await runAsync("INSERT INTO equip_lenses(id,name) VALUES(2,'Lens A')");
  await runAsync("INSERT INTO rolls(id,start_date,end_date,lens_equip_id) VALUES(1,'2026-10-01','2026-10-31',2)");
});

beforeEach(async () => {
  await runAsync('DELETE FROM photos');
  await runAsync('INSERT INTO photos(id,latitude,longitude) VALUES(1,12,25)');
});
afterAll(() => new Promise(resolve => db.close(resolve)));

test('legacy and split edits keep capture time in sync and preserve date-only precision', async () => {
  expect((await put({ taken_at: '2026-10-08T08:17:45.003+08:00' })).status).toBe(200);
  expect(await getAsync('SELECT * FROM photos')).toMatchObject({ date_taken: '2026-10-08', time_taken: '08:17:45', capture_subseconds: '003', capture_offset: '+08:00' });
  expect((await put({ time_taken: '16:30' })).status).toBe(200);
  expect(await getAsync('SELECT * FROM photos')).toMatchObject({ taken_at: '2026-10-08T16:30:00', capture_subseconds: null });
  expect((await put({ time_taken: null })).status).toBe(200);
  expect(await getAsync('SELECT * FROM photos')).toMatchObject({ taken_at: '2026-10-08', time_taken: null, capture_offset: null });
  expect((await put({ date_taken: null })).status).toBe(200);
  expect(await getAsync('SELECT * FROM photos')).toMatchObject({ taken_at: null, time_taken: null, date_taken: null });
});

test('conflicting dates, impossible dates and legacy film dates outside the roll are rejected atomically', async () => {
  await runAsync('UPDATE photos SET roll_id=1');
  for (const patch of [
    { taken_at: '2026-10-01', date_taken: '2026-10-02' }, { date_taken: '2026-10-32' },
    { taken_at: '2026-11-01T00:00:01' }, { time_taken: '15:00' }
  ]) expect((await put({ ...patch, notes: 'must roll back' })).status).toBe(400);
  expect(await getAsync('SELECT notes,taken_at FROM photos')).toEqual({ notes: null, taken_at: null });
});

test('a GPS nudge uses the existing other coordinate; zero, clearing and unknown are distinct', async () => {
  expect((await put({ latitude: 0, altitude: 0 })).status).toBe(200);
  expect(await getAsync('SELECT latitude,longitude,altitude FROM photos')).toEqual({ latitude: 0, longitude: 25, altitude: 0 });
  expect((await put({ longitude: null })).status).toBe(400);
  expect((await put({ longitude: null, latitude: null })).status).toBe(200);
});

test('date correction retains a legacy known offset and fractional seconds', async () => {
  await runAsync("UPDATE photos SET date_taken='2026-10-01T08:17:45.003-03:30'");
  expect((await put({ date_taken: '2026-10-02' })).status).toBe(200);
  expect(await getAsync('SELECT * FROM photos')).toMatchObject({
    date_taken: '2026-10-02', time_taken: '08:17:45', capture_offset: '-03:30', capture_subseconds: '003'
  });
});

test('lens edits detach stale IDs, validate assignments and distinguish inheritance from unknown', async () => {
  expect((await put({ lens_equip_id: 2 })).status).toBe(200);
  expect(await getAsync('SELECT * FROM photos')).toMatchObject({ lens: 'Lens A', lens_equip_id: 2, lens_unknown: 0 });
  expect((await put({ lens: 'Handwritten B' })).status).toBe(200);
  expect(await getAsync('SELECT * FROM photos')).toMatchObject({ lens: 'Handwritten B', lens_equip_id: null });
  expect((await put({ lens_equip_id: 999 })).status).toBe(400);
  expect((await put({ lens_equip_id: [2] })).status).toBe(400);
  expect((await put({ lens_mode: 'unknown' })).status).toBe(200);
  expect(await getAsync('SELECT * FROM photos')).toMatchObject({ lens: null, lens_equip_id: null, lens_unknown: 1 });
  expect((await put({ lens_mode: 'inherit' })).status).toBe(200);
  expect(await getAsync('SELECT * FROM photos')).toMatchObject({ lens: null, lens_equip_id: null, lens_unknown: 0 });
});

test('saving a legacy form with its unchanged inherited gear keeps the inheritance', async () => {
  await runAsync('UPDATE photos SET roll_id=1');
  expect((await put({ lens: 'Lens A', lens_equip_id: 2, notes: 'edited' })).status).toBe(200);
  expect(await getAsync('SELECT lens,lens_equip_id,notes FROM photos')).toEqual({ lens: null, lens_equip_id: null, notes: 'edited' });
  expect((await put({ lens_mode: 'set', lens: 'Lens A', lens_equip_id: 2 })).status).toBe(200);
  expect(await getAsync('SELECT lens,lens_equip_id FROM photos')).toEqual({ lens: 'Lens A', lens_equip_id: 2 });
});

test.each([
  ['film', '2026-10-08', null, '2026-10-08T12:00:00', null],
  ['film', '2026-10-08', '12:00', '2026-10-08T12:00:00', '12:00:00'],
  [null, '2026-10-08', null, '2026-10-08T08:17:45', '08:17:45'],
  ['digital', null, null, '2026-10-08T00:00:00Z', '00:00:00'],
  ['film', '2026-10-08', null, '2026-10-09T08:17:45', null],
  ['film', '2026-99-02', null, '2026-10-08T08:17:45', '08:17:45']
])('SQL and JS resolve capture precision together (%s %s %s %s)', async (mode, date, time, stamp, expected) => {
  await runAsync('UPDATE photos SET source_type=?, date_taken=?, time_taken=?, taken_at=?', [mode,date,time,stamp]);
  const row = await getAsync(`SELECT p.*, ${captureDateSql('p')} AS d, ${captureTimeSql('p')} AS t FROM photos p`);
  expect(resolveCaptureTime(row)).toMatchObject({ date: row.d, time: expected });
  expect(row.t).toBe(expected);
});
