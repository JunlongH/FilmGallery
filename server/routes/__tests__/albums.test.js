/**
 * GET /api/albums?photo_id= coverage.
 *
 * Wave 3-B digital-mode: the albums list endpoint can be filtered by photo
 * membership (albums containing a given photo) for the digital sidebar's
 * 所在相册 section. These tests mock the db layer and assert the join SQL
 * and params, plus that legacy params (parent_id / include_deleted) and the
 * prepared-statement path stay intact.
 */
const request = require('supertest');
const { buildApp } = require('./_helpers');

jest.mock('../../utils/prepared-statements', () => ({
  allAsync: jest.fn().mockResolvedValue([]),
}));

jest.mock('../../utils/db-helpers', () => ({
  allAsync: jest.fn().mockResolvedValue([]),
  getAsync: jest.fn().mockResolvedValue(null),
  runAsync: jest.fn().mockResolvedValue({}),
  withTransaction: jest.fn((fn) => fn()),
}));

const albumsRouter = require('../albums');
const PreparedStmt = require('../../utils/prepared-statements');
const { allAsync, getAsync, runAsync, withTransaction } = require('../../utils/db-helpers');

const lastAllSql = () => allAsync.mock.calls[allAsync.mock.calls.length - 1][0];
const lastAllParams = () => allAsync.mock.calls[allAsync.mock.calls.length - 1][1];

beforeEach(() => {
  jest.clearAllMocks();
});

describe('GET /api/albums?photo_id= — photo membership filter', () => {
  test('photo_id joins album_photos and filters by membership', async () => {
    const app = buildApp((a) => a.use('/api/albums', albumsRouter));
    const res = await request(app).get('/api/albums?photo_id=123');
    expect(res.status).toBe(200);
    const sql = lastAllSql();
    expect(sql).toContain('album_photos');
    expect(sql).toContain('ap.photo_id = ?');
    expect(lastAllParams()[0]).toBe(123);
    expect(PreparedStmt.allAsync).not.toHaveBeenCalled();
  });

  test('photo_id excludes soft-deleted albums by default, honors include_deleted', async () => {
    const app = buildApp((a) => a.use('/api/albums', albumsRouter));
    let res = await request(app).get('/api/albums?photo_id=7');
    expect(res.status).toBe(200);
    expect(lastAllSql()).toContain('a.deleted_at IS NULL');
    expect(lastAllParams()[1]).toBe(0);

    res = await request(app).get('/api/albums?photo_id=7&include_deleted=true');
    expect(res.status).toBe(200);
    expect(lastAllParams()[1]).toBe(1);
  });

  test('photo_id composes with parent_id filter', async () => {
    const app = buildApp((a) => a.use('/api/albums', albumsRouter));
    const res = await request(app).get('/api/albums?photo_id=7&parent_id=3');
    expect(res.status).toBe(200);
    expect(lastAllSql()).toContain('a.parent_id = ?');
    expect(lastAllParams()).toEqual([7, 0, 3, 3]);
  });

  test('non-numeric photo_id → 400', async () => {
    const app = buildApp((a) => a.use('/api/albums', albumsRouter));
    const res = await request(app).get('/api/albums?photo_id=abc');
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/photo_id/);
    expect(allAsync).not.toHaveBeenCalled();
  });

  test('no photo_id → legacy prepared-statement path (unchanged)', async () => {
    const app = buildApp((a) => a.use('/api/albums', albumsRouter));
    const res = await request(app).get('/api/albums');
    expect(res.status).toBe(200);
    expect(PreparedStmt.allAsync).toHaveBeenCalledWith('albums.list', [0, null, null]);
    expect(allAsync).not.toHaveBeenCalled();
  });
});

describe('POST /api/albums/:id/photos — validated batch membership', () => {
  const makeApp = () => buildApp((a) => a.use('/api/albums', albumsRouter));

  test('adds unique live photos and preserves the existing response fields', async () => {
    getAsync.mockResolvedValueOnce({ id: 4 });
    allAsync.mockResolvedValueOnce([{ id: 10 }, { id: 11 }]);
    runAsync.mockResolvedValueOnce({ changes: 1 });

    const res = await request(makeApp()).post('/api/albums/4/photos').send({ photo_ids: [10, 10, 11] });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      ok: true, added: 1, requested: 3, already_present: 1,
      unavailable: 0, unavailable_ids: [], valid_photos: 2,
    });
    expect(withTransaction).toHaveBeenCalledTimes(1);
    expect(runAsync).toHaveBeenCalledTimes(1);
    expect(runAsync.mock.calls[0][0]).toContain('ON CONFLICT(album_id, photo_id) DO NOTHING');
    expect(runAsync.mock.calls[0][1]).toEqual([4, 10, 4, 11]);
  });

  test('rejects missing or soft-deleted albums before checking photos', async () => {
    getAsync.mockResolvedValueOnce(null);

    const res = await request(makeApp()).post('/api/albums/4/photos').send({ photo_ids: [10] });

    expect(res.status).toBe(404);
    expect(res.body.error).toBe('Album not found');
    expect(allAsync).not.toHaveBeenCalled();
    expect(runAsync).not.toHaveBeenCalled();
  });

  test('adds live photos and reports missing or soft-deleted IDs as unavailable', async () => {
    getAsync.mockResolvedValueOnce({ id: 4 });
    allAsync.mockResolvedValueOnce([{ id: 10 }]);
    runAsync.mockResolvedValueOnce({ changes: 1 });

    const res = await request(makeApp()).post('/api/albums/4/photos').send({ photo_ids: [10, 11] });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      ok: true, requested: 2, added: 1, already_present: 0,
      unavailable: 1, unavailable_ids: [11], valid_photos: 1,
    });
    expect(runAsync).toHaveBeenCalledTimes(1);
  });

  test('rejects non-positive and non-integer photo IDs', async () => {
    const res = await request(makeApp()).post('/api/albums/4/photos').send({ photo_ids: [10, 0, 11] });

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/positive integer/);
    expect(withTransaction).not.toHaveBeenCalled();
    expect(getAsync).not.toHaveBeenCalled();
  });

  test.each([null, true, {}, []])('rejects non-scalar photo IDs (%p)', async (badId) => {
    const res = await request(makeApp()).post('/api/albums/4/photos').send({ photo_ids: [badId] });

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/positive integer/);
    expect(withTransaction).not.toHaveBeenCalled();
  });

  test('rejects an empty photo list', async () => {
    const res = await request(makeApp()).post('/api/albums/4/photos').send({ photo_ids: [] });

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/photo_ids array required/);
    expect(withTransaction).not.toHaveBeenCalled();
  });
});
