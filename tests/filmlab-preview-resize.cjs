const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { once } = require('node:events');
const { spawn } = require('node:child_process');
const sharp = require('../server/node_modules/sharp');
const { bundle } = require('./fixtures/bundle-source-renderer.cjs');

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'fg-preview-resize-'));
app.setPath('userData', profile);
app.commandLine.appendSwitch('use-angle', 'swiftshader');
app.commandLine.appendSwitch('enable-unsafe-swiftshader');
app.on('will-quit', () => {
  const child = spawn('node', [path.join(__dirname, 'fixtures/cleanup-electron-profile.cjs'), String(process.pid), profile],
    { detached: true, stdio: 'ignore', windowsHide: true });
  child.on('error', console.error);
  child.unref();
});

const entry = `
  import React from 'react';
  import {createRoot} from 'react-dom/client';
  import {QueryClient, QueryClientProvider} from '@tanstack/react-query';
  import ImageViewer from './src/components/ImageViewer';
  import {AIPanelProvider} from './src/components/AIPanel/AIPanelContext';
  const photos = [1, 2].map(id => ({
    id, roll_id: 5, caption: 'Test ' + id, filename: '/uploads/' + id + '.png', original_rel_path: id + '.png'
  }));
  createRoot(document.getElementById('root')).render(
    <QueryClientProvider client={new QueryClient()}><AIPanelProvider>
      <ImageViewer images={photos} index={0} onClose={() => {}}/>
    </AIPanelProvider></QueryClientProvider>);
`;

