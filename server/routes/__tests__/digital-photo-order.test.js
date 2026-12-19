const request = require('supertest');
const { buildApp } = require('./_helpers');

jest.mock('../../db', () => require('../../utils/db-coordinator').coordinateDatabase(new (require('sqlite3').Database)(':memory:')));
const db = require('../../db');
const { runAsync } = require('../../utils/db-helpers');
const { orderAlbumPhotosByDate } = require('../../../packages/shared/albumPhotoOrder');
const app = buildApp(a => a.use('/api/photos', require('../photos')));

beforeAll(async () => {
  await runAsync('CREATE TABLE photos(id INTEGER PRIMARY KEY, roll_id, source_type, deleted_at, date_taken, time_taken, taken_at, capture_subseconds TEXT, lens, camera, photographer, lens_equip_id, camera_equip_id, flash_equip_id, lens_unknown, camera_unknown, photographer_unknown, source_make, source_model, source_lens, source_artist)');
  await runAsync('CREATE TABLE rolls(id, title, film_type, filmId, photographer, camera, lens, camera_equip_id, lens_equip_id)');
  await runAsync('CREATE TABLE films(id, name)');
  await runAsync('CREATE TABLE equip_cameras(id, name, brand, model, mount, has_fixed_lens, fixed_lens_focal_length, fixed_lens_max_aperture)');
  await runAsync('CREATE TABLE equip_lenses(id, name, brand, model, focal_length_min, focal_length_max, max_aperture)');
  await runAsync('CREATE TABLE equip_flashes(id, name, brand, guide_number)');
  await runAsync('CREATE TABLE photo_tags(photo_id, tag_id)');
  await runAsync('CREATE TABLE tags(id, name)');
  const rows = [
    [1, '2025-03-01', '09:00:00', null, '900'],
    [2, '2025-03-01', '09:00:00', null, '12'],
    [3, null, null, '2025-03-01T09:00:00.08+12:00', null],
    [4, '2025-03-01', '09:00:00', '2025-02-28T09:00:00.99', null],
    [5, '2025-03-01', null, null, null],
    [6, null, null, null, null],
    [7, '2025-02-28', '23:59:59', null, null],
    [8, '2025-03-01', '09:00:00.120-05:00', null, null],
  ];
  for (const row of rows) {
    await runAsync("INSERT INTO photos(id,date_taken,time_taken,taken_at,capture_subseconds,source_type) VALUES(?,?,?,?,?,'digital')", row);
  }
});

afterAll(() => new Promise(resolve => db.close(resolve)));

test.each([
  ['desc', [1, 8, 2, 3, 4, 5, 7, 6]],
  ['asc', [7, 4, 3, 2, 8, 1, 5, 6]],
])('digital date order (%s) matches the album across page boundaries', async (order, expected) => {
  const rows = [];
  for (let page = 1; page <= 4; page++) {
    const { body } = await request(app).get('/api/photos').query({ mode: 'digital', sort: 'date_taken', order, page, pageSize: 2 }).expect(200);
    expect(body.hasMore).toBe(page < 4);
    rows.push(...body.data);
  }
  expect(rows.map(photo => photo.id)).toEqual(expected);
  expect(orderAlbumPhotosByDate(rows, order).map(photo => photo.id)).toEqual(expected);
});

test('month filter and order use the camera calendar day even for offset timestamps', async () => {
  const { body } = await request(app).get('/api/photos').query({ mode: 'digital', ym: '2025-03', page: 1, pageSize: 4 }).expect(200);
  expect(body.total).toBe(6);
  expect(body.data.map(photo => photo.id)).toEqual([1, 8, 2, 3]);
});
