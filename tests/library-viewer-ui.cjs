// Run with npx electron tests/library-viewer-ui.cjs.
const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { once } = require('node:events');
const { bundle } = require('./fixtures/bundle-source-renderer.cjs');
const os = require('node:os');
const { spawn } = require('node:child_process');
const sharp = require('../server/node_modules/sharp');
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'filmgallery-viewer-'));
app.setPath('userData', profile);
app.on('will-quit', () => {
  const helper = spawn('node', [path.join(__dirname, 'fixtures/cleanup-electron-profile.cjs'), String(process.pid), profile],
    { detached: true, stdio: 'ignore', windowsHide: true });
  helper.on('error', error => console.error('Profile cleanup failed:', error.message));
  helper.unref();
});
const entry = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { HeroUIProvider } from './src/providers/HeroUIProvider';
import { AIPanelProvider } from './src/components/AIPanel/AIPanelContext';
import LibraryView from './src/components/digital/LibraryView';
const q = new QueryClient({ defaultOptions: { queries: { retry: false } } });
window.q = q;
createRoot(document.getElementById('root')).render(
  <QueryClientProvider client={q}>
    <MemoryRouter><HeroUIProvider><AIPanelProvider>
      <LibraryView />
    </AIPanelProvider></HeroUIProvider></MemoryRouter>
  </QueryClientProvider>
);
`;
function installGestureProbe() {
  const canvas = document.querySelector('.iv-canvas');
  const image = document.querySelector('.iv-image');
  const frame = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
  function point(u, v) {
    const rect = image.getBoundingClientRect();
    return { x: rect.left + rect.width * u, y: rect.top + rect.height * v };
  }
  function matrix() {
    image.getAnimations().forEach(animation => animation.finish());
    const { a, e, f } = new DOMMatrixReadOnly(getComputedStyle(image).transform);
    return { scale: a, x: e, y: f };
  }
  async function button(label) {
    [...document.querySelectorAll('.iv-controls button')].find(b => b.textContent === label).click();
    await frame();
    await pause(170);
  }
  async function wheel(count, delta, anchor, deltaMode = 0) {
    for (let i = 0; i < count; i++) {
      canvas.dispatchEvent(new WheelEvent('wheel', {
        bubbles: true, cancelable: true, deltaY: delta, deltaMode,
        clientX: anchor.x, clientY: anchor.y
      }));
      await pause(5);
    }
    await frame();
    await pause(170);
    return matrix();
  }
  function committedProps(selector) {
    const node = document.querySelector(selector);
    if (!node) return null;
    const key = Object.keys(node).find(key => key.startsWith('__reactProps'));
    if (!key) throw Error('React host props missing for ' + selector);
    return node[key];
  }
  const samples = new Map();
  function startSampling(selectors) {
    samples.clear();
    for (const selector of selectors) samples.set(selector, { props: committedProps(selector), count: 0 });
  }
  function sample() {
    for (const [selector, sample] of samples) {
      const props = committedProps(selector);
      if (props !== sample.props) sample.count++;
      sample.props = props;
    }
  }
  function directDrag(phase, x) {
    for (const prefix of ['pointer', 'mouse']) {
      const EventClass = prefix === 'mouse' ? MouseEvent : PointerEvent;
      canvas.dispatchEvent(new EventClass(prefix + phase, {
        bubbles: true, clientX: x, clientY: 210, buttons: phase === 'up' ? 0 : 1, pointerId: 7
      }));
    }
  }
  async function sidebarDrag() {
    if (!committedProps('.fg-sidepanel')) throw Error('Details sidebar missing');
    startSampling(['.fg-sidepanel']);
    directDrag('down', 200);
    for (let step = 1; step <= 40; step++) {
      directDrag('move', 200 + step);
      await frame();
      sample();
    }
    directDrag('up', 240);
    return samples.get('.fg-sidepanel').count;
  }
  window.probe = {
    frame, point, matrix, button, wheel, startSampling, sample, sidebarDrag,
    counts: () => [...samples.values()].map(sample => sample.count),
  };
}
async function measureGestures(js, input) {
  await js(`(${installGestureProbe})()`);
  await js('probe.frame()');
  const wheel = async (count, delta, u, v) => {
    const { anchor, relativeX, relativeY } = await js(`(() => {
      const raw = probe.point(${u}, ${v});
      const anchor = { x: Math.round(raw.x), y: Math.round(raw.y) };
      const r = document.querySelector('.iv-image').getBoundingClientRect();
      return { anchor, relativeX: (anchor.x - r.left) / r.width, relativeY: (anchor.y - r.top) / r.height };
    })()`);
    const transform = await js(`probe.wheel(${count}, ${delta}, ${JSON.stringify(anchor)})`);
    const final = await js(`probe.point(${relativeX}, ${relativeY})`);
    await js("probe.button('Reset')");
    return { ...transform, drift: Math.hypot(anchor.x - final.x, anchor.y - final.y) };
  };
  const mouse = await wheel(1, -120, 0.5, 0.9);
  const trackpad = await wheel(24, -5, 0.5, 0.9);
  const letterboxMouse = await wheel(1, -400, 0.7, 0.25);
  const letterboxTrackpad = await wheel(40, -10, 0.7, 0.25);
  await js("probe.button('+')");
  await js(`probe.startSampling(['.iv-overlay', '.iv-controls [title="Edit Meta"]'])`);
  await input('mousePressed', { x: 400, y: 300, button: 'left', buttons: 1, clickCount: 1 });
  for (let step = 1; step <= 40; step++) {
    await input('mouseMoved', { x: 400 + step, y: 300 + Math.min(step, 20), buttons: 1 });
    await js('probe.frame()');
    await js('probe.sample()');
  }
  await input('mouseReleased', { x: 440, y: 320, button: 'left', buttons: 0, clickCount: 1 });
  const hostUpdates = await js('probe.counts()');
  const pan = await js('probe.matrix()');
  await js("probe.button('Edit Meta')");
  await js('new Promise(r=>setTimeout(r,600))');
  const sidebarUpdates = await js('probe.sidebarDrag()');
  await js(`document.querySelector('.fg-sidepanel-close').click()`);
  await js('new Promise(r=>setTimeout(r,250))');
  await js("probe.button('Reset')");
  return { mouse, trackpad, letterboxMouse, letterboxTrackpad, hostUpdates, pan, sidebarUpdates };
}
async function verifyBoundsAndFocus(js, input, win, wait) {
  const key = (selector, key) => js(`document.querySelector(${JSON.stringify(selector)}).dispatchEvent(
    new KeyboardEvent('keydown', { key: ${JSON.stringify(key)}, bubbles: true, cancelable: true }))`);
  const checkFit = () => js(`(() => {
    const photo = document.querySelector('.iv-image').getBoundingClientRect();
    const canvas = document.querySelector('.iv-canvas').getBoundingClientRect();
    return photo.left >= canvas.left - 1 && photo.right <= canvas.right + 1 &&
      photo.top >= canvas.top - 1 && photo.bottom <= canvas.bottom + 1 &&
      (Math.abs(photo.width - canvas.width) < 1 || Math.abs(photo.height - canvas.height) < 1);
  })()`);
  const [width, height] = win.getSize();
  win.setSize(640, 720);
  await js('probe.frame()');
  assert.ok(await checkFit(), 'fit after window resize');
  await js("probe.button('Edit Meta')");
  await wait("!!document.querySelector('.fg-sidepanel input')");
  await js('probe.frame()');
  assert.ok(await checkFit(), 'fit after opening details');
  assert.ok(await js(`document.querySelector('.iv-canvas').getBoundingClientRect().right <=
    document.querySelector('.fg-sidepanel').getBoundingClientRect().left + 1`));
  await key('.fg-sidepanel input', 'ArrowRight');
  assert.equal(await js("document.querySelector('.iv-title').textContent"), 'photo-1');
  await js("document.querySelector('.fg-sidepanel-close').click()");
  await wait("!document.querySelector('.fg-sidepanel')");
  win.setSize(width, height);
  await js('probe.frame()');
  await js("probe.button('+')");
  await js("probe.button('+')");
  await input('mousePressed', { x: 350, y: 250, button: 'left', buttons: 1, clickCount: 1 });
  await input('mouseMoved', { x: 740, y: 470, buttons: 1 });
  await js('probe.frame()');
  const edge = await js('probe.matrix()');
  assert.ok(edge.x > 0 && edge.x < 390 && edge.y > 0 && edge.y < 220, 'pan clamped: ' + JSON.stringify(edge));
  await input('mouseMoved', { x: 720, y: 455, buttons: 1 });
  await js('probe.frame()');
  const reverse = await js('probe.matrix()');
  assert.ok(Math.abs(edge.x - reverse.x - 20) < 0.5 && Math.abs(edge.y - reverse.y - 15) < 0.5, 'reverse immediately at boundary');
  await input('mouseReleased', { x: 1480, y: 1085, button: 'left', buttons: 0, clickCount: 1 });
  await input('mouseMoved', { x: 370, y: 220, buttons: 0 });
  await js('probe.frame()');
  assert.deepEqual(await js('probe.matrix()'), reverse, 'release outside stops drag');
  await js("probe.button('Reset')");
}
async function main() {
  const jpeg = await sharp({ create: { width: 4800, height: 3200, channels: 3, background: '#44688a' } }).jpeg().toBuffer();
  const makeRows = count => Array.from({
    length: count
  }, (_, i) => ({
    id: i + 1,
    caption: `photo-${i + 1}`,
    filename: `photo-${i + 1}.jpg`,
    source_type: 'digital',
    effective_date_taken: '2024-01-01',
    positive_rel_path: `photo-${i + 1}.jpg`
  }));
  let rows = makeRows(35);
  let pageLimit = 20;
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://localhost');
    res.setHeader('content-type', 'application/json');
    if (u.pathname === '/') {
      res.setHeader('content-type', 'text/html');
      return res.end('<div id="root"></div>');
    }
    if (u.pathname.startsWith('/uploads/')) {
      res.setHeader('content-type', 'image/jpeg');
      return res.end(jpeg);
    }
    if (req.method === 'DELETE' && u.pathname.startsWith('/api/photos/')) {
      const id = Number(u.pathname.split('/').pop());
      rows = rows.filter(photo => photo.id !== id);
      return res.end(JSON.stringify({ ok: true }));
    }
    const page = Number(u.searchParams.get('page') || 1);
    if (u.pathname === '/api/photos') return res.end(JSON.stringify({
      data: rows.slice((page - 1) * pageLimit, page * pageLimit),
      total: rows.length,
      hasMore: page * pageLimit < rows.length
    }));
    if (u.pathname === '/api/photos/facets') return res.end(JSON.stringify({
      years: [],
      cameras: [],
      lenses: []
    }));
    return res.end('[]');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  let win;
  try {
    const script = await bundle(origin, entry);
    win = new BrowserWindow({
      show: true,
      width: 800,
      height: 600,
      webPreferences: {
        contextIsolation: true,
        sandbox: true,
        backgroundThrottling: false
      }
    });
    await win.loadURL(origin);
    await win.webContents.insertCSS(fs.readFileSync(path.join(__dirname, '../client/src/styles.css'), 'utf8'));
    await win.webContents.insertCSS(fs.readFileSync(path.join(__dirname, '../client/src/styles/sidebar.css'), 'utf8'));
    await win.webContents.executeJavaScript(script);
    const js = s => win.webContents.executeJavaScript(s);
    const wait = async s => {
      for (let i = 0; i < 200; i++) {
        if (await js(s)) return;
        await new Promise(r => setTimeout(r, 50));
      }
      throw Error('Timed out: ' + s + '\n' + (await js('document.body.innerText')));
    };
    await wait('document.querySelectorAll(".photo-item").length === 20');
    await js(`[...document.querySelectorAll('button')].find(button => button.textContent.trim() === 'Load more').click()`);
    await wait('document.querySelectorAll(".photo-item").length === 35');
    const open = async n => {
      await js(`[...document.querySelectorAll('.photo-item')].find(item => item.querySelector('.photo-caption-overlay')?.textContent === 'photo-${n}').click()`);
      await wait(`document.querySelector('.iv-title')?.textContent === 'photo-${n}'`);
    };
    const close = async () => {
      await js(`document.querySelector('.iv-close').click()`);
      await wait(`!document.querySelector('.iv-overlay')`);
    };
    const active = () => js(`document.activeElement?.querySelector('.photo-caption-overlay')?.textContent`);
    await js(`window.scrollTo(0, window.scrollY + document.querySelector('.photo-item').getBoundingClientRect().bottom - 20)`);
    const originalScroll = await js('window.scrollY');
    await open(1);
    await wait("document.querySelector('.iv-image')?.naturalWidth === 4800");
    await win.webContents.debugger.attach('1.3');
    const input = (type, params) => win.webContents.debugger.sendCommand('Input.dispatchMouseEvent', { type, ...params });
    const gestures = await measureGestures(js, input);
    console.log('viewer gestures ' + JSON.stringify(gestures));
    if (process.argv.includes('--baseline')) return;
    assert.ok(gestures.mouse.scale > 1);
    assert.equal(gestures.mouse.scale, gestures.trackpad.scale);
    for (const result of [gestures.mouse, gestures.trackpad, gestures.letterboxMouse, gestures.letterboxTrackpad]) {
      assert.ok(result.drift < 1, 'anchored wheel drift: ' + result.drift);
    }
    assert.deepEqual(gestures.hostUpdates, [0, 0]);
    assert.equal(gestures.sidebarUpdates, 0);
    assert.ok(gestures.pan.y > 19);
    await verifyBoundsAndFocus(js, input, win, wait);
    await close();
    await wait(`document.activeElement?.querySelector('.photo-caption-overlay')?.textContent === 'photo-1'`);
    assert.equal(await active(), 'photo-1');
    assert.ok(Math.abs(await js('window.scrollY') - originalScroll) <= 1, 'same list position after resizing');
    await open(1);
    for (let i = 0; i < 25; i++) await js(`window.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowRight',bubbles:true}))`);
    await wait(`document.querySelector('.iv-title')?.textContent === 'photo-26'`);
    await close();
    await wait(`document.activeElement?.querySelector('.photo-caption-overlay')?.textContent === 'photo-26'`);
    assert.equal(await active(), 'photo-26');
    assert.equal(await js(`(()=>{let r=document.activeElement.getBoundingClientRect();return r.bottom>0&&r.top<innerHeight})()`), true);
    await open(26);
    await wait("document.querySelector('.iv-image')?.naturalWidth === 4800");
    await js(`[...document.querySelectorAll('.iv-controls button')].find(b=>b.textContent==='+').click()`);
    await js(`[...document.querySelectorAll('.iv-controls button')].find(b=>b.textContent==='+').click()`);
    await wait(`document.querySelector('.iv-image')?.style.transform.includes('scale(1.5)')`);
    await input('mousePressed', { x: 300, y: 200, button: 'left', buttons: 1, clickCount: 1 });
    await input('mouseMoved', { x: 320, y: 230, buttons: 1 });
    await input('mouseReleased', { x: 320, y: 230, button: 'left', buttons: 0, clickCount: 1 });
    await wait(`document.querySelector('.iv-image')?.style.transform.includes('translate(20px, 30px)')`);
    await js(`window.q.setQueriesData({queryKey:['library-photos']}, old=>({...old,data:[...old.data].reverse()}))`);
    await wait(`document.querySelectorAll('.photo-item .photo-caption-overlay')[20]?.textContent === 'photo-35'`);
    await wait(`document.querySelector('.iv-title')?.textContent === 'photo-26'`);
    assert.match(await js(`document.querySelector('.iv-image').style.transform`), /scale\(1\.5\)/);
    assert.match(await js(`document.querySelector('.iv-image').style.transform`), /translate\(20px, 30px\)/);
    await js(`window.q.setQueriesData({queryKey:['library-photos']}, old=>({...old,data:old.data.filter(p=>p.id!==26)}))`);
    await wait(`document.querySelector('.iv-title')?.textContent !== 'photo-26'`);
    await close();
    await open(1);
    await js(`document.querySelector('[title="删除照片 (Delete)"]').click()`);
    await wait(`document.body.innerText.includes('将从图库中移除该照片')`);
    await js(`[...document.querySelectorAll('button')].find(button => button.textContent.trim() === 'OK').click()`);
    await wait(`![...document.querySelectorAll('.photo-caption-overlay')].some(node => node.textContent === 'photo-1')`);
    await close();
    // Exercise the real offset boundary: deleting from page 1 shifts the
    // sole page-2 photo into page 1 while page 2 refetches as empty.
    rows = makeRows(101);
    pageLimit = 100;
    await win.reload();
    await win.webContents.insertCSS(fs.readFileSync(path.join(__dirname, '../client/src/styles.css'), 'utf8'));
    await win.webContents.executeJavaScript(script);
    await wait('document.querySelectorAll(".photo-item").length === 100');
    await js(`[...document.querySelectorAll('button')].find(button => button.textContent.trim() === 'Load more').click()`);
    await wait('document.querySelectorAll(".photo-item").length === 101');
    await open(5);
    await js(`document.querySelector('[title="删除照片 (Delete)"]').click()`);
    await wait(`document.body.innerText.includes('将从图库中移除该照片')`);
    await js(`[...document.querySelectorAll('button')].find(button => button.textContent.trim() === 'OK').click()`);
    await wait(`document.querySelectorAll('.photo-item').length === 100 && window.q.getQueriesData({queryKey:['library-photos']}).some(([,value]) => value?.total === 100 && value.data.length === 0)`);
    const captions = await js(`[...document.querySelectorAll('.photo-caption-overlay')].map(node => node.textContent)`);
    assert.equal(new Set(captions).size, 100);
    assert.deepEqual(captions, Array.from({ length: 101 }, (_, i) => `photo-${i + 1}`).filter(name => name !== 'photo-5'));
    assert.ok(await js(`!!document.querySelector('.iv-overlay')`));
    console.log('library viewer UI regression passed');
  } finally {
    win?.destroy();
    server.close();
  }
}
app.whenReady().then(main).then(() => app.quit()).catch(e => {
  console.error(e);
  app.exit(1);
});
