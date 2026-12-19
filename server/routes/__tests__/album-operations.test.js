const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const sqlite3 = require('sqlite3');
const request = require('supertest');
const { buildApp } = require('./_helpers');
const { coordinateDatabase } = require('../../utils/db-coordinator');

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'fg-album-operations-'));
const open = () => coordinateDatabase(new sqlite3.Database(path.join(directory, 'fixture.db')));
let mockConnection = open();
jest.mock('../../db', () => new Proxy({}, {
  get(_target, prop) { return mockConnection[prop].bind(mockConnection); },
}));
const { runAsync, allAsync } = require('../../utils/db-helpers');
const { createOperationTables } = require('../../services/album-operations');
const { createAuthMiddleware } = require('../../utils/auth');
const app = buildApp(a => {
  a.use(createAuthMiddleware({ allowLoopback: false, allowPublicRoutes: false,
    accountStore: { verifySession: t => ['a', 'b'].includes(t) } }));
  a.use('/api/albums', require('../albums'));
});
const route = '/api/albums/operations';
const get = (url, owner = 'a') => request(app).get(url).set('Authorization', 'Bearer ' + owner);
const post = (url, body, owner = 'a') => request(app).post(url).set('Authorization', 'Bearer ' + owner).send(body);
const close = () => new Promise((resolve, reject) => mockConnection.close(err => err ? reject(err) : resolve()));
let libraryId;
const draft = () => ({ libraryId, operationId: randomUUID(), albumId: 1, photoIds: [1, 2] });
const receipt = op => route + '/' + op.libraryId + '/' + op.operationId;
beforeAll(async () => {
  await runAsync('CREATE TABLE albums (id INTEGER PRIMARY KEY, title TEXT, deleted_at TEXT)');
  await runAsync('CREATE TABLE photos (id INTEGER PRIMARY KEY, deleted_at TEXT)');
  await runAsync('CREATE TABLE album_photos (album_id INTEGER, photo_id INTEGER, sort_order INTEGER, PRIMARY KEY (album_id,photo_id))');
  await createOperationTables();
  const init = await get(route).expect(200);
  libraryId = init.body.libraryId;
});
beforeEach(async () => {
  for (const table of ['album_operations', 'album_photos', 'photos', 'albums']) await runAsync('DELETE FROM ' + table);
  await runAsync("INSERT INTO albums (id, title) VALUES (1, 'Test')");
  await runAsync('INSERT INTO photos (id) VALUES (1), (2)');
});
afterAll(async () => {
  await close();
  fs.rmSync(directory, { recursive: true, force: true });
});

test('30 frozen IDs have exact per-item outcomes, durably replayed after disconnect and server restart', async () => {
  const ids = Array.from({ length: 30 }, (_, i) => i + 1);
  const op = { ...draft(), photoIds: ids };
  await runAsync('INSERT INTO photos (id) VALUES ' + ids.slice(3).map(() => '(?)').join(','), ids.slice(3));
  await runAsync('UPDATE photos SET deleted_at = CURRENT_TIMESTAMP WHERE id = 2');
  await runAsync('INSERT INTO album_photos VALUES (1, 1, 0)');
  const prepared = await post(route, op).expect(200);
  expect(prepared.body).toMatchObject({ status: 'pending', photoIds: ids, items: [] });
  expect(await allAsync('SELECT photo_id FROM album_photos')).toEqual([{ photo_id: 1 }]);
  await post(receipt(op) + '/confirm', {}).expect(200); // Discard the response, as on a lost connection.
  await close();
  mockConnection = open();
  const found = await get(route).expect(200);
  expect(found.body).toMatchObject({ libraryId, operations: [{ operationId: op.operationId, status: 'committed' }] });
  const result = (await get(receipt(op)).expect(200)).body;
  expect(result.items).toEqual(ids.map(id => ({ photoId: id, status: id === 1 ? 'already_present' : id <= 3 ? 'unavailable' : 'added' })));
  for (const decision of ['confirm', 'cancel']) expect((await post(receipt(op) + '/' + decision, {}).expect(200)).body).toEqual(result);
  expect((await post(route, op).expect(200)).body).toEqual(result);
  expect((await allAsync('SELECT COUNT(*) AS n FROM album_photos'))[0].n).toBe(28);
});

test('pins both database and verified session and forbids replacing targets on confirmation', async () => {
  const op = draft();
  await get(route, 'invalid').expect(401);
  await post(route, { ...op, operationId: [op.operationId] }).expect(400);
  await post(route, { ...op, photoIds: [1, 1] }).expect(400);
  await post(route, { ...op, libraryId: randomUUID() }).expect(409);
  await post(route, op).expect(200);
  await post(route, { ...op, photoIds: [2] }).expect(409);
  await post(receipt(op) + '/confirm', { photoIds: [2] }).expect(400);
  await get(receipt(op), 'b').expect(404);
  await post(receipt(op) + '/confirm', {}, 'b').expect(404);
  expect((await get(route, 'b')).body.operations).toEqual([]);
  await post(receipt({ ...op, libraryId: randomUUID() }) + '/confirm', {}).expect(409);
  const cancelled = (await post(receipt(op) + '/cancel', {}).expect(200)).body;
  expect(cancelled.items).toEqual(op.photoIds.map(photoId => ({ photoId, status: 'cancelled' })));
  expect((await post(receipt(op) + '/confirm', {}).expect(200)).body).toEqual(cancelled);
  expect(await allAsync('SELECT * FROM album_photos')).toEqual([]);
});

test('failure rolls back both membership and receipt; a retry completes from pending', async () => {
  const op = draft();
  await post(route, op).expect(200);
  await runAsync("CREATE TRIGGER reject_second BEFORE INSERT ON album_photos WHEN NEW.photo_id = 2 BEGIN SELECT RAISE(ABORT,'fixture failure'); END");
  await post(receipt(op) + '/confirm', {}).expect(500);
  expect((await get(receipt(op)).expect(200)).body.status).toBe('pending');
  expect(await allAsync('SELECT * FROM album_photos')).toEqual([]);
  await runAsync('DROP TRIGGER reject_second');
  expect((await post(receipt(op) + '/confirm', {}).expect(200)).body.status).toBe('committed');
});

test('racing cancellation and confirmation return one decision; album deletion yields a terminal item receipt', async () => {
  const op = draft();
  await post(route, op).expect(200);
  const decisions = await Promise.all(['cancel', 'confirm'].map(d => post(receipt(op) + '/' + d, {}).expect(200)));
  expect(decisions[0].body).toEqual(decisions[1].body);
  expect((await allAsync('SELECT * FROM album_photos')).length).toBe(decisions[0].body.status === 'cancelled' ? 0 : 2);
  const another = draft();
  await post(route, another).expect(200);
  await runAsync('UPDATE albums SET deleted_at = CURRENT_TIMESTAMP');
  expect((await post(receipt(another) + '/confirm', {}).expect(200)).body.items)
    .toEqual(another.photoIds.map(photoId => ({ photoId, status: 'album_unavailable' })));
});
