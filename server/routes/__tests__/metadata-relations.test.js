jest.mock('../../db', () => require('../../utils/db-coordinator').coordinateDatabase(new (require('sqlite3').Database)(':memory:')));
const request = require('supertest');
const { buildApp } = require('./_helpers');
const { getAsync, runAsync } = require('../../utils/db-helpers');
const { getRollLocations, setManualRollLocations } = require('../../services/roll-service');
const { registerFromPhotos } = require('../../services/equipment-service');
const db = require('../../db');
const app = buildApp(a => a.use('/api/locations', require('../locations')));

beforeAll(async () => {
  await runAsync('CREATE TABLE locations(id INTEGER PRIMARY KEY, country_code,country_name,city_name,city_lat,city_lng)');
  await runAsync("INSERT INTO locations(id,city_name) VALUES (1,'A'),(2,'B'),(3,'C')");
  await runAsync('CREATE TABLE roll_locations(roll_id INTEGER, location_id INTEGER, PRIMARY KEY(roll_id,location_id))');
  await runAsync('CREATE TABLE photos(id INTEGER PRIMARY KEY,roll_id,location_id,city,source_type,deleted_at,lens,lens_equip_id,source_lens,lens_unknown INTEGER DEFAULT 0)');
  await runAsync('CREATE TABLE equip_lenses(id INTEGER PRIMARY KEY,name,brand,model,is_digital,status,updated_at,deleted_at)');
});
afterAll(() => new Promise(resolve => db.close(resolve)));

test('roll places follow live frames, while manual places survive moves and soft deletes', async () => {
  await runAsync('INSERT INTO photos(id,roll_id,location_id) VALUES(1,7,2)');
  await setManualRollLocations(7, [1]);
  await expect(setManualRollLocations(7, [2], [])).rejects.toMatchObject({ status: 409 });
  expect((await getRollLocations(7)).map(r => [r.location_id, r.is_manual])).toEqual([[1,1],[2,0]]);
  await runAsync('UPDATE photos SET location_id=3 WHERE id=1');
  const { body } = await request(app).get('/api/locations?hasRecords=true&withCounts=1').expect(200);
  expect(body.map(r => [r.id, r.photo_count, r.roll_count])).toEqual([[1,0,1],[3,1,1]]);
  await runAsync("UPDATE photos SET deleted_at='now' WHERE id=1");
  expect((await getRollLocations(7)).map(r => r.location_id)).toEqual([1]);
  await setManualRollLocations(7, []);
  expect(await getRollLocations(7)).toEqual([]);
});

test('registration respects edited and hidden lenses and rolls back an ambiguous batch', async () => {
  await runAsync("INSERT INTO photos(id,source_type,lens,source_lens,lens_unknown) VALUES(2,'digital','Corrected','Original',0),(3,'digital',NULL,'Original',1),(4,'digital',NULL,'Original',0)");
  const result = await registerFromPhotos({ lenses: [{ name: 'Original' }] });
  expect(result.lenses).toEqual({ created: 1, reused: 0, linked: 1 });
  expect((await getAsync('SELECT id FROM photos WHERE lens_equip_id IS NOT NULL')).id).toBe(4);
  await runAsync("INSERT INTO equip_lenses(name) VALUES ('Multiple'),('Multiple')");
  await expect(registerFromPhotos({ lenses: [{ name: 'First' },{ name: 'Multiple' }] })).rejects.toThrow('Multiple devices');
  expect(await getAsync("SELECT id FROM equip_lenses WHERE name='First'")).toBeNull();
});