async function exercise(cpu, baseline) {
  const timer = ms => new Promise(resolve => setTimeout(resolve, ms));
  const until = async (test, label) => {
    for (let i = 0; i < 500; i++) {
      if (test()) return;
      await timer(10);
    }
    throw Error(label + ': ' + document.body.innerText.slice(0, 350));
  };
  const button = label => [...document.querySelectorAll('button')].find(el => el.textContent.trim() === label);
  const canvas = () => document.querySelector('canvas');
  const control = label => [...document.querySelectorAll('.control-group')].find(el => el.querySelector('label')?.textContent === label)?.querySelector('input');
  const histSelector = 'svg path[stroke-width="0.8"]';
  const digest = async data => {
    const bytes = await crypto.subtle.digest('SHA-256', data);
    return [...new Uint8Array(bytes)].map(v => v.toString(16).padStart(2, '0')).join('');
  };
  async function signature() {
    const frame = canvas();
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const rgba = frame.getContext('2d').getImageData(0, 0, frame.width, frame.height).data;
    const histogram = document.querySelector(histSelector)?.getAttribute('d');
    if (!histogram) throw Error('missing tone curve histogram');
    return [await digest(rgba), await digest(new TextEncoder().encode(histogram))];
  }
  const metrics = { sizing: { display: 0, scratch: 0, processing: 0 }, draws: 0, histReads: 0 };
  const proto = HTMLCanvasElement.prototype;
  for (const property of ['width', 'height']) {
    const original = Object.getOwnPropertyDescriptor(proto, property);
    Object.defineProperty(proto, property, { ...original, set(value) {
      if (value === this[property]) {
        const kind = this === canvas() ? 'display' : this.width === 256 && this.height === 256 ? 'scratch' : 'processing';
        metrics.sizing[kind]++;
      }
      original.set.call(this, value);
    } });
  }
  const proto2d = CanvasRenderingContext2D.prototype;
  const originalDraw = proto2d.drawImage;
  let sampledRegion;
  proto2d.drawImage = function (...args) {
    const result = originalDraw.apply(this, args);
    if (this.canvas === canvas()) metrics.draws++;
    if (this.canvas.width === 256 && this.canvas.height === 256 && args.length === 9) sampledRegion = args.slice(1, 5);
    return result;
  };
  const originalRead = proto2d.getImageData;
  proto2d.getImageData = function (...args) {
    if (this.canvas.width === 256 && this.canvas.height === 256) metrics.histReads++;
    return originalRead.apply(this, args);
  };
  if (cpu) {
    const getContext = proto.getContext;
    proto.getContext = function (name, ...args) {
      return /webgl/.test(name) ? null : getContext.call(this, name, ...args);
    };
  }
  const nativeSetValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
  const setRange = (label, value) => {
    const input = control(label);
    nativeSetValue.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  };
  const paintRange = async (label, value) => {
    const previous = metrics.draws;
    setRange(label, value);
    await until(() => metrics.draws > previous, 'painting ' + label + ' ' + value);
  };
  const open = async () => {
    await until(() => !!button('Film Lab'), 'image viewer');
    button('Film Lab').click();
    await until(() => canvas()?.width === 1200 && control('EXPOSURE') && metrics.histReads, 'decoded preview');
    await timer(150);
  };
  const close = () => button('×').click();
  const switchPhoto = key => document.body.dispatchEvent(new KeyboardEvent('keydown', {key, ctrlKey:true, bubbles:true}));
  const sequence = cpu ? [4, 13, 28, 35] : Array.from({ length: 24 }, (_, i) => i + 12);
  await open();
  const original = await signature();
  metrics.sizing = { display: 0, scratch: 0, processing: 0 };
  metrics.draws = 0;
  metrics.histReads = 0;
  const start = performance.now();
  control('EXPOSURE').dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
  for (const value of sequence) await paintRange('EXPOSURE', value);
  window.dispatchEvent(new MouseEvent('mouseup'));
  const samples = JSON.parse(JSON.stringify(metrics));
  const elapsedMs = Math.round(performance.now() - start);
  const edited = await signature();
  if (edited[0] === original[0] || edited[1] === original[1]) throw Error('exposure did not change preview and histogram');
  button('↻ Rotate Right').click();
  await until(() => canvas().width === 800 && canvas().height === 1200, 'resized output');
  button('Undo').click();
  await until(() => canvas().width === 1200 && canvas().height === 800, 'restored output');
  const restored = await signature();
  const undoMatches = { pixels: restored[0] === edited[0], histogram: restored[1] === edited[1] };
  if (!baseline && (!undoMatches.pixels || !undoMatches.histogram)) throw Error('rotate/undo ' + JSON.stringify(undoMatches));
  switchPhoto('ArrowDown');
  await until(() => document.querySelector('[title="展开照片列表"] span')?.textContent === '2/2', 'photo 2');
  const isSecond = () => {
    const frame = canvas();
    if (frame?.width !== 1200) return false;
    const p = frame.getContext('2d').getImageData(30, 30, 1, 1).data;
    return p[1] > 150 && p[0] < 60;
  };
  await until(isSecond, 'same-size second source pixels');
  switchPhoto('ArrowUp');
  await until(() => canvas()?.width === 1200 && !isSecond(), 'return to first source');
  const beforeClose = await signature();
  const switchMatches = { pixels: beforeClose[0] === edited[0], histogram: beforeClose[1] === edited[1] };
  if (!baseline && (!switchMatches.pixels || !switchMatches.histogram)) throw Error('switch ' + JSON.stringify(switchMatches));
  setRange('EXPOSURE', 1);
  close();
  await open();
  await paintRange('EXPOSURE', sequence.at(-1));
  const direct = await signature();
  if (!baseline) {
    const beforeCrop = metrics.draws;
    button('CROP').click();
    await until(() => metrics.draws > beforeCrop && button('DONE'), 'crop preview');
    const aspect = [...document.querySelectorAll('select')].find(el => [...el.options].some(option => option.value === '1:1'));
    const settled = metrics.draws;
    aspect.value = '1:1';
    aspect.dispatchEvent(new Event('change', { bubbles: true }));
    await until(() => sampledRegion?.[2] >= 799 && sampledRegion[2] <= 801 && sampledRegion[3] === 800, 'histogram samples square crop');
    if (metrics.draws !== settled) throw Error('crop selection reprocessed full preview');
  }
  if (cpu && !baseline) {
    const previous = proto2d.putImageData;
    let partialWrites = 0;
    proto2d.putImageData = function (...args) {
      const result = previous.apply(this, args);
      if (++partialWrites === 1) queueMicrotask(close);
      return result;
    };
    setRange('EXPOSURE', 20);
    await until(() => !!button('Film Lab'), 'exit during first CPU block');
    await timer(150);
    if (partialWrites !== 1) throw Error('CPU continued to process rows after exit: ' + partialWrites);
  } else close();
  await until(() => !!button('Film Lab'), 'exit editor');
  if (direct.join() !== edited.join()) throw Error('direct vs drag pixels/histogram mismatch');
  return { backend: cpu ? 'CPU' : 'SwiftShader WebGL', steps: sequence.length, ...samples, elapsedMs, undoMatches, switchMatches, pixels: edited[0], histogram: edited[1] };
}

