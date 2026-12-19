// Run using electron tests/digital-develop-hybrid-smoke.cjs. Uses a temporary gallery.
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { bundle } = require('./fixtures/bundle-source-renderer.cjs');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'fg-digital-hybrid-'));
const gallery = path.join(temp, 'gallery');
fs.mkdirSync(gallery);
process.env.DATA_ROOT = gallery;
process.env.DB_PATH = path.join(gallery, 'film.db');
app.setPath('userData', path.join(temp, 'electron'));

async function exercise() {
  const wait = async (fn, label) => {
    for (let i = 0; i < 240; i++) { const value = fn(); if (value) return value; await new Promise(r => setTimeout(r, 50)); }
    throw new Error(label + ': ' + document.body.innerText);
  };
  const image = () => document.querySelector('img[alt=preview]');
  const button = label => [...document.querySelectorAll('button')].find(el => el.textContent.trim() === label);
  const pixel = () => {
    const c = document.createElement('canvas'); c.width = image().naturalWidth; c.height = image().naturalHeight;
    const ctx = c.getContext('2d'); ctx.drawImage(image(), 0, 0); return [...ctx.getImageData(6, 6, 1, 1).data].slice(0, 3);
  };
  await wait(() => image()?.src.startsWith('blob:') && image().naturalHeight === 80, 'initial EXIF preview');
  const first = pixel();
  const select = await wait(() => [...document.querySelectorAll('select')].find(el => el.querySelector('option[value="5"]')), 'preset');
  select.value = '5'; select.dispatchEvent(new Event('change', { bubbles: true }));
  await wait(() => image().naturalWidth === 40 && image().naturalHeight === 20, 'rotated and cropped preview');
  const graded = pixel();
  const compare = document.querySelector('button[title="Hold to compare"]');
  compare.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
  await wait(() => image().naturalHeight === 80, 'original comparison');
  const original = pixel();
  window.dispatchEvent(new MouseEvent('mouseup'));
  await wait(() => image().naturalHeight === 20, 'release comparison');
  const click = HTMLAnchorElement.prototype.click;
  HTMLAnchorElement.prototype.click = async function () {
    window.download = Array.from(new Uint8Array(await (await fetch(this.href)).arrayBuffer()));
  };
  try {
    button('Export').click();
    await wait(() => window.download, 'EXIF download');
  } finally { HTMLAnchorElement.prototype.click = click; }
  button('Save').click();
  await wait(() => window.saved, 'publish');
  return { first, original, graded, download: window.download };
}

