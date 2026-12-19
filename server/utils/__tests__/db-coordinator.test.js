const fs = require('fs');
const os = require('os');
const path = require('path');
const sqlite3 = require('sqlite3');
const { coordinateDatabase } = require('../db-coordinator');

describe('shared SQLite transaction isolation', () => {
  let dir, db;
  const run = (sql, params = []) => new Promise((resolve, reject) => db.run(sql, params, function (err) { err ? reject(err) : resolve(this); }));
  const all = (sql) => new Promise((resolve, reject) => db.all(sql, (err, rows) => err ? reject(err) : resolve(rows)));
  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fg-transaction-'));
    db = coordinateDatabase(new sqlite3.Database(path.join(dir, 'test.db')));
    await run('CREATE TABLE records (value TEXT)');
  });
  afterEach(async () => {
    await new Promise((resolve, reject) => db.close(err => err ? reject(err) : resolve()));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  test('rollback cannot absorb ordinary or prepared writes from another request', async () => {
    let release, started;
    const ready = new Promise(resolve => { started = resolve; });
    const wait = new Promise(resolve => { release = resolve; });
    const tx = db.withTransaction(async () => { await run("INSERT INTO records VALUES ('rolled back')"); started(); await wait; throw new Error('rollback'); });
    await ready;
    const regular = run("INSERT INTO records VALUES ('regular')");
    const stmt = db.prepare('INSERT INTO records VALUES (?)');
    const prepared = new Promise((resolve, reject) => stmt.run('prepared', err => err ? reject(err) : resolve()));
    release();
    await expect(tx).rejects.toThrow('rollback');
    await Promise.all([regular, prepared]);
    await new Promise((resolve, reject) => stmt.finalize(err => err ? reject(err) : resolve()));
    expect((await all('SELECT value FROM records ORDER BY value')).map(r => r.value)).toEqual(['prepared', 'regular']);
  });
  test('nested savepoint and parallel transactions', async () => {
    const first = db.withTransaction(async () => {
      await run("INSERT INTO records VALUES ('outer')");
      await expect(db.withTransaction(async () => { await run("INSERT INTO records VALUES ('inner')"); throw new Error('inner'); })).rejects.toThrow('inner');
      await run("INSERT INTO records VALUES ('outer2')");
    });
    const second = db.withTransaction(() => run("INSERT INTO records VALUES ('second')"));
    await Promise.all([first, second]);
    expect((await all('SELECT value FROM records ORDER BY value')).map(r => r.value)).toEqual(['outer', 'outer2', 'second']);
  });
});
