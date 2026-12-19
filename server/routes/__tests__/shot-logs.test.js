const request = require('supertest');
const { buildApp } = require('./_helpers');

jest.mock('../../utils/db-helpers', () => ({ getAsync: jest.fn() }));
jest.mock('../../services/film/film-item-service', () => ({
  getFilmItemById: jest.fn(), updateFilmItem: jest.fn(),
}));
const service = require('../../services/film/film-item-service');
const router = require('../film-items');
const app = buildApp(a => a.use('/api/film-items', router));

beforeEach(() => {
  let raw = null;
  service.getFilmItemById.mockImplementation(async () => ({ id: 1, shot_logs: raw }));
  service.updateFilmItem.mockImplementation(async (_id, patch) => {
    if (patch.shot_logs_expected !== raw) { const err = new Error('conflict'); err.status = 409; throw err; }
    raw = patch.shot_logs;
  });
});

test('concurrent append retries preserve both entries and repeat is idempotent', async () => {
  const a = { _id: 'a', date: '2026-01-01' };
  const b = { _id: 'b', date: '2026-01-01' };
  const responses = await Promise.all([a, b].map(entry => request(app).post('/api/film-items/1/shot-logs').send({ entry })));
  expect(responses.map(r => r.status)).toEqual([200, 200]);
  const repeat = await request(app).post('/api/film-items/1/shot-logs').send({ entry: a });
  expect(JSON.parse(repeat.body.item.shot_logs).map(e => e._id).sort()).toEqual(['a', 'b']);
  const changed = await request(app).post('/api/film-items/1/shot-logs').send({ entry: { ...a, date: '2026-01-02' } });
  expect(changed.status).toBe(409);
});

test('appending to legacy data preserves empty rows and records without identifiers', async () => {
  const oldLogs = [null, { date: '2024-02-01', count: 2 }];
  const raw = JSON.stringify(oldLogs);
  service.getFilmItemById.mockResolvedValueOnce({ id: 1, shot_logs: raw });
  service.updateFilmItem.mockResolvedValueOnce({});
  const entry = { _id: 'new', date: '2026-01-01', count: 1 };
  const response = await request(app).post('/api/film-items/1/shot-logs').send({ entry });
  expect(response.status).toBe(200);
  expect(service.updateFilmItem).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
    shot_logs_expected: raw,
    shot_logs: JSON.stringify([...oldLogs, entry]),
  }));
});

test('CSV exports the exposure ISO for each reading and uses the film ISO for earlier logs', async () => {
  service.getFilmItemById.mockResolvedValueOnce({ film_id: 2, shot_logs: JSON.stringify([
    null, { date: '2026-12-06', count: 2, iso: 800 }, { date: '2026-12-05', count: 1 },
  ]) });
  require('../../utils/db-helpers').getAsync.mockResolvedValueOnce({ iso: 400 });
  const response = await request(app).get('/api/film-items/1/shot-logs/export');
  expect(response.status).toBe(200);
  const rows = response.text.trim().split('\r\n');
  expect(rows.slice(1).map(line => line.split(',')[12])).toEqual(['800', '400']);
});
