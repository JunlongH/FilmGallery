// Run with electron tests/raw-import-wizard-smoke.cjs. All writes use a temporary gallery.
const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { bundle } = require('./fixtures/bundle-source-renderer.cjs');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'fg-raw-wizard-'));
const gallery = path.join(temp, 'gallery');
fs.mkdirSync(gallery);
process.env.DATA_ROOT = gallery;
process.env.DB_PATH = path.join(gallery, 'film.db');
app.setPath('userData', path.join(temp, 'electron'));

async function exercise() {
  const until = async (read, label) => {
    for (let i = 0; i < 180; i++) {
      const value = read();
      if (value) return value;
      await new Promise(r => setTimeout(r, 50));
    }
    throw new Error(label + ': ' + document.body.innerText);
  };
  const input = await until(() => document.querySelector('input[type=file][accept*=".dng"]'), 'formats');
  const data = new DataTransfer();
  data.items.add(new File([await (await fetch('/fixture.dng')).arrayBuffer()], 'sample.dng'));
  input.files = data.files;
  input.dispatchEvent(new Event('change', { bubbles: true }));
  const preview = await until(() => document.querySelector('.preview-btn'), 'selection');
  preview.click();
  const img = await until(() => document.querySelector('.preview-image img')?.naturalWidth && document.querySelector('.preview-image img'), 'preview');
  const info = document.querySelector('.preview-metadata').textContent;
  const sizes = [img.naturalWidth, img.naturalHeight];
  preview.click(); // cached preview
  document.querySelector('.raw-import-footer .btn-primary').click();
  await until(() => document.querySelector('.step-2'), 'options');
  const select = document.querySelector('.step-2 select');
  select.value = 'adobe';
  select.dispatchEvent(new Event('change', { bubbles: true }));
  document.querySelectorAll('.step-2 input[type=checkbox]').forEach(box => box.click());
  document.querySelector('.raw-import-footer .btn-primary').click();
  await until(() => document.querySelector('.step-4'), 'import');
  document.querySelector('.raw-import-footer .btn-primary').click();
  await until(() => window.finished, 'successful import');
  return { info, sizes };
}

async function main() {
  const express = require('../server/node_modules/express');
  const sharp = require('../server/node_modules/sharp');
  const web = express(), posts = [];
  const fixture = require('./fixtures/filmlab-color-dng.cjs').colorDng();
  web.get('/', (_, res) => res.send('<meta charset="utf-8"><div id="root"></div>'));
  web.get('/fixture.dng', (_, res) => res.type('application/octet-stream').send(fixture));
  web.get('/api/discover', (_, res) => res.json({ mode: process.env.SERVER_MODE, capabilities: { compute: process.env.SERVER_MODE !== 'nas' } }));
  web.use((req, res, next) => { if (req.method === 'POST') posts.push(req.path); next(); });
  web.use(require('../server/middleware/compute-guard').computeGuard);
  web.use('/api/raw', require('../server/routes/raw'));
  const db = require('../server/utils/db-helpers');
  await require('../server/utils/run-all-migrations').runAllMigrations();
  await db.runAsync("INSERT INTO rolls (id,camera) VALUES (1,'Fixture')");
  const server = await new Promise(resolve => { const s = web.listen(0, '127.0.0.1', () => resolve(s)); });
  try {
    const origin = 'http://127.0.0.1:' + server.address().port;
    const script = await bundle(origin, `import React from 'react'; import { createRoot } from 'react-dom/client';
      import Wizard from './src/components/RawImport/RawImportWizard.jsx';
      createRoot(document.getElementById('root')).render(<Wizard isOpen rollId={1} onClose={() => {}} onImportComplete={() => window.finished = true} />);`);
    for (const mode of ['standalone', 'nas']) {
      process.env.SERVER_MODE = mode;
      posts.length = 0;
      const win = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true, backgroundThrottling: false } });
      try {
        await win.loadURL(origin);
        await win.webContents.executeJavaScript(script);
        const result = await win.webContents.executeJavaScript('(' + exercise.toString() + ')()');
        assert.deepEqual(result.sizes, [48, 32]);
        assert.match(result.info, /Synthetic Bayer/);
        assert.deepEqual(posts, mode === 'nas' ? ['/api/raw/import'] : ['/api/raw/preview', '/api/raw/import']);
        const photo = await db.getAsync('SELECT * FROM photos ORDER BY id DESC LIMIT 1');
        const locate = rel => path.join(gallery, 'uploads', rel);
        const tiff = await sharp(locate(photo.full_rel_path)).metadata();
        assert.equal(tiff.width, 48); assert.equal(tiff.height, 32); assert.equal(tiff.bitsPerSample, 16);
        assert.ok(tiff.icc.includes(Buffer.from('LibRaw Adobe', 'utf16le').swap16()));
        assert.deepEqual(fs.readFileSync(locate(photo.original_rel_path)), fixture);
        const previewFile = locate(photo.positive_rel_path);
        assert.equal((await sharp(previewFile).metadata()).hasProfile, true);
        const rgb = await sharp(previewFile).raw().toBuffer();
        const ref = await sharp(locate(photo.full_rel_path)).withIccProfile('srgb', { attach: false }).toColourspace('srgb').raw().toBuffer();
        for (const x of [8, 24, 40]) {
          const pos = (16 * 48 + x) * 3;
          for (let ch = 0; ch < 3; ch++) assert.ok(Math.abs(rgb[pos + ch] - ref[pos + ch]) <= 3);
        }
        console.log('PASS', mode, result, posts);
      } finally { win.destroy(); }
    }
  } finally {
    server.close();
    await require('../server/utils/prepared-statements').finalizeAll();
    await new Promise(resolve => require('../server/db').close(resolve));
    fs.rmSync(gallery, { recursive: true, force: true, maxRetries: 2 });
  }
}
app.on('window-all-closed', () => {});
app.whenReady().then(main).then(() => app.exit(0), err => { console.error(err); app.exit(1); });
app.on('quit', () => {
  try { fs.rmSync(temp, { recursive: true, force: true }); } catch { /* Windows can keep Chromium caches open until exit. */ }
});
