// Run with `electron tests/library-retry-smoke.cjs`.
// Exercises the real LibraryView and query client against transient API errors.
const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const { once } = require('node:events');
const { bundle } = require('./fixtures/bundle-source-renderer.cjs');

const entry = `
  import React from 'react';
  import { createRoot } from 'react-dom/client';
  import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
  import { MemoryRouter, Route, Routes, useNavigate } from 'react-router-dom';
  import { HeroUIProvider } from './src/providers/HeroUIProvider';
  import LibraryView from './src/components/digital/LibraryView';
  import AlbumDetail from './src/components/digital/albums/AlbumDetail';
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnMount: false } } });
  function Pages() {
    window.visit = useNavigate();
    return <Routes><Route path='/library' element={<LibraryView />} /><Route path='/albums/:id' element={<AlbumDetail />} /></Routes>;
  }
  window.fixtureQueryClient = queryClient;
  createRoot(document.getElementById('root')).render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={['/library']}>
        <HeroUIProvider><Pages /></HeroUIProvider>
      </MemoryRouter>
    </QueryClientProvider>
  );
`;

async function main() {
  const requests = [];
  const attempts = new Map();
  const memberIds = new Set([201]);
  const writes = [];
  let releaseReply;
  let signalRetry;
  const retryReceived = new Promise(resolve => { signalRetry = resolve; });
  const photo = id => ({ id, source_type: 'digital', filename: `photo-${id}.jpg`, caption: `photo-${id}.jpg`, positive_rel_path: `photo-${id}.jpg`, date_taken: '2024-01-12' });
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const json = (status, data) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(data));
    };
    if (url.pathname === '/') return res.end('<!doctype html><meta charset="utf-8"><div id="root"></div>');
    if (url.pathname === '/api/photos') {
      requests.push(Object.fromEntries(url.searchParams));
      const page = url.searchParams.get('page') || '1';
      const ym = url.searchParams.get('ym') || '';
      const key = `${page}|${ym}`;
      const count = (attempts.get(key) || 0) + 1;
      attempts.set(key, count);
      if ((page === '1' && !ym && count === 1) || (page === '2' && !ym && count === 1)) {
        return json(503, { error: 'temporary NAS read failure' });
      }
      const ids = ym ? [301] : page === '1' ? Array.from({length: 100}, (_, i) => i + 1) : [201];
      return json(200, {
        data: ids.map(photo),
        total: ym ? 1 : 101,
        page: Number(page), pageSize: 100,
        hasMore: !ym && page === '1',
      });
    }
    if (url.pathname === '/api/photos/facets') return json(200, {
      years: [
        { year: '2024', count: 1, months: [{ month: '01', count: 1 }] },
        { year: '2023', count: 1, months: [{ month: '01', count: 1 }] },
      ], cameras: [], lenses: [],
    });
    const albums = [{ id: 40, title: 'Parent', parent_id: null }, { id: 42, title: 'Winter', parent_id: 40, photo_count: memberIds.size }];
    if (url.pathname === '/api/albums') return json(200, albums);
    if (url.pathname === '/api/albums/42/photos' && req.method === 'POST') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const ids = JSON.parse(Buffer.concat(chunks)).photo_ids;
      writes.push(ids);
      if (writes.length === 1) return json(503, { error: 'Temporary write failure' });
      if (writes.length === 2) await new Promise(resolve => {
        releaseReply = resolve;
        signalRetry();
      });
      const before = memberIds.size;
      const liveIds = ids.filter(id => id !== 9);
      liveIds.forEach(id => memberIds.add(id));
      const added = memberIds.size - before;
      return json(200, { ok: true, added, already_present: liveIds.length - added, unavailable: ids.length - liveIds.length, valid_photos: liveIds.length });
    }
    const albumRoute = /^\/api\/albums\/(40|42)(\/photos)?$/.exec(url.pathname);
    if (albumRoute) {
      if (!albumRoute[2]) return json(200, albums.find(a => a.id === Number(albumRoute[1])));
      return json(200, albumRoute[1] === '42' || url.searchParams.has('recursive') ? [...memberIds].map(photo) : []);
    }
    if (url.pathname === '/api/digital-sessions' || url.pathname === '/api/tags') return json(200, []);
    if (url.pathname.startsWith('/uploads/')) { res.writeHead(404); return res.end(); }
    json(404, { error: 'unexpected fixture request: ' + req.url });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  let win;
  try {
    const script = await bundle(origin, entry);
    win = new BrowserWindow({ show: false, webPreferences: {
      nodeIntegration: false, contextIsolation: true, sandbox: true, backgroundThrottling: false,
      partition: 'library-retry-smoke',
    } });
    win.webContents.on('console-message', (_event, level, message) => fs.writeSync(2, `[renderer:${level}] ${message}\n`));
    await win.loadURL(origin);
    await win.webContents.executeJavaScript(script);
    const wait = async (predicate, label) => {
      for (let i = 0; i < 200; i++) {
        const result = await win.webContents.executeJavaScript(`(${predicate})()`);
        if (result) return result;
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      const text = await win.webContents.executeJavaScript('document.body.innerText');
      throw new Error(`${label}; UI was: ${text}`);
    };
    const clickText = async (label) => win.webContents.executeJavaScript(`(() => { const button = [...document.querySelectorAll('button')].find(node => node.textContent.trim() === ${JSON.stringify(label)}); if (!button) throw new Error('Missing button: ' + ${JSON.stringify(label)}); button.click(); return true; })()`);

    await wait(`() => !!document.querySelector('[role="alert"]')`, 'initial photo request should expose retry');
    const initial = await win.webContents.executeJavaScript('document.body.innerText');
    assert.match(initial, /Could not load photos/);
    assert.doesNotMatch(initial, /No Photos Yet/);
    await clickText('Retry');
    await wait(`() => document.body.innerText.includes('100 / 101 loaded')`, 'retry should load first page');

    await clickText('Load more');
    await wait(`() => [...document.querySelectorAll('[role="alert"]')].some(node => node.textContent.includes('more photos'))`, 'page two error should expose retry');
    const failedLoadMore = await win.webContents.executeJavaScript('document.body.innerText');
    assert.match(failedLoadMore, /photo-1.jpg/);
    assert.match(failedLoadMore, /Could not load more photos/);
    assert.match(failedLoadMore, /100 \/ 101 loaded/);
    await clickText('Retry');
    await wait(`() => document.body.innerText.includes('photo-201.jpg')`, 'retry should load page two');
    assert.match(await win.webContents.executeJavaScript('document.body.innerText'), /101 \/ 101 loaded/);

    await win.webContents.executeJavaScript(`(() => {
      const year = [...document.querySelectorAll('button')].find(button => button.querySelector('span')?.textContent === '2024');
      if (!year) throw new Error('missing year facet');
      year.parentElement.parentElement.querySelector('button').click();
    })()`);
    await wait(`() => !!document.querySelector('div.pl-6 button')`, 'year facet should open month choices');
    await win.webContents.executeJavaScript(`(() => {
      const year = [...document.querySelectorAll('button')].find(button => button.querySelector('span')?.textContent === '2024');
      const january = year?.parentElement.parentElement.querySelector('div.pl-6 button');
      if (!january) throw new Error('missing January facet');
      january.click();
    })()`);
    await wait(`() => document.body.innerText.includes('photo-301.jpg')`, 'year-month selection should load the matching photo');
    const monthRequest = requests.find(item => item.ym === '2024-01');
    assert.ok(monthRequest, `expected exact ym=2024-01 request; got ${JSON.stringify(requests)}`);
    assert.equal(monthRequest.page, '1');
    assert.equal(requests.some(item => item.ym === '01'), false);
    assert.equal(attempts.get('1|2024-01'), 1);
    const js = source => win.webContents.executeJavaScript(source);
    const visit = path => js(`window.visit(${JSON.stringify(path)});void 0`);
    const waitText = text => wait(`() => document.body.innerText.includes(${JSON.stringify(text)})`, text);
    const pick = id => js(`document.querySelector('img[alt="photo-${id}.jpg"]').closest('.photo-item').click()`);
    const submitWinter = async () => {
      await wait(`() => document.querySelector('[role=dialog]')?.innerText.includes('Winter')`, 'picker ready');
      await js("[...document.querySelectorAll('[role=dialog] button')].find(b => b.textContent.includes('Winter')).click()");
    };
    for (const id of [40, 42]) {
      await visit('/albums/' + id);
      await waitText('photo-201.jpg');
    }
    await visit('/library');
    await waitText('100 / 101 loaded');
    await clickText('Select');
    await pick(5);
    await clickText('Load more');
    await waitText('101 / 101 loaded');
    await pick(201);
    await waitText('2 selected');
    await clickText('Add to album');
    await submitWinter();
    await waitText('Temporary write failure');
    await clickText('Retry');
    await retryReceived;
    await clickText('Cancel');
    await clickText('Clear');
    await pick(7);
    await waitText('1 selected');
    assert.equal(typeof releaseReply, 'function');
    releaseReply();
    await wait(`() => !window.fixtureQueryClient.isMutating()`, 'delayed write settled');
    await waitText('101 / 101 loaded');
    assert.equal(await js("document.querySelector('[aria-label=\"photo-7.jpg\"]').getAttribute('aria-checked')"), 'true');
    await pick(201);
    await clickText('Add to album');
    await submitWinter();
    await waitText('Winter · 1 added · 1 already in album');
    await waitText('101 / 101 loaded');
    await pick(9);
    await clickText('Add to album');
    await submitWinter();
    await waitText('Winter · 0 added · 1 unavailable');
    assert.deepEqual(writes, [[5, 201], [5, 201], [7, 201], [9]]);
    for (const id of [42, 40]) {
      await visit('/albums/' + id);
      await waitText('photo-5.jpg');
      await waitText('photo-7.jpg');
      await waitText('photo-201.jpg');
    }
    console.log('PASS cross-page album addition, write retry, delayed reply, duplicate feedback and warm child/parent album views');
    fs.writeSync(1, JSON.stringify({
      initialRetry: 'loaded page 1 after initial failure without onboarding state',
      loadMoreRetry: 'kept page 1 visible and loaded page 2 after retry',
      exactMonthQuery: monthRequest,
      photoRequests: requests.length,
    }, null, 2) + '\n');
  } finally {
    if (win && !win.isDestroyed()) win.destroy();
    await new Promise(resolve => server.close(resolve));
  }
}

app.whenReady().then(main).then(() => app.exit(0)).catch(error => {
  console.error(error);
  app.exit(1);
});
setTimeout(() => { console.error('Library retry smoke timed out'); app.exit(1); }, 60000).unref();
