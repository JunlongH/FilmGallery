const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: wait } = require('node:timers/promises');
const sharp = require(require.resolve('sharp', { paths: [path.join(__dirname, '../server')] }));
const { bundle } = require('./fixtures/bundle-source-renderer.cjs');

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'fg-viewer-'));
app.setPath('userData', profile);
const measure = process.argv.includes('--measure');
const entry = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import { HeroUIProvider } from './src/providers/HeroUIProvider';
import { AIPanelProvider } from './src/components/AIPanel/AIPanelContext';
import LibraryView from './src/components/digital/LibraryView';
import AlbumDetail from './src/components/digital/albums/AlbumDetail';
import RollDetail from './src/components/RollDetail';
createRoot(document.querySelector('#root')).render(<QueryClientProvider client={new QueryClient()}>
  <MemoryRouter initialEntries={[location.pathname]}><HeroUIProvider><AIPanelProvider><Routes>
    <Route path="/library" element={<LibraryView/>}/><Route path="/albums/:id" element={<AlbumDetail/>}/>
    <Route path="/rolls/:id" element={<RollDetail/>}/>
  </Routes></AIPanelProvider></HeroUIProvider></MemoryRouter>
</QueryClientProvider>);`;

async function run() {
  const files = new Map();
  let rows = [];
  for (let id = 1; id <= 16; id++) {
    const width = id === 1 ? 4096 : id % 2 ? 900 : 600;
    const height = id === 1 ? 2304 : id % 2 ? 600 : 900;
    const orientation = id === 2 ? 6 : 1;
    for (const dir of ['positive', 'thumb', 'negative', 'negative-thumb', 'legacy']) {
      const color = { r: id * 12, g: dir.startsWith('negative') ? 150 : 45, b: 90 };
      const make = sharp({ create: { width, height, channels: 3, background: color } });
      if (dir.endsWith('thumb')) make.resize({ width: 220, height: 220, fit: 'inside' });
      files.set('/uploads/' + dir + '/' + id + '.jpg', await make.jpeg().withMetadata({ orientation }).toBuffer());
    }
    rows.push({ id, caption: 'Fixture ' + id, source_type: 'digital', source_model: 'Camera ' + id,
      filename: id + '.jpg', effective_date_taken: '2024-01-01', rating: 0,
      positive_rel_path: 'positive/' + id + '.jpg', positive_thumb_rel_path: 'thumb/' + id + '.jpg' });
  }
  const film = rows.map(p => ({
    ...p, source_type: 'film', roll_id: 1,
    negative_rel_path: 'negative/' + p.id + '.jpg',
    negative_thumb_rel_path: 'negative-thumb/' + p.id + '.jpg',
  }));
  Object.assign(film[2], { positive_rel_path: null, positive_thumb_rel_path: null, full_rel_path: 'legacy/3.jpg', thumb_rel_path: 'thumb/3.jpg' });
  Object.assign(film[3], { negative_thumb_rel_path: null, thumb_rel_path: 'thumb/4.jpg' });
  film[4].positive_thumb_rel_path = 'missing/5.jpg';
  const album = { id: 1, title: 'Fixture album' };
  const requests = [], writes = [];
  const server = http.createServer(async (req, res) => {
    const { pathname } = new URL(req.url, 'http://localhost');
    if (files.has(pathname)) {
      requests.push(pathname);
      if (!pathname.includes('thumb')) await wait(pathname.endsWith('/8.jpg') ? 210 : 450);
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'public, max-age=3600, immutable' });
      return res.end(files.get(pathname));
    }
    if (pathname.startsWith('/uploads/')) {
      res.writeHead(404);
      return res.end();
    }
    if (!pathname.startsWith('/api/')) {
      res.setHeader('Content-Type', 'text/html');
      return res.end('<div id="root"></div>');
    }
    let data = [];
    if (pathname === '/api/photos') data = { data: rows, total: rows.length, hasMore: false };
    if (pathname === '/api/photos/facets') data = { cameras: [], lenses: [], years: [] };
    if (pathname === '/api/albums/1') data = album;
    if (pathname === '/api/albums') data = [album];
    if (pathname === '/api/albums/1/photos') data = rows;
    if (pathname === '/api/rolls/1') data = { id: 1, title: 'Fixture roll', coverPath: 'thumb/1.jpg' };
    if (pathname === '/api/rolls/1/photos') data = film;
    if (['DELETE', 'PUT'].includes(req.method)) {
      const id = Number(pathname.split('/').pop());
      let body = '';
      for await (const chunk of req) body += chunk;
      writes.push({ method: req.method, id, body: body && JSON.parse(body) });
      await wait(320);
      if (req.method === 'DELETE') rows = rows.filter(p => p.id !== id);
      else Object.assign(rows.find(p => p.id === id), JSON.parse(body));
      data = { updated: 1 };
    }
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(data));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const win = new BrowserWindow({ show: false, width: 900, height: 660, webPreferences: { backgroundThrottling: false } });
  const js = expr => win.webContents.executeJavaScript(expr);
  const until = async expr => {
    for (let n = 0; n < 200; n++) {
      if (await js(expr)) return;
      await wait(25);
    }
    throw Error('Timed out waiting for ' + expr + '\n' + await js('document.body.innerText.slice(-700)'));
  };
  const click = selector => js('document.querySelector(' + JSON.stringify(selector) + ').click()');
  const key = direction => js('window.dispatchEvent(new KeyboardEvent("keydown", {key:' + JSON.stringify(direction) + ',bubbles:true}))');
  const pixels = `(() => {
    const img = document.querySelector('.iv-image');
    if (!img?.naturalWidth) return null;
    const cv = document.createElement('canvas'); cv.width = cv.height = 1;
    const ctx = cv.getContext('2d'); ctx.drawImage(img, 0, 0, 1, 1);
    return Math.round(ctx.getImageData(0,0,1,1).data[0] / 12);
  })()`;
  try {
    const script = await bundle(origin, entry);
    const page = async route => {
      await win.loadURL(origin + route);
      await win.webContents.insertCSS(fs.readFileSync(path.join(__dirname, '../client/src/styles.css'), 'utf8'));
      await js(script);
      await until('document.querySelectorAll(".photo-item").length === 16');
    };
    const open = async id => {
      await js(`[...document.querySelectorAll('.photo-item')].find(el => el.querySelector('.photo-caption-overlay')?.textContent === 'Fixture ${id}').click()`);
      await until(`document.querySelector('.iv-title')?.textContent === 'Fixture ${id}'`);
    };
    await page('/library');
    await until('document.querySelector(".photo-item img")?.naturalWidth > 0');
    requests.length = 0;
    const start = performance.now();
    await open(1);
    await until(pixels + ' === 1');
    const firstMs = Math.round(performance.now() - start);
    if (!measure) assert.ok(await js('document.querySelector(".iv-image").currentSrc.includes("/thumb/1.jpg")'));
    await until('document.querySelector(".iv-image").naturalWidth === 4096');
    let wrong = 0, blank = 0;
    let id = 1;
    for (const delta of [...Array(10).fill(1), ...Array(3).fill(-1)]) {
      await key(delta > 0 ? 'ArrowRight' : 'ArrowLeft');
      id += delta;
      await until(`document.querySelector('.iv-title').textContent === 'Fixture ${id}'`);
      await wait(25);
      const visible = await js(pixels);
      if (visible == null) blank++;
      if (visible != null && visible !== id) wrong++;
    }
    await until(pixels + ' === 8 && document.querySelector(".iv-image").naturalWidth === 600');
    await wait(480);
    assert.equal(await js(pixels), 8);
    assert.equal(await js('document.querySelector(".iv-small").textContent.trim()'), '8 / 16');
    const full = requests.filter(url => url.startsWith('/uploads/positive/'));
    console.log(JSON.stringify({ firstVisibleMs: firstMs, fullRequests: full, mismatchedPixelSamples: wrong, blankSamples: blank }));
    if (!measure) {
      assert.deepEqual(full, ['/uploads/positive/1.jpg', '/uploads/positive/8.jpg']);
      assert.equal(wrong, 0);
      await key('ArrowRight');
      await until(pixels + ' === 9 && document.querySelector(".iv-image").currentSrc.includes("/thumb/")');
      await js(`[...document.querySelectorAll('.iv-controls button')].find(el => el.textContent === '+').click()`);
      await until('document.querySelector(".iv-image").style.transform.includes("scale(1.25)")');
      const bounds = () => js(`(() => {
        const { x, y, width, height } = document.querySelector('.iv-image').getBoundingClientRect();
        return [x, y, width, height];
      })()`);
      const before = await bounds();
      await until('document.querySelector(".iv-image").currentSrc.includes("/positive/9.jpg")');
      assert.match(await js('document.querySelector(".iv-image").style.transform'), /scale\(1\.25\)/);
      const after = await bounds();
      assert.ok(before.every((value, axis) => Math.abs(value - after[axis]) < 4), [before, after].join(' vs '));
      await key('ArrowRight');
      await until(pixels + ' === 10');
      for (let n = 0; n < 100 && !requests.includes('/uploads/positive/10.jpg'); n++) await wait(10);
      assert.ok(requests.includes('/uploads/positive/10.jpg'));
      await key('ArrowLeft');
      await key('ArrowLeft');
      await wait(550);
      assert.equal(await js(pixels), 8);
    }
    await click('[title="Edit Meta"]');
    await until('[...document.querySelectorAll(".fg-sidepanel input")].some(input => input.value === "Camera 8")');
    await js('document.querySelector(".fg-sidepanel-close").click()');
    await until('!document.querySelector(".fg-sidepanel-close")');
    await click('[title="收藏 (F)"]');
    await key('ArrowRight');
    await until('document.querySelector(".iv-title").textContent === "Fixture 9"');
    await wait(420);
    assert.deepEqual(writes[0], { method: 'PUT', id: 8, body: { rating: 1 } });
    await click('[title="删除照片 (Delete)"]');
    await until('document.body.innerText.includes("将从图库中移除")');
    await js(`[...document.querySelectorAll('button')].find(el => el.textContent === 'OK').click()`);
    await until('!document.body.innerText.includes("将从图库中移除")');
    await key('ArrowRight');
    await key('ArrowRight');
    await until('document.querySelector(".iv-title").textContent === "Fixture 11"');
    await until('document.querySelectorAll(".photo-item").length === 15');
    assert.equal(writes[1].id, 9);
    assert.equal(writes[1].method, 'DELETE');
    const afterDelete = await js('document.querySelector(".iv-title").textContent');
    console.log('While viewing 11, delayed deletion of 9 completed:', afterDelete);
    if (!measure) assert.equal(afterDelete, 'Fixture 11');
    await click('.iv-close');
    rows = [...rows, { ...film[8], source_type: 'digital' }];
    await page('/albums/1');
    await open(2);
    await until('document.querySelector(".iv-image").naturalWidth === 900');
    assert.equal(await js('document.querySelector(".iv-image").naturalHeight'), 600);
    await click('.iv-close');
    await page('/rolls/1');
    await open(5);
    await until(pixels + ' === 5 && document.querySelector(".iv-image").currentSrc.includes("/positive/5.jpg")');
    await click('.iv-close');
    await open(3);
    await until('document.querySelector(".iv-image").currentSrc.includes("/legacy/3.jpg")');
    await click('.iv-close');
    await js(`[...document.querySelectorAll('button')].find(el => el.textContent.trim() === 'Negative').click()`);
    await until('document.querySelector(".photo-item img").src.includes("negative-thumb")');
    await open(3);
    await until('document.querySelector(".iv-image").currentSrc.includes("/negative/3.jpg")');
    await click('.iv-close');
    await open(4);
    assert.ok(!await js('document.querySelector(".iv-image").currentSrc.includes("/thumb/4.jpg")'));
    await until('document.querySelector(".iv-image").currentSrc.includes("/negative/4.jpg")');
    await click('.iv-close');
    console.log('Slow gallery and source routes passed');
  } finally {
    win.destroy();
    server.closeAllConnections();
    server.close();
  }
}
app.whenReady().then(run).then(() => app.quit()).catch(error => { console.error(error); app.exit(1); });
