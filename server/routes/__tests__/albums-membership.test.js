const request = require('supertest');
const { buildApp } = require('./_helpers');

jest.mock('../../db', () => require('../../utils/db-coordinator').coordinateDatabase(
  new (require('sqlite3').Database)(':memory:')
));

const db = require('../../db');
const { runAsync, allAsync } = require('../../utils/db-helpers');
const albumsRouter = require('../albums');
const app = buildApp((a) => a.use('/api/albums', albumsRouter));

async function resetDatabase() {
  await runAsync('DELETE FROM album_photos');
  await runAsync('DELETE FROM photos');
  await runAsync('DELETE FROM albums');
  await runAsync('INSERT INTO albums (id, title, deleted_at) VALUES (1, ?, NULL)', ['Manual']);
}

beforeAll(async () => {
  await runAsync('PRAGMA foreign_keys = ON');
  await runAsync('CREATE TABLE albums (id INTEGER PRIMARY KEY, title TEXT, deleted_at TEXT)');
  await runAsync('CREATE TABLE photos (id INTEGER PRIMARY KEY, deleted_at TEXT)');
  await runAsync(`CREATE TABLE album_photos (
    album_id INTEGER NOT NULL REFERENCES albums(id),
    photo_id INTEGER NOT NULL REFERENCES photos(id),
    sort_order INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (album_id, photo_id)
  )`);
});

afterAll(async () => {
  await new Promise((resolve, reject) => db.close(err => err ? reject(err) : resolve()));
});

beforeEach(resetDatabase);

describe('POST /api/albums/:id/photos with SQLite', () => {
  test('counts inserted, already-present, duplicate, and unavailable photo IDs', async () => {
    await runAsync('INSERT INTO photos (id, deleted_at) VALUES (1, NULL), (2, NULL), (3, CURRENT_TIMESTAMP)');
    await runAsync('INSERT INTO album_photos (album_id, photo_id, sort_order) VALUES (1, 1, 0)');

    const res = await request(app).post('/api/albums/1/photos')
      .send({ photo_ids: [1, 2, 2, 3, 404] });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      ok: true,
      requested: 5,
      added: 1,
      already_present: 1,
      unavailable: 2,
      unavailable_ids: [3, 404],
      valid_photos: 2,
    });
    const memberships = await allAsync('SELECT photo_id FROM album_photos ORDER BY photo_id');
    expect(memberships).toEqual([{ photo_id: 1 }, { photo_id: 2 }]);
  });

  test.each([
    ['missing', null],
    ['soft-deleted', '2026-01-01 00:00:00'],
  ])('returns 404 for a %s album without writing memberships', async (_label, deletedAt) => {
    if (deletedAt) await runAsync('UPDATE albums SET deleted_at = ? WHERE id = 1', [deletedAt]);
    await runAsync('INSERT INTO photos (id, deleted_at) VALUES (1, NULL)');
    if (_label === 'missing') await runAsync('DELETE FROM albums WHERE id = 1');

    const res = await request(app).post('/api/albums/1/photos').send({ photo_ids: [1] });

    expect(res.status).toBe(404);
    expect(res.body.error).toBe('Album not found');
    expect(await allAsync('SELECT * FROM album_photos')).toEqual([]);
  });

  test('chunks photo validation for batches larger than SQLite variable limits', async () => {
    const ids = Array.from({ length: 1200 }, (_, i) => i + 1);
    for (let i = 0; i < ids.length; i += 300) {
      const batch = ids.slice(i, i + 300);
      await runAsync(`INSERT INTO photos (id, deleted_at) VALUES ${batch.map(() => '(?, NULL)').join(',')}`, batch);
    }

    const res = await request(app).post('/api/albums/1/photos').send({ photo_ids: ids });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ requested: 1200, added: 1200, already_present: 0, unavailable: 0, valid_photos: 1200 });
    expect((await allAsync('SELECT COUNT(*) AS count FROM album_photos'))[0].count).toBe(1200);
  });

  test('overlapping concurrent requests count each membership exactly once', async () => {
    await runAsync('INSERT INTO photos (id, deleted_at) VALUES (1, NULL), (2, NULL)');
    const send = () => request(app).post('/api/albums/1/photos').send({ photo_ids: [1, 2, 2] });

    const [first, second] = await Promise.all([send(), send()]);

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    const outcomes = [first.body, second.body].map(({ added, already_present }) => ({ added, already_present }));
    expect(outcomes).toEqual(expect.arrayContaining([
      { added: 2, already_present: 0 },
      { added: 0, already_present: 2 },
    ]));
    expect((await allAsync('SELECT COUNT(*) AS count FROM album_photos'))[0].count).toBe(2);
  });
});
