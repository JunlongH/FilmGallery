const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const sharp = require('../server/node_modules/sharp');
const { bundle } = require('./fixtures/bundle-source-renderer.cjs');
const { colorDng } = require('./fixtures/filmlab-color-dng.cjs');

app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'fg-raw-quality-')));

function largeBayerStrip() {
  const file = colorDng();
  const width = 6144, height = 128;
  const pixels = Buffer.alloc(width * height * 2);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const v = (x * 117 + y * 231 + ((x ^ y) % 7) * 879 + ((x & 1) + (y & 1)) * 700) % 40000;
    pixels.writeUInt16LE(8000 + v, (width * y + x) * 2);
  }
  let strip;
  const ifd = file.readUInt32LE(4);
  for (let i = 0; i < file.readUInt16LE(ifd); i++) {
    const pos = ifd + 2 + 12 * i;
    const tag = file.readUInt16LE(pos);
    if (tag === 273) strip = file.readUInt32LE(pos + 8);
    if (tag === 256) file.writeUInt32LE(width, pos + 8);
    if (tag === 257 || tag === 278) file.writeUInt32LE(height, pos + 8);
    if (tag === 279) file.writeUInt32LE(pixels.length, pos + 8);
  }
  assert.ok(strip);
  return Buffer.concat([file.subarray(0, strip), pixels]);
}

async function exercise() {
  const wait = async (fn, label) => {
    for (let i = 0; i < 300; i++) {
      if (await fn()) return;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    throw new Error(label + ' ' + document.body.innerText.slice(0, 350));
  };
  const button = text => Array.from(document.querySelectorAll('button')).find(el => el.textContent.trim() === text);
  const fine = () => Array.from(document.querySelectorAll('label')).find(label => label.textContent === '精细 RAW 预览')?.querySelector('input');
  const canvas = () => document.querySelector('canvas');
  const pixels = () => {
    const frame = canvas();
    return frame.getContext('2d').getImageData(0, 0, frame.width, frame.height).data;
  };
  const matches = reference => {
    const actual = pixels();
    return actual.length === reference.length && actual.every((value, i) => value === reference[i]);
  };
  const stats = () => fetch('/stats').then(r => r.json());
  const exposure = () => Array.from(document.querySelectorAll('.control-group')).find(group => group.querySelector('label')?.textContent === 'EXPOSURE');
  const recipe = () => { button('✓ FINISH PARAMETERS').click(); return window.recipe; };
  const size = () => [canvas().width, canvas().height].join();
  window.mount('editor.dng', 1);
  await wait(() => canvas()?.width > 100 && fine() && !document.querySelector('[role=status]'), 'initial local RAW');
  const neutral = pixels();
  button('+').click();
  exposure().querySelector('button:last-child').click();
  await wait(() => document.body.innerText.includes('120%') && exposure().querySelector('input').value === '1', 'zoom and exposure');
  await wait(() => !matches(neutral), 'exposure displayed on canvas');
  const fast = pixels(), saved = recipe(), dimensions = size();
  fine().click();
  await wait(async () => (await stats()).reads === 2, 'held original request');
  if (!matches(fast)) throw new Error('previous preview disappeared while decoding');
  fine().click();
  await wait(async () => (await stats()).cancelled === 1, 'aborted original request');
  if (!matches(fast) || fine().checked || recipe() !== saved) throw new Error('cancel changed the editor');
  fine().click();
  await wait(() => !document.querySelector('[role=status]') && !matches(fast), 'fine pixels');
  if (size() !== dimensions || recipe() !== saved || !document.body.innerText.includes('120%')) throw new Error('fine preview changed geometry, zoom or recipe');
  fine().click();
  await wait(() => !document.querySelector('[role=status]') && matches(fast), 'return to fast preview');
  for (const [file, id, width] of [['photo.jpg', 2, 32], ['scan.tif', 3, 36], ['small.dng', 5, 96], ['server.dng', 4, 40]]) {
    if (id === 4) window.__electron.serverMode = 'standalone';
    window.mount(file, id);
    await wait(() => !fine() && canvas()?.width === width, file);
  }
}

async function run() {
  const raw = largeBayerStrip();
  const source = sharp({ create: { width: 32, height: 24, channels: 3, background: '#628e44' } });
  const jpg = await source.clone().jpeg().toBuffer(), tif = await source.clone().resize(36, 24).tiff().toBuffer();
  const serverJpg = await source.clone().resize(40, 24).jpeg().toBuffer();
  const stats = { reads: 0, cancelled: 0, serverRenders: 0 };
  const server = http.createServer((req, res) => {
    const url = req.url.split('?')[0];
    const json = value => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(value)); };
    res.setHeader('cache-control', 'no-store');
    if (url === '/') { res.setHeader('content-type', 'text/html'); return res.end('<meta charset=utf-8><div id=root></div>'); }
    if (url === '/stats') return json(stats);
    if (url === '/api/discover') return json({ mode: 'standalone', capabilities: { compute: true } });
    if (url === '/api/filmlab/preview') { stats.serverRenders++; res.setHeader('content-type', 'image/jpeg'); return res.end(serverJpg); }
    if (url.startsWith('/api/photos/single/')) return json({ original_rel_path: ['editor.dng','photo.jpg','scan.tif','server.dng','small.dng'][Number(url.split('/').pop()) - 1] });
    if (url === '/uploads/editor.dng') {
      if (++stats.reads === 2) { res.once('close', () => { stats.cancelled++; }); return; }
      return res.end(raw);
    }
    if (url === '/uploads/photo.jpg' || url === '/uploads/scan.tif') return res.end(url.endsWith('.jpg') ? jpg : tif);
    if (url === '/uploads/small.dng') return res.end(colorDng());
    return json([]);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const win = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true, backgroundThrottling: false } });
  try {
    const origin = 'http://127.0.0.1:' + server.address().port;
    const script = await bundle(origin, `
      import React from 'react'; import {createRoot} from 'react-dom/client';
      import {QueryClient, QueryClientProvider} from '@tanstack/react-query';
      import FilmLab from './src/components/FilmLab/FilmLab';
      import {AIPanelProvider} from './src/components/AIPanel/AIPanelContext';
      const root = createRoot(document.getElementById('root')), client = new QueryClient();
      window.mount=(file,id)=>root.render(<QueryClientProvider client={client}><AIPanelProvider>
        <FilmLab imageUrl={location.origin+'/uploads/'+file} photoId={id} onClose={()=>{}} onFinishBatchParams={p=>{window.recipe=JSON.stringify(p)}} />
      </AIPanelProvider></QueryClientProvider>);`);
    await win.loadURL(origin);
    await win.webContents.executeJavaScript("window.__electron={serverMode:'hybrid',API_BASE:location.origin}");
    await win.webContents.executeJavaScript(script);
    await win.webContents.executeJavaScript(`(${exercise})()`);
    assert.deepEqual(stats, { reads: 4, cancelled: 1, serverRenders: 1 });
    console.log('PASS RAW editor fast/fine, request cancellation, stable recipe/zoom and file-specific visibility');
  } finally {
    win.destroy(); server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}

app.commandLine.appendSwitch('use-angle', 'swiftshader');
app.commandLine.appendSwitch('enable-unsafe-swiftshader');
app.whenReady().then(run).then(() => app.exit(0), error => { console.error(error); app.exit(1); });
