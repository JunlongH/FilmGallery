// electron tests/batch-render-hybrid-smoke.cjs
const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const sharp = require('../server/node_modules/sharp');
const { bundle } = require('./fixtures/bundle-source-renderer.cjs');
app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'fg-batch-editor-')));

const entry = `
  import React from 'react';
  import { createRoot } from 'react-dom/client';
  import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
  import BatchRenderModal from './src/components/BatchExport/BatchRenderModal';
  import { getLocalJobSnapshot, saveLocalJobSnapshot, saveLocalJobRecipe } from './src/services/backgroundJobs';
  const photos = [{id: 7}];
  window.snapshot = () => getLocalJobSnapshot('batch-render-local', 2);
  window.mount = async (destination) => {
    if (destination === 'interrupted') {
      const recipeKey = await saveLocalJobRecipe({ params: { exposure: 0 } });
      saveLocalJobSnapshot('batch-render-local', 2, { photoIds: [6, 7, 8],
        items: [{photoId:6,status:'completed'}, {photoId:'7',status:'failed'}], inFlightPhotoIds:[7],
        outputMode:'nas', outputDir:'exports', nasExportId:'resume-test', format:'jpeg', quality:67,
        scope:'selected', paramsSourceObj:{type:'custom'}, recipeKey, status:'processing' });
    } else if (destination !== 'library' && destination !== 'reopen') {
      const recipeKey = await saveLocalJobRecipe({ params: { exposure: 0 } });
      saveLocalJobSnapshot('batch-render-local', 2, { photoIds: [7], items: [], inFlightPhotoIds: [],
        outputMode: destination, outputDir: destination === 'nas' ? 'exports' : 'selected-folder',
        format: 'jpeg', quality: 67, scope: 'selected', paramsSourceObj: {type:'custom'}, recipeKey, status: 'partial' });
    }
    createRoot(document.getElementById('root')).render(<QueryClientProvider client={new QueryClient()}>
      <BatchRenderModal isOpen rollId={2} selectedPhotos={photos} allPhotos={photos} onClose={()=>{}} />
    </QueryClientProvider>);
  };
`;

