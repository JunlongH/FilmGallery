const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

test('job state survives a fresh process and status filtering retains terminal records', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fg-job-store-'));
  const dbPath = path.join(dir, 'state.sqlite');
  const setup = `const sqlite = require('./server/node_modules/sqlite3'); const db = new sqlite.Database(process.argv[1]); const dbModule = require.resolve('./server/db'); require.cache[dbModule] = {id: dbModule, filename: dbModule, loaded: true, exports: db}; const store = require('./server/services/batch-job-store');`;
  try {
    execFileSync(process.execPath, ['-e', setup + `(async () => { await store.save('render',{id:'pending',status:'processing'}); await store.save('render',{id:'done',status:'completed'}); db.close(); })().catch(e => { console.error(e); process.exitCode=1; });`, dbPath], { cwd: process.cwd() });
    const out = execFileSync(process.execPath, ['-e', setup + `(async () => { const active = await store.load('render',{statuses:['processing']}); const done = await store.get('render','done'); console.log(JSON.stringify({active,done})); db.close(); })().catch(e => { console.error(e); process.exitCode=1; });`, dbPath], { cwd: process.cwd(), encoding: 'utf8' });
    expect(JSON.parse(out)).toEqual({ active: [{ id: 'pending', status: 'processing' }], done: { id: 'done', status: 'completed' } });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('incremental checkpoints restore legacy snapshots without rewriting large collections', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fg-job-delta-'));
  const dbPath = path.join(dir, 'state.sqlite');
  const setup = `const sqlite = require('./server/node_modules/sqlite3'); const db = new sqlite.Database(process.argv[1]); const dbModule = require.resolve('./server/db'); require.cache[dbModule] = {id: dbModule, filename: dbModule, loaded: true, exports: db}; const store = require('./server/services/batch-job-store');`;
  try {
    const output = execFileSync(process.execPath, ['-e', setup + `(async () => {
      const items = Array.from({length: 1000}, (_, i) => ({ photoId: i, file: 'photo-' + i }));
      await store.save('import', {id:'old', status:'processing', items, results:[], errors:[], cursor:0});
      await store.checkpoint('import', {id:'old', status:'processing', items, results:[], errors:[], cursor:1}, {append:{results:[{photoId:0}]}});
      await store.checkpoint('import', {id:'old', status:'completed', items, results:[{photoId:0}], errors:[], cursor:2}, {append:{errors:[{photoId:1}]}});
      const rows = await new Promise((resolve, reject) => db.all('SELECT length(data) AS size FROM batch_job_events', (e, rows) => e ? reject(e) : resolve(rows)));
      const job = await store.get('import','old');
      console.log(JSON.stringify({job, rows, active:await store.load('import',{statuses:['processing']}), done:await store.load('import',{statuses:['completed']})}));
      db.close();
    })().catch(e => { console.error(e); process.exitCode=1; });`, dbPath], { cwd: process.cwd(), encoding: 'utf8' });
    const { job, rows, active, done } = JSON.parse(output);
    expect(rows.every(row => row.size < 300)).toBe(true);
    expect(job.items).toHaveLength(1000);
    expect(job.results).toEqual([{ photoId: 0 }]);
    expect(job.errors).toEqual([{ photoId: 1 }]);
    expect(job.cursor).toBe(2);
    expect(active).toEqual([]);
    expect(done).toEqual([job]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('snapshot compaction and removal roll back atomically when event deletion fails', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fg-job-atomic-'));
  const dbPath = path.join(dir, 'state.sqlite');
  const setup = `const sqlite = require('./server/node_modules/sqlite3'); const db = new sqlite.Database(process.argv[1]); const dbModule = require.resolve('./server/db'); require.cache[dbModule] = {id: dbModule, filename: dbModule, loaded: true, exports: db}; const store = require('./server/services/batch-job-store'); const run = sql => new Promise((resolve,reject) => db.run(sql, e => e ? reject(e) : resolve())); const all = sql => new Promise((resolve,reject) => db.all(sql, (e,rows) => e ? reject(e) : resolve(rows)));`;
  try {
    const output = execFileSync(process.execPath, ['-e', setup + `(async () => {
      const job = {id:'job', status:'processing', params:{lut:'x'.repeat(100000)}, results:[], failedItems:[], photos:[]};
      await store.save('render',job);
      await store.checkpoint('render', {...job, completed:1}, {append:{results:[{photoId:1,success:true}]}});
      const eventSize = (await all('SELECT length(data) size FROM batch_job_events'))[0].size;
      await run("CREATE TRIGGER fail_event_delete BEFORE DELETE ON batch_job_events BEGIN SELECT RAISE(ABORT, 'blocked'); END");
      let saveFailed = false, removeFailed = false;
      try { await store.save('render', {...job,status:'completed'}); } catch { saveFailed = true; }
      const afterSave = await store.get('render','job');
      try { await store.remove('render','job'); } catch { removeFailed = true; }
      const afterRemove = await store.get('render','job');
      await run('DROP TRIGGER fail_event_delete');
      await store.save('render', {...afterSave,status:'completed'});
      const compacted = await all('SELECT * FROM batch_job_events');
      const final = await store.get('render','job');
      await store.remove('render','job');
      console.log(JSON.stringify({saveFailed,removeFailed,afterSave,afterRemove,compacted,final,removed:await store.get('render','job'),eventSize}));
      db.close();
    })().catch(e => { console.error(e); process.exitCode=1; });`, dbPath], { cwd: process.cwd(), encoding: 'utf8' });
    const result = JSON.parse(output);
    expect(result.saveFailed && result.removeFailed).toBe(true);
    expect(result.afterSave).toEqual(result.afterRemove);
    expect(result.afterSave.results).toEqual([{ photoId: 1, success: true }]);
    expect(result.compacted).toEqual([]);
    expect(result.final.status).toBe('completed');
    expect(result.removed).toBeNull();
    expect(result.eventSize).toBeLessThan(300);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
