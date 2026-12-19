const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawnSync } = require('child_process');
if (!process.env.FG_DIGITAL_CHILD) {
  test('NAS HTTP cancellation preserves committed photo and restart reports interrupted job', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fg-digital-test-'));
    try {
      for (const phase of ['import', 'crash', 'restart']) {
        const child = spawnSync(process.execPath, [__filename], {encoding:'utf8',timeout:60000,env:{...process.env,SERVER_MODE:'nas',DATA_ROOT:root,DB_PATH:path.join(root,'film.db'),LOCAL_TMP_ROOT:path.join(root,'tmp'),FG_DIGITAL_CHILD:phase}});
        expect({status:child.status, output:child.status === (phase === 'crash' ? 73 : 0) ? '' : child.stderr + child.stdout}).toEqual({status:phase === 'crash' ? 73 : 0,output:''});
      }
    } finally { fs.rmSync(root,{recursive:true,force:true}); }
  }, 120000);
} else {
  const assert = require('assert').strict;
  const express = require('express');
  const request = require('supertest');
  const sharp = require('sharp');
  const db = require('../../db');
  const { runAsync, getAsync } = require('../../utils/db-helpers');
  const jobs = require('../import-job-registry');
  const store = require('../digital-import-job-store');
  const app = express().use(express.json()).use('/api/digital/import', require('../../routes/digital-import'));
  app.use((err,req,res,next) => res.status(err.status || 500).json({error:err.message}));
  (async () => {
    if (process.env.FG_DIGITAL_CHILD === 'import') {
      const migration = await require('../../utils/run-all-migrations').runAllMigrations(); assert.equal(migration.failed,0);
      const image = await sharp({create:{width:4,height:4,channels:3,background:'red'}}).jpeg().toBuffer();
      const preview = await request(app).post('/api/digital/import/preview').attach('files', image, 'a.jpg').attach('files', image, 'b.jpg');
      assert.equal(preview.status,200,JSON.stringify(preview.body));
      const tick = jobs.tick;
      let requestedCancel;
      jobs.tick = (id, name) => {
        tick(id,name);
        if (!requestedCancel) {
          const probe = spawnSync(process.execPath, [__filename], {encoding:'utf8',timeout:30000, env:{...process.env, FG_DIGITAL_CHILD:'probe', FG_PROBE_JOB:id}});
          assert.equal(probe.status,0,probe.stderr + probe.stdout);
          requestedCancel = Promise.resolve();
        }
      };
      // Pause second file until the real cancel HTTP request is accepted.
      const open = fs.promises.open; let writes = 0; let release; let blocked = new Promise(resolve => { release = resolve; });
      fs.promises.open = async function(file, flags, ...rest) {
        if (flags === 'wx' && ++writes === 4) { await requestedCancel; release(); await blocked; }
        const handle = await open.call(this,file,flags,...rest);
        if (flags === 'wx' && writes === 1) {
          const write = handle.writeFile.bind(handle);
          handle.writeFile = async data => {
            // File generation is paused while an unrelated query runs on the
            // same coordinated SQLite connection.
            const query = await Promise.race([getAsync('SELECT COUNT(*) AS n FROM digital_sessions'), new Promise((_,reject) => setTimeout(() => reject(new Error('SQLite blocked by file write')),1500))]);
            assert.equal(query.n >= 1,true);
            return write(data);
          };
        }
        return handle;
      };
      const start = await request(app).post('/api/digital/import/execute').send({items:preview.body.items});
      assert.equal(start.status,202,JSON.stringify(start.body));
      let state;
      for (let i=0;i<200;i++) { const r=await request(app).get(`/api/digital/import/${start.body.jobId}/progress`); state=r.body; if (['cancelled','completed','failed'].includes(state.status)) break; await new Promise(resolve=>setTimeout(resolve,20)); }
      fs.promises.open = open; jobs.tick = tick;
      assert.equal(state.status,'cancelled'); assert.equal(state.result.imported,1);
      assert.equal((await getAsync('SELECT COUNT(*) AS n FROM photos WHERE original_rel_path IS NOT NULL')).n,1);
      const source = await getAsync('SELECT id,session_id FROM photos ORDER BY id LIMIT 1');
      await store.create('snapshot-test',3);
      await store.finish({jobId:'snapshot-test',status:'completed',total:3,done:3,failed:1,currentFile:null,errors:[{error:'fixture'}],result:{imported:1},startedAt:Date.now(),endedAt:Date.now()});
      await store.create('stale-owner-test',1);
      await runAsync('UPDATE digital_import_jobs SET heartbeat=? WHERE job_id=?', [Date.now()-61000,'stale-owner-test']);
      assert.equal((await store.status('stale-owner-test')).status,'interrupted');
      await store.create('restart-test',2);
      await store.setSession('restart-test',source.session_id);
      fs.writeFileSync(path.join(process.env.DATA_ROOT,'job-id'),start.body.jobId);
    } else if (process.env.FG_DIGITAL_CHILD === 'probe') {
      const response = await request(app).get(`/api/digital/import/${process.env.FG_PROBE_JOB}/progress`);
      assert.equal(response.status,200); assert.equal(response.body.status,'running');
      assert.equal(response.body.done,1);
      const cancel = await request(app).post(`/api/digital/import/${process.env.FG_PROBE_JOB}/cancel`);
      assert.equal(cancel.status,202);
    } else if (process.env.FG_DIGITAL_CHILD === 'crash') {
      const crypto = require('crypto');
      const randomUUID = crypto.randomUUID;
      const nonce = '00000000-0000-4000-8000-000000000000';
      crypto.randomUUID = () => nonce;
      const fileService = require('../digital-file-service');
      const nextId = (await getAsync('SELECT COALESCE(MAX(id),0)+1 AS n FROM photos')).n;
      const rel = fileService.computeDigitalRelPaths(nonce, 'jpg', fileService.computeShardPath(null)).positiveRelPath;
      const ext = path.posix.extname(rel);
      const existing = path.join(process.env.DATA_ROOT, 'uploads', rel);
      fs.mkdirSync(path.dirname(existing), {recursive:true}); fs.writeFileSync(existing, 'existing user file');
      const jpeg = await sharp({create:{width:4,height:4,channels:3,background:'green'}}).jpeg().toBuffer();
      const first = await request(app).post('/api/digital/import/preview').attach('files',jpeg,'collision.jpg');
      const collision = await request(app).post('/api/digital/import/execute').send({items:first.body.items});
      let status;
      for (let i=0;i<200;i++) { status = (await request(app).get(`/api/digital/import/${collision.body.jobId}/progress`)).body; if (status.status === 'failed') break; await new Promise(resolve=>setTimeout(resolve,20)); }
      assert.equal(status.status,'failed'); assert.equal(fs.readFileSync(existing,'utf8'),'existing user file');
      assert.equal((await getAsync('SELECT COUNT(*) AS n FROM photos WHERE id=?',[nextId])).n,0);
      crypto.randomUUID = randomUUID;
      await runAsync('PRAGMA foreign_keys=ON');
      await runAsync('CREATE TABLE commit_parent(id INTEGER PRIMARY KEY)');
      await runAsync('CREATE TABLE commit_child(id INTEGER REFERENCES commit_parent(id) DEFERRABLE INITIALLY DEFERRED)');
      await runAsync("CREATE TRIGGER fail_photo_commit AFTER INSERT ON photos WHEN NEW.filename='commitfail.jpg' BEGIN INSERT INTO commit_child VALUES (123); END");
      const digitalDir = path.join(process.env.DATA_ROOT,'uploads','digital');
      const before = fs.readdirSync(digitalDir,{recursive:true}).sort();
      const failurePreview = await request(app).post('/api/digital/import/preview').attach('files',jpeg,'commitfail.jpg');
      const failure = await request(app).post('/api/digital/import/execute').send({items:failurePreview.body.items});
      let failureStatus;
      for (let i=0;i<200;i++) { failureStatus=(await request(app).get(`/api/digital/import/${failure.body.jobId}/progress`)).body; if (failureStatus.status==='failed') break; await new Promise(resolve=>setTimeout(resolve,20)); }
      assert.equal(failureStatus.status,'failed');
      assert.deepEqual(fs.readdirSync(digitalDir,{recursive:true}).sort(),before);
      await runAsync('DROP TRIGGER fail_photo_commit');
      await runAsync('PRAGMA foreign_keys=OFF');
      fs.writeFileSync(path.join(process.env.DATA_ROOT,'failed-id'), failure.body.jobId);
      const image = await sharp({create:{width:4,height:4,channels:3,background:'blue'}}).jpeg().toBuffer();
      const preview = await request(app).post('/api/digital/import/preview').attach('files', image, 'crash-a.jpg').attach('files', image, 'crash-b.jpg');
      assert.equal(preview.status,200);
      const tick = jobs.tick;
      jobs.tick = (id,name) => { tick(id,name); fs.writeFileSync(path.join(process.env.DATA_ROOT,'crash-id'),id); };
      const open = fs.promises.open; let writes = 0;
      fs.promises.open = async function(file, flags, ...rest) {
        const handle = await open.call(this,file,flags,...rest);
        if (flags === 'wx' && ++writes === 4) process.exit(73);
        return handle;
      };
      await request(app).post('/api/digital/import/execute').send({items:preview.body.items});
      await new Promise(resolve => setTimeout(resolve,10000));
      throw new Error('expected crash did not occur');
    } else {
      const snapshot = await request(app).get('/api/digital/import/snapshot-test/progress');
      assert.equal(snapshot.body.done,3); assert.equal(snapshot.body.failed,1); assert.deepEqual(snapshot.body.errors,[{error:'fixture'}]);
      const failed = await request(app).get(`/api/digital/import/${fs.readFileSync(path.join(process.env.DATA_ROOT,'failed-id'),'utf8')}/progress`);
      assert.equal(failed.body.status,'failed'); assert.equal(failed.body.failed,1);
      const interrupted = await request(app).get(`/api/digital/import/${fs.readFileSync(path.join(process.env.DATA_ROOT,'crash-id'),'utf8')}/progress`);
      assert.equal(interrupted.status,200); assert.equal(interrupted.body.status,'interrupted'); assert.equal(interrupted.body.result.imported,1);
      assert.equal((await getAsync('SELECT file_count FROM digital_sessions WHERE id=?',[interrupted.body.result.sessionId])).file_count,1);
      const state = await request(app).get('/api/digital/import/restart-test/progress');
      assert.equal(state.status,200); assert.equal(state.body.status,'interrupted'); assert.equal(state.body.result.imported,1);
      const finished = await request(app).get(`/api/digital/import/${fs.readFileSync(path.join(process.env.DATA_ROOT,'job-id'),'utf8')}/progress`);
      assert.equal(finished.status,200); assert.equal(finished.body.status,'cancelled'); assert.equal(finished.body.result.imported,1);
    }
    await require('../../utils/prepared-statements').finalizeAll();
    await new Promise((resolve,reject)=>db.close(e=>e?reject(e):resolve()));
  })().then(()=>process.exit(0)).catch(e=>{console.error(e);process.exit(1);});
}

