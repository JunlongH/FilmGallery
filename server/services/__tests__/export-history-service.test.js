const fs = require('fs');
const os = require('os');
const path = require('path');
const sqlite3 = require('sqlite3');
const { coordinateDatabase } = require('../../utils/db-coordinator');

test('history persists, aggregates and cleans up on a real SQLite connection', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fg-history-'));
  const db = coordinateDatabase(new sqlite3.Database(path.join(dir, 'test.db')));
  jest.resetModules();
  jest.doMock('../../db', () => db);
  try {
    const { runAsync } = require('../../utils/db-helpers');
    await runAsync('CREATE TABLE rolls (id INTEGER PRIMARY KEY, title TEXT)');
    await runAsync("INSERT INTO rolls VALUES (1, 'test roll')");
    const history = require('../export-history-service');
    await history.recordJob({ jobId: 'one', jobType: 'render', rollId: 1, totalPhotos: 2, params: { quality: 80 } });
    await history.completeJob('one', 2, 0);
    await history.recordJob({ jobId: 'two', jobType: 'download', rollId: 1, totalPhotos: 1 });
    await history.failJob('two', 'offline');
    const rows = await history.getHistory({ rollId: 1 });
    expect(rows.map(row => row.job_id)).toEqual(['two', 'one']);
    expect(rows[1].params).toEqual({ quality: 80 });
    expect((await history.getStats()).find(row => row.job_type === 'render').completed_jobs).toBe(1);
    expect(await history.cleanupOldHistory(1)).toEqual({ deleted: 1 });
    expect((await history.getHistory()).map(row => row.job_id)).toEqual(['two']);
  } finally {
    await new Promise((resolve, reject) => db.close(err => err ? reject(err) : resolve()));
    jest.dontMock('../../db');
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
