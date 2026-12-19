const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

if (!process.env.FG_LIFECYCLE_CHILD) {
  test('NAS library survives soft deletion, restart, and restoration', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fg-nas-lifecycle-'));
    try {
      for (const phase of ['delete', 'restore', ...(process.env.FG_ELECTRON_INTEGRATION === '1' ? ['cross'] : [])]) {
        const executable = phase === 'cross' ? require('electron') : process.execPath;
        const result = spawnSync(executable, [__filename], {
          encoding: 'utf8', timeout: 120000,
          env: { ...process.env, SERVER_MODE: 'nas', DATA_ROOT: root, DB_PATH: path.join(root, 'film.db'), FG_LIFECYCLE_CHILD: phase, FG_NODE_EXE: process.execPath }
        });
        expect({ status: result.status, stderr: result.status ? result.stderr + result.stdout : '' }).toEqual({ status: 0, stderr: '' });
      }
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  }, 180000);
} else if (process.env.FG_LIFECYCLE_CHILD === 'cross') {
  const { app, BrowserWindow } = require('electron');
  const assert = require('assert').strict;
  const { bundle } = require('../../../tests/fixtures/bundle-source-renderer.cjs');
  app.setPath('userData', path.join(process.env.DATA_ROOT, 'electron-profile'));
  app.disableHardwareAcceleration();
  const entry = `
    import React from 'react';
    import { createRoot } from 'react-dom/client';
    import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
    import { MemoryRouter } from 'react-router-dom';
    import { HeroUIProvider } from './src/providers/HeroUIProvider';
    import RecentlyDeleted from './src/components/RecentlyDeleted';
    const queryClient = new QueryClient({defaultOptions:{queries:{retry:false}}});
    const root = createRoot(document.getElementById('root'));
    window.showMode = mode => root.render(<QueryClientProvider client={queryClient}><MemoryRouter><HeroUIProvider><RecentlyDeleted key={mode} mode={mode}/></HeroUIProvider></MemoryRouter></QueryClientProvider>);
    window.showMode('film');`;
  app.whenReady().then(async () => {
    const { fork } = require('child_process');
    const server = fork(__filename, [], {execPath: process.env.FG_NODE_EXE, env: {...process.env, FG_LIFECYCLE_CHILD:'serve'}, stdio:['ignore','inherit','inherit','ipc']});
    const origin = await new Promise((resolve, reject) => {
      server.once('message', msg => resolve(msg.origin));
      server.once('exit', code => reject(new Error(`NAS server exited ${code}`)));
    });
    const client = require('../../../packages/@filmgallery/api-client').createApiClient({baseUrl:origin, fetch});
    const win = new BrowserWindow({show:false, webPreferences:{nodeIntegration:false, contextIsolation:true, sandbox:true, backgroundThrottling:false}});
    const js = source => win.webContents.executeJavaScript(source);
    const wait = async (predicate, label) => {
      for (let i = 0; i < 200; i++) {
        if (await js(`(${predicate})()`)) return;
        await new Promise(resolve => setTimeout(resolve,50));
      }
      throw new Error(`${label}: ${await js('document.body.innerText')}`);
    };
    const waitText = text => wait(`() => document.body.innerText.includes(${JSON.stringify(text)})`, text);
    const waitAbsent = text => wait(`() => !document.body.innerText.includes(${JSON.stringify(text)})`, `absent ${text}`);
    const click = async text => { await wait(`() => [...document.querySelectorAll('button')].some(b => b.textContent.trim() === ${JSON.stringify(text)} && !b.disabled)`, text); await js(`[...document.querySelectorAll('button')].find(b => b.textContent.trim() === ${JSON.stringify(text)}).click()`); };
    try {
      assert.equal((await client.photos.get(1)).id, 1);
      await client.photos.delete(1);
      assert.equal((await client.photos.search({deleted:'only', mode:'film', page:1, pageSize:48})).data[0].id, 1);
      await win.loadURL(origin);
      await js(await bundle(origin, entry));
      await waitText('a.raw');
      await click('Restore');
      await waitText('Restored 1.');
      assert.equal((await client.photos.get(1)).id, 1);
      await client.photos.delete(1);
      await js("window.showMode('digital')");
      await waitText('Deleted digital photos');
      await js("window.showMode('film')");
      await waitText('a.raw');
      assert.deepEqual(await client.http.post('/api/photos/restore-batch',{photo_ids:[1]}), {ok:true, restored_ids:[1], already_active_ids:[], unavailable_ids:[]});
      await js("window.showMode('digital')");
      await waitText('Deleted digital photos');
      await js("window.showMode('film')");
      await waitText('No deleted photos on this page.');
      await waitAbsent('a.raw');
      console.log('PASS Electron RecentlyDeleted and shared mobile API over HTTP against one NAS SQLite database');
    } finally {
      win.destroy();
      server.send('stop');
      await new Promise(resolve => server.once('exit', resolve));
    }
  }).then(() => app.exit(0)).catch(error => { console.error(error); app.exit(1); });
} else if (process.env.FG_LIFECYCLE_CHILD === 'serve') {
  const express = require('express');
  const db = require('../../db');
  const apiApp = express().use(express.json());
  apiApp.get('/', (req,res) => res.send('<!doctype html><div id="root"></div>'));
  apiApp.use('/api/photos', require('../photos'));
  apiApp.use((err, req, res, _next) => res.status(err.status || 500).json({ error: err.message }));
  const server = apiApp.listen(0, '127.0.0.1', () => process.send({origin:`http://127.0.0.1:${server.address().port}`}));
  process.on('message', async () => {
    await new Promise(resolve => server.close(resolve));
    await require('../../utils/prepared-statements').finalizeAll();
    await new Promise(resolve => db.close(resolve));
    process.exit(0);
  });
} else {
  const assert = require('assert').strict;
  const express = require('express');
  const request = require('supertest');
  const { runAllMigrations } = require('../../utils/run-all-migrations');
  const { runAsync, allAsync, getAsync } = require('../../utils/db-helpers');
  const db = require('../../db');
  const root = process.env.DATA_ROOT;
  const upload = path.join(root, 'uploads');
  const files = ['rolls/1/original/a.raw', 'rolls/1/positive/a.jpg', 'rolls/1/thumb/a.jpg', 'digital/original/b.raw'];
  const hash = () => files.map(f => crypto.createHash('sha256').update(fs.readFileSync(path.join(upload, f))).digest('hex'));
  const metadata = async () => ({
    photos: await allAsync('SELECT id, roll_id, filename, frame_number, source_type, original_rel_path, positive_rel_path, thumb_rel_path, rating, caption FROM photos ORDER BY id'),
    albums: await allAsync('SELECT id, parent_id, cover_photo_id FROM albums ORDER BY id'),
    memberships: await allAsync('SELECT album_id, photo_id FROM album_photos ORDER BY album_id, photo_id'),
    roll: await getAsync('SELECT id, cover_photo, coverPath FROM rolls WHERE id=1'), hashes: hash()
  });
  const app = express().use(express.json());
  app.use('/api/photos', require('../photos'));
  app.use('/api/albums', require('../albums'));
  app.use('/api/rolls', require('../rolls'));
  app.use((err, req, res, _next) => res.status(err.status || 500).json({ error: err.message }));
  const call = async (method, url, body, status = 200) => {
    let req = request(app)[method](url); if (body) req = req.send(body);
    const result = await req; assert.equal(result.status, status, `${method} ${url}: ${JSON.stringify(result.body)}`); return result.body;
  };
  const ids = rows => rows.map(x => x.id).sort((a,b) => a-b);
  (async () => {
    if (process.env.FG_LIFECYCLE_CHILD === 'delete') {
      const migration = await runAllMigrations(); assert.equal(migration.failed, 0);
      for (const f of files) { const p = path.join(upload, f); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, `fixture ${f}`); }
      await runAsync("INSERT INTO rolls(id,title,cover_photo,coverPath) VALUES (1,'Fixture','rolls/1/positive/a.jpg','/uploads/rolls/1/positive/a.jpg')");
      await runAsync("INSERT INTO photos(id,roll_id,filename,frame_number,source_type,original_rel_path,positive_rel_path,thumb_rel_path,rating,caption,is_negative_source) VALUES (1,1,'a.raw',7,'film',?,?,?,1,'film fixture',1)", files.slice(0,3));
      await runAsync("INSERT INTO photos(id,filename,source_type,original_rel_path,rating,caption) VALUES (2,'b.raw','digital',?,1,'digital fixture')", [files[3]]);
      await runAsync("INSERT INTO albums(id,title,parent_id,cover_photo_id) VALUES (1,'Parent',NULL,1),(2,'Child',1,2)");
      await runAsync('INSERT INTO album_photos(album_id,photo_id) VALUES (1,1),(2,2)');
      fs.writeFileSync(path.join(root, 'snapshot.json'), JSON.stringify(await metadata()));
      assert.deepEqual(ids(await call('get','/api/photos')), [1,2]);
      assert.deepEqual(ids(await call('get','/api/photos/favorites')), [1,2]);
      assert.deepEqual(ids(await call('get','/api/photos/negatives')), [1]);
      assert.deepEqual(ids(await call('get','/api/albums/1/photos?recursive=1')), [1,2]);
      await call('get','/api/rolls/1');
      assert.deepEqual(ids(await call('get','/api/rolls/1/photos')), [1]);
      assert.equal((await call('get','/api/photos/single/1')).id, 1);
      assert.equal((await call('get','/api/albums')).find(a => a.id === 1).cover_thumb, files[2]);
      await call('delete','/api/photos/1');
      assert.deepEqual(ids(await call('get','/api/rolls/1/photos')), []);
      await call('get','/api/photos/single/1', null, 404);
      await call('put', '/api/photos/1', { rating: 0 }, 404);
      await call('post', '/api/rolls/1/cover', { photoId: 1 }, 404);
      await call('post', '/api/albums/1/cover', { photo_id: 1 }, 404);
      const sheet = await call('post', '/api/rolls/1/contact-sheet', {}, 400);
      assert.equal(sheet.error, 'No photos found in this roll');
      assert.equal((await call('get','/api/albums')).find(a => a.id === 1).cover_thumb, null);
      assert.deepEqual(ids(await call('get','/api/photos')), [2]);
      assert.deepEqual(ids(await call('get','/api/photos/favorites')), [2]);
      assert.deepEqual(ids(await call('get','/api/photos/negatives')), []);
      assert.deepEqual(ids(await call('get','/api/albums/1/photos?recursive=1')), [2]);
      const mixed = await call('post','/api/albums/1/photos',{photo_ids:[1,2,2,999]});
      assert.deepEqual(mixed, {ok:true, requested:4, added:1, already_present:0, unavailable:2, unavailable_ids:[1,999], valid_photos:1});
      const repeat = await call('post','/api/albums/1/photos',{photo_ids:[1,2,2,999]});
      assert.deepEqual(repeat, {ok:true, requested:4, added:0, already_present:1, unavailable:2, unavailable_ids:[1,999], valid_photos:1});
      await runAsync('DELETE FROM album_photos WHERE album_id=1 AND photo_id=2');
      await call('delete','/api/photos/2');
      await runAsync("UPDATE photos SET deleted_at = CASE id WHEN 1 THEN '2026-01-01' ELSE '2026-02-01' END WHERE id IN (1,2)");
      const page1 = await call('get','/api/photos?deleted=only&page=1&pageSize=1');
      const page2 = await call('get','/api/photos?deleted=only&page=2&pageSize=1');
      assert.deepEqual({ids: ids(page1.data), total: page1.total, page: page1.page, pageSize: page1.pageSize, hasMore: page1.hasMore}, {ids:[2],total:2,page:1,pageSize:1,hasMore:true});
      assert.deepEqual({ids: ids(page2.data), total: page2.total, hasMore: page2.hasMore}, {ids:[1],total:2,hasMore:false});
      assert.deepEqual(ids((await call('get','/api/photos?deleted=only&mode=film&page=1&pageSize=10')).data), [1]);
      assert.deepEqual(ids((await call('get','/api/photos?deleted=only&mode=digital&page=1&pageSize=10')).data), [2]);
      await call('delete','/api/albums/2');
      assert.deepEqual(ids(await call('get','/api/photos')), []);
      assert.deepEqual(ids(await call('get','/api/albums/1/photos?recursive=1')), []);
      assert.deepEqual(await metadata(), JSON.parse(fs.readFileSync(path.join(root,'snapshot.json'))));
    } else {
      assert.deepEqual(await metadata(), JSON.parse(fs.readFileSync(path.join(root,'snapshot.json'))));
      assert.deepEqual(ids(await call('get','/api/photos')), []);
      assert.deepEqual(await call('post','/api/photos/1/restore'), {restored:true, id:1});
      await call('post','/api/photos/1/restore', null, 404);
      await call('post','/api/photos/999/restore', null, 404);
      assert.deepEqual(await call('post','/api/photos/restore-batch',{photo_ids:[1,2,2,999]}), {ok:true, restored_ids:[2], already_active_ids:[1], unavailable_ids:[999]});
      assert.deepEqual(await call('post','/api/photos/restore-batch',{photo_ids:[1,2,2,999]}), {ok:true, restored_ids:[], already_active_ids:[1,2], unavailable_ids:[999]});
      assert.deepEqual(ids(await call('get','/api/rolls/1/photos')), [1]);
      assert.equal((await call('get','/api/photos/single/1')).id, 1);
      assert.equal((await call('get','/api/albums')).find(a => a.id === 1).cover_thumb, files[2]);
      assert.deepEqual(ids(await call('get','/api/albums/1/photos?recursive=1')), [1]);
      await call('post','/api/albums/2/restore');
      assert.deepEqual(ids(await call('get','/api/photos')), [1,2]);
      assert.deepEqual(ids(await call('get','/api/photos/favorites')), [1,2]);
      assert.deepEqual(ids(await call('get','/api/photos/negatives')), [1]);
      assert.deepEqual(ids(await call('get','/api/albums/1/photos?recursive=1')), [1,2]);
      await call('get','/api/rolls/1');
      assert.deepEqual(await metadata(), JSON.parse(fs.readFileSync(path.join(root,'snapshot.json'))));
      // Force a failure in the second SQL chunk after the first 500 updates.
      for (let id = 1000; id <= 1500; id++) await runAsync("INSERT INTO photos(id, filename, source_type, deleted_at) VALUES (?, ?, 'digital', '2026-01-01')", [id, `rollback-${id}`]);
      await runAsync("CREATE TRIGGER fail_late_restore BEFORE UPDATE OF deleted_at ON photos WHEN OLD.id=1500 BEGIN SELECT RAISE(ABORT, 'injected restore failure'); END");
      await call('post','/api/photos/restore-batch',{photo_ids:Array.from({length:501}, (_,i) => i + 1000)}, 500);
      assert.equal((await getAsync('SELECT COUNT(*) AS n FROM photos WHERE id BETWEEN 1000 AND 1500 AND deleted_at IS NOT NULL')).n, 501);
      await runAsync('DROP TRIGGER fail_late_restore');
      await runAsync('DELETE FROM photos WHERE id BETWEEN 1000 AND 1500');
    }
    await require('../../utils/prepared-statements').finalizeAll();
    await new Promise((resolve,reject) => db.close(err => err ? reject(err) : resolve()));
  })().then(() => process.exit(0)).catch(error => { console.error(error); process.exit(1); });
}


