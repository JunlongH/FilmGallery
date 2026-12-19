const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { spawn } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { bundle } = require('./fixtures/bundle-source-renderer.cjs');

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'fg-album-order-'));
app.setPath('userData', profile);
app.on('will-quit', () => {
  const child = spawn('node', [path.join(__dirname, 'fixtures/cleanup-electron-profile.cjs'), String(process.pid), profile],
    { detached: true, stdio: 'ignore', windowsHide: true });
  child.on('error', console.error);
  child.unref();
});
const entry = `
  import React from 'react';
  import {createRoot} from 'react-dom/client';
  import {MemoryRouter, Routes, Route} from 'react-router-dom';
  import {QueryClient, QueryClientProvider} from '@tanstack/react-query';
  import {HeroUIProvider} from './src/providers/HeroUIProvider';
  import {AIPanelProvider} from './src/components/AIPanel/AIPanelContext';
  import AlbumLibrary from './src/components/digital/albums/AlbumLibrary';
  import AlbumDetail from './src/components/digital/albums/AlbumDetail';
  import ImageViewer from './src/components/ImageViewer';
  window.fixtureViewer = ImageViewer;
  window.fixtureQuery = new QueryClient();
  createRoot(document.querySelector('#root')).render(
    <QueryClientProvider client={window.fixtureQuery}>
      <MemoryRouter initialEntries={['/albums']}><HeroUIProvider><AIPanelProvider><Routes>
        <Route path="/albums" element={<AlbumLibrary/>}/>
        <Route path="/albums/:id" element={<AlbumDetail/>}/>
      </Routes></AIPanelProvider></HeroUIProvider></MemoryRouter>
    </QueryClientProvider>);
`;
async function run() {
  const dates = [
    ['2020-01-15', '23:59:59'], ['2025-11-30', '08:00:00'], ['2025-11-30', '18:00:00'],
    ['2025-11-30', '18:00:00'], ['2025-11-30', null], [null, null],
  ];
  const photos = dates.map(([date, time], index) => ({
    id: index + 1, caption: 'Photo ' + (index + 1), source_type: 'digital', filename: 'fixture.svg',
    positive_rel_path: 'fixture.svg', effective_date_taken: date, effective_time_taken: time,
    created_at: '2030-01-01',
  }));
  const albums = [
    { id: 1, title: 'Parent' }, { id: 2, title: 'Child', parent_id: 1 },
  ];
  delete photos[0].effective_date_taken;
  delete photos[0].effective_time_taken;
  photos[0].taken_at = '2020-01-15T23:59:59';
  let manual = [2, 1, 5, 6, 3, 4];
  let releaseChunk;
  const reads = [], writes = [];
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/') {
      res.setHeader('content-type', 'text/html');
      return res.end('<!doctype html><meta charset="utf-8"><div id="root"></div>');
    }
    if (url.pathname === '/ImageViewer') {
      await new Promise(resolve => { releaseChunk = resolve; });
      res.writeHead(200, { 'Content-Type': 'text/javascript', 'Cache-Control': 'no-store' });
      return res.end('export default window.fixtureViewer');
    }
    if (url.pathname === '/uploads/fixture.svg') {
      res.setHeader('content-type', 'image/svg+xml');
      return res.end('<svg xmlns="http://www.w3.org/2000/svg" width="80" height="60"><rect width="80" height="60" fill="red"/></svg>');
    }
    res.setHeader('content-type', 'application/json');
    if (url.pathname === '/api/albums') return res.end(JSON.stringify(albums));
    if (/^\/api\/albums\/\d+$/.test(url.pathname)) return res.end(JSON.stringify(albums.find(a => a.id === Number(url.pathname.split('/').pop()))));
    if (url.pathname === '/api/albums/2/photos/sort' && req.method === 'PUT') {
      let body = '';
      for await (const chunk of req) body += chunk;
      manual = JSON.parse(body).photo_ids;
      writes.push(manual);
      return res.end('{"ok":true}');
    }
    if (/^\/api\/albums\/\d+\/photos$/.test(url.pathname)) {
      reads.push(req.url);
      const ids = url.searchParams.has('sort') || url.searchParams.has('recursive') ? [1, 2, 3, 4, 5, 6] : manual;
      return res.end(JSON.stringify(ids.map(id => photos[id - 1])));
    }
    res.end('[]');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  let win;
  try {
    const script = await bundle(origin, entry, ['../ImageViewer']);
    win = new BrowserWindow({ show: true, width: 1000, height: 750 });
    const js = async source => {
      try { return await win.webContents.executeJavaScript(source); }
      catch (error) { throw Error(source.slice(0, 200) + ' — ' + error.message); }
    };
    await win.loadURL(origin);
    await win.webContents.insertCSS(fs.readFileSync(path.join(__dirname, '../client/src/styles.css'), 'utf8'));
    await js(script);
    const until = async (source) => {
      for (let n = 0; n < 150; n++) {
        if (await js(source)) return;
        await delay(30);
      }
      throw Error(source + '\n' + await js('document.body.innerText.slice(-900)'));
    };
    const withText = (selector, label) => `[...document.querySelectorAll(${JSON.stringify(selector)})].find(el=>el.textContent.trim()===${JSON.stringify(label)})`;
    const click = async (selector, label) => {
      const el = withText(selector, label);
      await until(el + ' !== undefined');
      await js(el + '.click()');
    };
    const order = `[...document.querySelectorAll('.photo-caption-overlay')].map(n=>Number(n.textContent.split(' ').pop()))`;
    const waitOrder = ids => until(`JSON.stringify(${order})===${JSON.stringify(JSON.stringify(ids))}`);
    const drag = async (from, to) => {
      await js(`(() => {
        const tiles = [...document.querySelectorAll('.photo-item')];
        const dataTransfer = new DataTransfer();
        for(const [index,type] of [[${from},'dragstart'],[${to},'dragover'],[${to},'drop'],[${from},'dragend']]) {
          tiles[index].dispatchEvent(new DragEvent(type,{dataTransfer,bubbles:true,cancelable:true}));
        }
      })()`);
      await delay(40);
    };
    await click('h3', 'Parent');
    await until(`${order}.length === 6`);
    const baseline = process.argv.includes('--baseline');
    const newest = [4, 3, 2, 5, 1, 6];
    console.log('parent wall', await js(order));
    if (!baseline) await waitOrder(newest);
    if (!baseline) {
      assert.ok(await js(`[...document.querySelectorAll('h3')].some(el=>el.textContent.includes('2020'))`), 'legacy taken_at group');
      assert.ok(!await js(`[...document.querySelectorAll('h3')].some(el=>el.textContent.includes('2030'))`));
      const changeParentRows = updater => js(`window.fixtureQuery.setQueryData(
        ['album-photos', 1, 'date', 'recursive'], ${updater}); void 0`);
      const waitForChunk = async () => {
        for (let n=0; n<150 && !releaseChunk; n++) await delay(20);
        assert.ok(releaseChunk, 'cold viewer import requested');
      };
      await click('.photo-caption-overlay', 'Photo 3');
      await waitForChunk();
      await changeParentRows('rows=>[{...rows[0], id: 7, caption: "Photo 7", effective_date_taken:"2026-01-01"}, ...rows]');
      await waitOrder([7, ...newest]);
      releaseChunk();
      await until("document.querySelector('.iv-title')?.textContent === 'Photo 3'");
      await click('.iv-btn', 'Close');
      releaseChunk = null;
      await win.loadURL(origin);
      await js(script);
      await click('h3', 'Parent');
      await waitOrder(newest);
      await click('.photo-caption-overlay', 'Photo 3');
      await waitForChunk();
      await changeParentRows('rows=>rows.filter(photo=>photo.id!==3)');
      await waitOrder([4, 2, 5, 1, 6]);
      releaseChunk();
      await delay(300);
      assert.equal(await js("!!document.querySelector('.iv-overlay')"), false, 'removed opener must not show its neighbour');
    }
    await click('h3', 'Child');
    await until(`document.querySelector('h2').textContent === 'Child' && ${order}.length===6`);
    console.log('child wall', await js(order));
    if (!baseline) {
      await waitOrder(newest);
      const startReads = reads.length;
      await click('button', 'Newest first');
      await waitOrder([1, 2, 3, 4, 5, 6]);
      await click('button', 'Day');
      await click('.photo-caption-overlay', 'Photo 2');
      await until("document.querySelector('.iv-title')?.textContent === 'Photo 2'");
      await click('.iv-btn', 'Next');
      await until("document.querySelector('.iv-title')?.textContent === 'Photo 3'");
      await click('.iv-btn', 'Close');
      assert.equal(await js("document.activeElement.querySelector('.photo-caption-overlay')?.textContent"), 'Photo 3');
      assert.equal(reads.length, startReads, 'local date direction and grouping');
    }
    await click('button', 'Manual');
    await waitOrder(manual);
    await drag(0, 1);
    console.log('manual adjacent drop', await js(order));
    if (baseline) return;
    await waitOrder([1, 2, 5, 6, 3, 4]);
    await drag(0, 5);
    await waitOrder([2, 5, 6, 3, 4, 1]);
    await click('button', 'Save order');
    await until("![...document.querySelectorAll('button')].some(b=>b.textContent.trim()==='Save order')");
    assert.deepEqual(writes, [[2, 5, 6, 3, 4, 1]]);
    await js("document.querySelector('[aria-label=\"Reverse manual order\"]').click()");
    await waitOrder([1, 4, 3, 6, 5, 2]);
    await click('.photo-caption-overlay', 'Photo 4');
    await until("document.querySelector('.iv-title')?.textContent === 'Photo 4'");
    await click('.iv-btn', 'Prev');
    await until("document.querySelector('.iv-title')?.textContent === 'Photo 1'");
    await click('.iv-btn', 'Close');
    await drag(5, 0);
    await waitOrder([2, 1, 4, 3, 6, 5]);
    await click('button', 'Save order');
    await until("![...document.querySelectorAll('button')].some(b=>b.textContent.trim()==='Save order')");
    assert.deepEqual(writes[1], [5, 6, 3, 4, 1, 2], 'reverse drag stored in canonical manual order');
    await click('button', 'By date');
    await waitOrder([1, 2, 3, 4, 5, 6]);
    await click('button', 'Albums');
    await until("document.querySelector('h2').textContent === 'Parent'");
    await waitOrder(newest);
    assert.ok(reads.some(u => u.includes('/api/albums/1/photos?recursive=1')));
    console.log('PASS parent/child order, direction, groups, manual moves, save, next/previous and focus');
  } finally {
    win?.destroy();
    server.closeAllConnections();
    server.close();
  }
}
app.whenReady().then(run).then(() => app.quit()).catch(error => { console.error(error); app.exit(1); });