async function run() {
  const width = 1200, height = 800;
  const raw = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const i = (y * width + x) * 3;
    raw[i] = Math.floor(x / 6);
    raw[i+1] = 25 + Math.floor(y / 5);
    raw[i+2] = Math.floor((x + y) / 9);
  }
  const first = await sharp(raw, { raw: { width, height, channels: 3 } }).png().toBuffer();
  const whiteBalance = process.argv.includes('--white-balance');
  const second = whiteBalance
    ? await sharp(Buffer.from('<svg width="600" height="200"><rect width="200" height="200" fill="black"/><rect x="200" width="200" height="200" fill="white"/><rect x="400" width="200" height="200" fill="gray"/></svg>')).png().toBuffer()
    : await sharp({ create: { width, height, channels: 3, background: '#16b822' } }).png().toBuffer();
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost').pathname;
    if (url === '/') { res.setHeader('Content-Type', 'text/html'); return res.end('<!doctype html><div id="root"></div>'); }
    if (url.startsWith('/uploads/')) { res.setHeader('Content-Type', 'image/png'); return res.end(url.endsWith('1.png') ? first : second); }
    res.setHeader('Content-Type', 'application/json');
    res.end(url === '/api/rolls/5/photos' ? '[{"id":1},{"id":2}]' : '[]');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const win = new BrowserWindow({ show: true, width: 1024, height: 750, webPreferences: { backgroundThrottling: false } });
  try {
    const script = await bundle(origin, entry);
    for (const cpu of [false, true]) {
      await win.loadURL(origin);
      await win.webContents.executeJavaScript(script);
      if (whiteBalance) {
        const check = require('./fixtures/filmlab-wb-input.cjs');
        const result = await win.webContents.executeJavaScript(`(${check})(${cpu})`);
        console.log(cpu ? 'CPU' : 'WebGL', JSON.stringify(result));
        if (!process.argv.includes('--baseline')) {
          for (const { reference, contrast, monochrome } of [result.manual, result.auto]) {
            assert.notDeepEqual(reference, [0, 0]);
            assert.deepEqual(contrast, [reference, reference]);
            assert.deepEqual(monochrome, reference);
          }
          assert.deepEqual(result.black, [38, -22]);
          assert.deepEqual(result.white, [38, -22]);
          assert.deepEqual(result.gray, [0, 0]);
          assert.ok(Math.max(...result.pickedRGB) - Math.min(...result.pickedRGB) <= 2);
        }
        continue;
      }
      const result = await win.webContents.executeJavaScript(`(${exercise})(${cpu},${process.argv.includes('--baseline')}).catch(e=>({error:e.stack}))`);
      assert.ok(!result.error, result.error);
      assert.equal(result.draws, result.steps);
      assert.equal(result.histReads, result.steps);
      console.log(JSON.stringify(result));
      if (!process.argv.includes('--baseline')) assert.deepEqual(result.sizing, {display:0,scratch:0,processing:0});
    }
  } finally {
    win.destroy();
    server.closeAllConnections();
    server.close();
  }
}
app.whenReady().then(run).then(() => app.quit()).catch(error => { console.error(error); app.exit(1); });
