// Run with `electron tests/recently-deleted-smoke.cjs`.
const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const { bundle } = require('./fixtures/bundle-source-renderer.cjs');
app.disableHardwareAcceleration();

const entry = `
  import React from 'react';
  import { createRoot } from 'react-dom/client';
  import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
  import { MemoryRouter } from 'react-router-dom';
  import { HeroUIProvider } from './src/providers/HeroUIProvider';
  import RecentlyDeleted from './src/components/RecentlyDeleted';
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const root = createRoot(document.getElementById('root'));
  window.showMode = mode => root.render(<QueryClientProvider client={queryClient}><MemoryRouter><HeroUIProvider><RecentlyDeleted key={mode} mode={mode}/></HeroUIProvider></MemoryRouter></QueryClientProvider>);
  window.showMode('film');
`;

async function main() {
  const requests = [];
  const writes = [];
  const deleted = new Set([1, 2, 3, 4]);
  let reads = 0;
  const photo = id => ({ id, filename: `photo-${id}.jpg`, deleted_at: deleted.has(id) ? '2026-01-01' : null });
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const json = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (url.pathname === '/') return res.end('<!doctype html><div id="root"></div>');
    if (url.pathname === '/api/photos') {
      requests.push(Object.fromEntries(url.searchParams));
      if (++reads === 1) return json(503, { error: 'Read failed' });
      const page = Number(url.searchParams.get('page'));
      const ids = url.searchParams.get('mode') === 'digital' ? [4, 99] : page === 1 ? [1, 2, 99] : [3];
      return json(200, { data: ids.map(photo), page, total: 3, pageSize: 48, hasMore: page === 1 && url.searchParams.get('mode') === 'film' });
    }
    if (url.pathname === '/api/photos/restore-batch') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const ids = JSON.parse(Buffer.concat(chunks)).photo_ids;
      writes.push(ids);
      if (writes.length === 1) return json(503, { error: 'Write failed' });
      if (writes.length === 2) { deleted.delete(1); return json(200, { ok: true, restored_ids: [1], already_active_ids: [], unavailable_ids: [2] }); }
      ids.forEach(id => deleted.delete(id));
      return json(200, { ok: true, restored_ids: ids, already_active_ids: [], unavailable_ids: [] });
    }
    json(404, {});
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  let win;
  try {
    const script = await bundle(origin, entry);
    win = new BrowserWindow({ show: false, webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true, backgroundThrottling: false } });
    win.webContents.on('console-message', (_event, _level, message) => console.error(`[renderer] ${message}`));
    await win.loadURL(origin);
    await win.webContents.executeJavaScript(script);
    const js = source => win.webContents.executeJavaScript(source);
    const wait = async (predicate, label) => {
      for (let i = 0; i < 200; i++) {
        if (await js(`(${predicate})()`)) return;
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      throw new Error(`${label}: ${await js('document.body.innerText')}`);
    };
    const waitText = text => wait(`() => document.body.innerText.includes(${JSON.stringify(text)})`, text);
    const click = async label => {
      await wait(`() => [...document.querySelectorAll('button')].some(b => b.textContent.trim() === ${JSON.stringify(label)} && !b.disabled)`, `enabled ${label}`);
      await js(`([...document.querySelectorAll('button')].find(b => b.textContent.trim() === ${JSON.stringify(label)})).click()`);
    };
    await waitText('Could not load deleted photos');
    await click('Retry');
    await waitText('photo-1.jpg');
    assert.doesNotMatch(await js('document.body.innerText'), /photo-99.jpg/);
    await click('Next');
    await waitText('photo-3.jpg');
    await click('Previous');
    await waitText('photo-1.jpg');
    await click('Select page');
    await click('Restore selected (2)');
    await waitText('Write failed');
    await click('Restore selected (2)');
    await waitText('Restored 1. Already active: 0. Unavailable: 1.');
    await waitText('Restore selected (1)');
    await click('Restore selected (1)');
    await waitText('Restored 1. Already active: 0. Unavailable: 0.');
    await js("window.showMode('digital')");
    await waitText('photo-4.jpg');
    assert.doesNotMatch(await js('document.body.innerText'), /photo-99.jpg/);
    await click('Restore');
    await waitText('Restored 1.');
    assert.deepEqual(writes, [[1, 2], [1, 2], [2], [4]]);
    assert.ok(requests.some(r => r.mode === 'film' && r.page === '2' && r.deleted === 'only' && r.pageSize === '48'));
    assert.ok(requests.some(r => r.mode === 'digital' && r.deleted === 'only'));
    console.log('PASS recently deleted pagination, read/write retry, partial restore, mode and legacy NAS filtering');
  } finally {
    if (win && !win.isDestroyed()) win.destroy();
    await new Promise(resolve => server.close(resolve));
  }
}

app.whenReady().then(main).then(() => app.exit(0)).catch(error => { console.error(error); app.exit(1); });
setTimeout(() => { console.error('Recently deleted smoke timed out'); app.exit(1); }, 60000).unref();