async function exercise(destination) {
  const wait = async fn => {
    for (let i = 0; i < 240; i++) {
      const value = fn();
      if (value) return value;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error(JSON.stringify({ alerts: window.alerts, snapshot: window.snapshot(), text: document.body.innerText }));
  };
  window.alerts = [];
  window.alert = msg => window.alerts.push(msg);
  const written = [], choices = ['wrong-folder', 'selected-folder'];
  window.__electron.selectDirectory = async () => choices.shift();
  window.__electron.filmlabWriteExport = async payload => {
    written.push({ filename: payload.filename, directory: payload.outputDir, bytes: Array.from(new Uint8Array(payload.bytes)) });
    return { ok: true, filePath: payload.outputDir + '/' + payload.filename };
  };
  await window.mount(destination);
  const start = () => [...document.querySelectorAll('button')].find(el =>
    destination === 'library' ? el.textContent === '开始渲染' : el.textContent.includes('继续 1 张'));
  await wait(() => document.querySelector('option[value="5"]') && start());
  start().click();
  if (destination === 'download') {
    await wait(() => window.alerts.length);
    if (!window.alerts[0].includes('selected-folder') || written.length) throw new Error('incorrect directory accepted');
    await wait(() => start() && !start().disabled);
    start().click();
  }
  await wait(() => window.snapshot()?.status === 'completed');
  return { written, items: window.snapshot().items };
}

async function run() {
  const image = await sharp({ create: { width: 42, height: 26, channels: 3, background: '#9e6030' } }).jpeg().toBuffer();
  const posts = [];
  let sourceReads = 0, mode = 'nas', holdReceipt = false;
  let markStored;
  const stored = new Promise(resolve => { markStored = resolve; });
  const receipts = new Set(['resume-test-7']);
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const json = data => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(data)); };
    if (req.url === '/') {
      res.setHeader('content-type', 'text/html; charset=utf-8');
      return res.end('<meta charset=utf-8><div id=root></div>');
    }
    if (url.pathname === '/api/discover') return json({ mode, capabilities: { compute: mode === 'standalone' } });
    if (url.pathname === '/api/presets') return json({ presets: [{ id: 5, name: 'Fixture', params: {} }] });
    if (['/api/photos/single/7', '/api/photos/single/8'].includes(url.pathname)) return json({ original_rel_path: 'scan.jpg' });
    if (url.pathname === '/uploads/scan.jpg') { sourceReads++; res.setHeader('content-type','image/jpeg'); return res.end(image); }
    if (url.pathname === '/api/export-storage/status') return json({ ok: true, found: receipts.has(url.searchParams.get('id')) });
    if (req.method === 'POST') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      posts.push({ path: url.pathname, body: Buffer.concat(chunks), directory: url.searchParams.get('directory') });
      if (holdReceipt && url.searchParams.get('id') === 'resume-test-8') {
        receipts.add('resume-test-8');
        markStored();
        return;
      }
      return json({ ok: true, filePath: 'exports/filmlab_7.jpg' });
    }
    res.writeHead(404); res.end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const origin = 'http://127.0.0.1:' + server.address().port;
    const script = await bundle(origin, entry);
    for (const destination of ['library', 'nas', 'download']) {
      posts.length = 0; sourceReads = 0;
      mode = destination === 'library' ? 'nas' : 'standalone';
      const win = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true, backgroundThrottling: false } });
      try {
        await win.loadURL(origin);
        await win.webContents.executeJavaScript(`window.__electron={API_BASE:location.origin,serverMode:${JSON.stringify(mode === 'nas' ? 'remote' : 'hybrid')}};localStorage.setItem('__fg_auth_token:'+encodeURIComponent(location.origin),'session');`);
        await win.webContents.executeJavaScript(script);
        const result = await win.webContents.executeJavaScript(`(${exercise})(${JSON.stringify(destination)})`);
        assert.equal(result.items[0].status, 'completed');
        assert.equal(sourceReads, 1);
        if (destination === 'library') {
          assert.deepEqual(posts.map(p => p.path), ['/api/photos/7/ingest-positive']);
          assert.ok(posts[0].body.includes(Buffer.from([255, 216, 255])));
        } else {
          let data;
          if (destination === 'nas') {
            assert.deepEqual(posts.map(p => p.path), ['/api/export-storage']);
            assert.equal(posts[0].directory, 'exports');
            data = posts[0].body;
          } else {
            assert.equal(posts.length, 0);
            assert.equal(result.written.length, 1);
            assert.equal(result.written[0].directory, 'selected-folder');
            data = Buffer.from(result.written[0].bytes);
          }
          const { format, width, height } = await sharp(data).metadata();
          assert.deepEqual([format, width, height], ['jpeg', 42, 26]);
        }
        console.log('PASS batch', destination, 'single source read, exact destination');
      } finally { win.destroy(); }
    }
    holdReceipt = true;
    posts.length = 0;
    sourceReads = 0;
    const win = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true, backgroundThrottling: false } });
    const inPage = code => win.webContents.executeJavaScript(code);
    async function mount(scenario) {
      await win.loadURL(origin);
      await inPage(`window.__electron={API_BASE:location.origin,serverMode:'hybrid'};localStorage.setItem('__fg_auth_token:'+encodeURIComponent(location.origin),'session');window.alert=()=>{};void 0;`);
      await inPage(script);
      await inPage(`window.mount(${JSON.stringify(scenario)})`);
    }
    async function until(expression) {
      for (let attempt = 0; attempt < 120; attempt++) {
        if (await inPage(expression)) return;
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      throw new Error('Waiting for ' + expression + '\n' + await inPage('document.body.innerText'));
    }
    async function click(label) {
      const button = `[...document.querySelectorAll('button')].find(b => b.textContent.trim() === ${JSON.stringify(label)} && !b.disabled)`;
      await until(`Boolean(${button})`);
      await inPage(`${button}.click()`);
    }
    try {
      await mount('interrupted');
      await until("document.body.innerText.includes('确认重试 1 张结果不确定照片')");
      await click('继续 1 张未处理照片');
      await until("document.body.innerText.includes('Photo #8')");
      await Promise.race([stored, new Promise((_, reject) => {
        const timeout = setTimeout(() => reject(new Error('NAS receipt not stored')), 6000);
        timeout.unref();
      })]);
      await click('取消');
      await until("window.snapshot()?.status === 'partial' && document.body.innerText.includes('部分项目未完成')");
      assert.equal(await inPage("document.body.innerText.includes('仅重试失败项')"), false);
      await mount('reopen');
      await click('确认重试 2 张结果不确定照片');
      await until("window.snapshot()?.status === 'completed'");
      assert.deepEqual(await inPage("window.snapshot().items.map(x => String(x.photoId)).sort()"), ['6','7','8']);
      assert.equal(sourceReads, 1);
      assert.equal(posts.length, 1);
      console.log('PASS cancel after NAS commit, reopen, reconcile two uncertain items without re-render or duplicate write');
    } finally { win.destroy(); }
  } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
}

app.on('window-all-closed', () => {});
app.whenReady().then(run).then(() => app.exit(0), err => { console.error(err); app.exit(1); });
