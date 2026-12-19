const request = require('supertest');
const express = require('express');
jest.mock('../../db', () => require('../../utils/db-coordinator').coordinateDatabase(new (require('sqlite3').Database)(':memory:')));
const db = require('../../db');
const { runAsync } = require('../../utils/db-helpers');
const router = require('../stats');
const app = express();
app.use('/api/stats', router);

beforeAll(async () => {
  await runAsync('CREATE TABLE photos(id INTEGER PRIMARY KEY, source_type, deleted_at, rating, taken_at, camera, city, country, location_id, roll_id)');
  await runAsync('CREATE TABLE locations(id INTEGER PRIMARY KEY, city_name, country_name)');
  await runAsync('CREATE TABLE tags(id INTEGER PRIMARY KEY, name)');
  await runAsync('CREATE TABLE photo_tags(photo_id, tag_id)');
  await runAsync("INSERT INTO locations VALUES (1, 'Linked', 'X')");
  await runAsync("INSERT INTO tags VALUES (1, 'Theme')");
  await runAsync(`INSERT INTO photos(id,source_type,rating,taken_at,camera,city,country,location_id,roll_id) VALUES
    (1,'film',1,'2024-01-01 09:00:00','Camera','Linked','X',1,1),
    (2,'digital',1,'2024-01-01 09:00:00','Camera','Direct','X',NULL,NULL),
    (3,NULL,1,'2024-01-01 09:00:00','Camera','Direct','X',NULL,1)`);
  await runAsync('INSERT INTO photo_tags VALUES (1,1),(2,1),(3,1)');
});
afterAll(async () => new Promise(resolve => db.close(resolve)));

async function expectCounts(mode, total, locations) {
  const suffix = mode ? `?mode=${mode}` : '';
  const [ratings, temporal, themes, places] = await Promise.all(['ratings', 'temporal', 'themes', 'locations'].map(endpoint => request(app).get(`/api/stats/${endpoint}${suffix}`).expect(200)));
  expect(ratings.body.distribution[0]?.count || 0).toBe(total);
  expect(ratings.body.byMonth[0]?.count || 0).toBe(total);
  expect(ratings.body.byCamera[0]?.count || 0).toBe(total);
  expect(temporal.body.byDay[0]?.count || 0).toBe(total);
  expect(temporal.body.byHour[0]?.count || 0).toBe(total);
  expect(themes.body[0]?.photo_count || 0).toBe(total);
  expect(Object.fromEntries(places.body.map(row => [row.city_name, row.photo_count]))).toEqual(locations);
}

test('ratings, locations, temporal and themes exclude deleted photos in every mode and recover on restore', async () => {
  await expectCounts('film', 2, { Linked: 1, Direct: 1 });
  await expectCounts('digital', 1, { Direct: 1 });
  await expectCounts('all', 3, { Linked: 1, Direct: 2 });
  await runAsync("UPDATE photos SET deleted_at='2026-01-01' WHERE id IN (1,2)");
  await expectCounts('film', 1, { Direct: 1 });
  await expectCounts('digital', 0, {});
  await expectCounts('all', 1, { Direct: 1 });
  await expectCounts('', 1, { Direct: 1 });
  await runAsync('UPDATE photos SET deleted_at=NULL WHERE id IN (1,2)');
  await expectCounts('all', 3, { Linked: 1, Direct: 2 });
  await expectCounts('digital', 1, { Direct: 1 });
});