async function main() {
  const sharp = require('../server/node_modules/sharp');
  const express = require('../server/node_modules/express');
  const db = require('../server/utils/db-helpers');
  const web = express(), posts = [], metadataTransfers = [];
  let sourceReads = 0;
  await require('../server/utils/run-all-migrations').runAllMigrations();
  const uploads = path.join(gallery, 'uploads');
  const dir = path.join(uploads, 'digital'); fs.mkdirSync(dir, { recursive: true });
  const src = Buffer.alloc(80 * 40 * 3);
  for (let y = 0; y < 40; y++) for (let x = 0; x < 80; x++) {
    src.set([x < 40 ? 180 : 50, y < 20 ? 55 : 140, 60], 3 * (80 * y + x));
  }
  const file = path.join(dir, 'source #1.jpg');
  const input = await sharp(src, { raw: { width: 80, height: 40, channels: 3 } }).withMetadata({ orientation: 6 }).jpeg().toBuffer();
  fs.writeFileSync(file, input);
  await sharp({ create: { width: 32, height: 32, channels: 3, background: '#00ff00' } }).jpeg().toFile(path.join(dir, 'display.jpg'));
  const recipe = { rotation: 90, crop: { x: 0, y: 0, w: 0.5, h: 0.5 }, contrast: 12 };
  web.get('/', (_, res) => res.send('<meta charset="utf-8"><div id="root"></div>'));
  web.use((req, res, next) => {
    if (req.method === 'POST') posts.push(req.path);
    if (decodeURIComponent(req.path) === '/uploads/digital/source #1.jpg') sourceReads++;
    if (req.path.endsWith('/export-metadata')) {
      assert.equal(req.method, 'GET');
      assert.ok(!Number(req.headers['content-length']));
      res.once('finish', () => metadataTransfers.push(Number(res.getHeader('Content-Length'))));
    }
    if (req.path.startsWith('/api/') && req.headers.authorization !== 'Bearer test-session') return res.sendStatus(401);
    next();
  });
  web.get('/api/discover', (_, res) => res.json({ mode: process.env.SERVER_MODE, capabilities: { compute: process.env.SERVER_MODE !== 'nas' } }));
  web.get('/api/presets', (_, res) => res.json({ presets: [{ id: 5, name: 'Geometry', params: recipe }] }));
  web.use('/uploads', express.static(uploads));
  web.use(express.json()); web.use(require('../server/middleware/compute-guard').computeGuard);
  web.use('/api/digital-develop', require('../server/routes/digital-develop'));
  const server = await new Promise(resolve => { const s = web.listen(0, '127.0.0.1', () => resolve(s)); });
  try {
    const origin = 'http://127.0.0.1:' + server.address().port;
    const script = await bundle(origin, `import React from 'react'; import { createRoot } from 'react-dom/client';
      import Develop from './src/components/digital/DigitalDevelop'; import * as api from './src/api/digital-develop';
      window.digitalApi = api;
      createRoot(document.getElementById('root')).render(<Develop photoId={window.fixtureId} imageUrl="/uploads/digital/display.jpg" onSaved={()=>window.saved=true} onClose={()=>{}}/>);`);
    let reference;
    for (const [photoId, mode, hybrid] of [[1, 'nas', false], [2, 'standalone', true], [3, 'standalone', false]]) {
      process.env.SERVER_MODE = mode;
      await db.runAsync("INSERT INTO photos(id, filename, source_type, source_make, source_model, original_rel_path, positive_rel_path) VALUES(?, 'source.jpg', 'digital','Fixture','Sample Camera','digital/source #1.jpg','digital/display.jpg')", [photoId]);
      posts.length = 0; metadataTransfers.length = 0; sourceReads = 0;
      const win = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true, backgroundThrottling: false } });
      try {
        await win.loadURL(origin);
        await win.webContents.executeJavaScript(`window.fixtureId=${photoId}; window.__electron={API_BASE:location.origin,serverMode:${JSON.stringify(hybrid ? 'hybrid' : 'remote')}}; localStorage.setItem('__fg_auth_token:'+encodeURIComponent(location.origin),'test-session');`);
        await win.webContents.executeJavaScript(script);
        const { first, graded, original, download } = await win.webContents.executeJavaScript('(' + exercise.toString() + ')()');
        assert.deepEqual(original, first);
        const local = hybrid || mode === 'nas';
        if (local) {
          assert.deepEqual(posts, ['/api/digital-develop/ingest']);
          assert.equal(sourceReads, 3, 'all previews share one source decode, plus full resolution export and save');
          assert.equal(metadataTransfers.length, 1);
          assert.ok(metadataTransfers[0] > 0 && metadataTransfers[0] < 12000);
        }
        else for (const action of ['preview', 'export', 'save']) assert.ok(posts.includes('/api/digital-develop/' + action));
        const output = Buffer.from(download);
        const meta = await sharp(output).metadata();
        assert.equal(meta.width, 40); assert.equal(meta.height, 20);
        assert.ok(meta.exif?.includes(Buffer.from('Sample Camera')), 'digital EXIF missing');
        const saved = await db.getAsync('SELECT * FROM photos WHERE id=?', [photoId]);
        const actual = await sharp(path.join(uploads, saved.positive_rel_path)).raw().toBuffer();
        if (local) {
          const savedJpeg = fs.readFileSync(path.join(uploads, saved.positive_rel_path));
          const offset = output[3] === 0xe0 ? 4 + output.readUInt16BE(4) : 2;
          assert.deepEqual(Buffer.concat([output.subarray(0, offset), output.subarray(offset + metadataTransfers[0])]), savedJpeg,
            'export must preserve every byte of the client JPEG including ICC');
        }
        const pos = 3 * (40 * 6 + 6);
        graded.forEach((value, ch) => assert.ok(Math.abs(actual[pos + ch] - value) <= 6,
          `saved ${[...actual.subarray(pos, pos + 3)]} vs preview ${graded} for ${mode}/${hybrid}`));
        assert.deepEqual(fs.readFileSync(file), input);
        assert.equal(JSON.parse(saved.develop_params_json).rotation, 90);
        assert.ok(fs.existsSync(path.join(uploads, saved.thumb_rel_path)));
        if (reference) graded.forEach((v, i) => assert.ok(Math.abs(reference[i] - v) <= 6, `preview mismatch ${graded} vs ${reference}`));
        reference = graded;
        const changed = await win.webContents.executeJavaScript(`(async () => { const ctx=await digitalApi.getDevelopParams(fixtureId); window.__electron.API_BASE=location.origin+'/other'; try { await digitalApi.developSave(fixtureId,{}, {context:ctx}); return false; } catch(e){ return e.message.includes('图库连接'); } })()`);
        assert.ok(changed);
        console.log('PASS', { mode, hybrid, first, graded, posts });
      } finally { win.destroy(); }
    }
  } finally {
    server.close();
    await require('../server/node_modules/exiftool-vendored').exiftool.end();
    await require('../server/utils/prepared-statements').finalizeAll();
    await new Promise(resolve => require('../server/db').close(resolve));
    fs.rmSync(gallery, { recursive: true, force: true, maxRetries: 2 });
  }
}
app.on('window-all-closed', () => {});
app.whenReady().then(main).then(() => app.exit(0), err => { console.error(err); app.exit(1); });
app.on('quit', () => { try { fs.rmSync(temp, { recursive: true, force: true }); } catch { /* Chromium cache still open on Windows */ } });
