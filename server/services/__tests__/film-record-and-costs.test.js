const fs = require('fs');
const os = require('os');
const path = require('path');
const request = require('supertest');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fg-film-record-'));
process.env.DATA_ROOT = root;
process.env.DB_PATH = path.join(root, 'film.db');
const { getAsync, runAsync } = require('../../utils/db-helpers');
const { runAllMigrations } = require('../../utils/run-all-migrations');
const { listRolls, updateRoll, getRollById } = require('../roll-service');
const { updateFilmItem, getFilmItemById } = require('../film/film-item-service');
const { getPhotoForExport } = require('../download-service');
const { buildApp } = require('../../routes/__tests__/_helpers');
const app = buildApp(a => a.use('/api/stats', require('../../routes/stats')));

beforeAll(async () => {
  expect((await runAllMigrations()).failed).toBe(0);
  await runAsync("INSERT INTO films (id,name) VALUES (1,'Stock')");
  await runAsync("INSERT INTO rolls (id,filmId,title,film_item_id,develop_lab,develop_cost) VALUES (1,1,'Linked',1,'historical',95)");
  await runAsync("INSERT INTO rolls (id,filmId,title,develop_cost,develop_date) VALUES (2,1,'Legacy',4,'2026-03-02')");
  await runAsync(`INSERT INTO film_items (id,roll_id,film_id,status,develop_lab,purchase_price,purchase_currency,develop_price,
      develop_currency,purchase_shipping_share,develop_shipping,purchase_date,develop_date)
    VALUES (1,1,1,'developed','inventory',5,'usd',3,'EUR',1,2,'2026-01-02','2026-02-02')`);
  await runAsync("INSERT INTO film_items (id,film_id,status,purchase_shipping_share,purchase_currency,purchase_date) VALUES (2,1,'in_stock',2,'CNY','2026-04-03')");
  await runAsync("INSERT INTO photos (id,roll_id,filename,source_type) VALUES (1,1,'frame.jpg','film')");
});

afterAll(async () => {
  await require('../../utils/prepared-statements').finalizeAll();
  await new Promise((resolve, reject) => require('../../db').close(err => err ? reject(err) : resolve()));
  fs.rmSync(root, { recursive: true, force: true });
});

test('roll, inventory and export read the same saved field while retaining the legacy snapshot', async () => {
  expect((await getRollById(1))).toMatchObject({ develop_lab: 'inventory', legacy_film_values: { develop_lab: 'historical' } });
  expect((await listRolls()).find(r => r.id === 1).develop_lab).toBe('inventory');
  expect((await getPhotoForExport(1)).develop_lab).toBe('inventory');
  await updateRoll(1, { develop_lab: '', develop_note: 'new note' });
  expect((await getFilmItemById(1))).toMatchObject({ develop_lab: 'inventory', develop_note: 'new note' });
  await updateRoll(1, { develop_lab: 'new lab' });
  expect((await getFilmItemById(1)).develop_lab).toBe('new lab');
  await updateFilmItem(1, { develop_lab: null });
  expect((await getRollById(1)).develop_lab).toBeNull();
  expect((await getPhotoForExport(1)).develop_lab).toBeNull();
  expect((await getAsync('SELECT develop_lab FROM rolls WHERE id=1')).develop_lab).toBe('historical');
  await updateRoll(2, { develop_lab: 'standalone' });
  expect((await getRollById(2)).develop_lab).toBe('standalone');
});

test('all cost views preserve shipping-only and single-component legacy amounts and keep explicit currencies apart', async () => {
  const [summary, costs, inventory] = await Promise.all(['summary','costs','inventory']
    .map(route => request(app).get('/api/stats/' + route).expect(200)));
  expect(summary.body.total_cost).toBe(6);
  expect(costs.body.summary).toMatchObject({ total_purchase: 2, total_develop: 4 });
  expect(costs.body.byCurrency).toEqual([
    { currency: null, purchase: 0, develop: 4 }, { currency: 'CNY', purchase: 2, develop: 0 },
    { currency: 'EUR', purchase: 0, develop: 5 }, { currency: 'USD', purchase: 6, develop: 0 },
  ]);
  expect(costs.body.monthly).toEqual([
    { month: '2026-03', purchase: 0, develop: 4 }, { month: '2026-04', purchase: 2, develop: 0 },
  ]);
  expect(costs.body.byFilm[0]).toMatchObject({ purchase: 2, develop: 4 });
  expect(inventory.body.value).toMatchObject({ total_value: 2, total_count: 1 });
});

test('a failed roll edit rolls back the linked inventory edit too', async () => {
  const before = (await getFilmItemById(1)).develop_note;
  await runAsync("CREATE TRIGGER reject_roll_edit BEFORE UPDATE OF title ON rolls BEGIN SELECT RAISE(ABORT, 'test rollback'); END");
  try {
    await expect(updateRoll(1, { title: 'reject', develop_note: 'must roll back' })).rejects.toThrow('test rollback');
    expect((await getFilmItemById(1)).develop_note).toBe(before);
  } finally {
    await runAsync('DROP TRIGGER reject_roll_edit');
  }
});
