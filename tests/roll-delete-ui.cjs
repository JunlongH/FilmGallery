// Run with `npx electron tests/roll-delete-ui.cjs`.
const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const os = require('node:os');
const path = require('node:path');
const { bundle } = require('./fixtures/bundle-source-renderer.cjs');

app.disableHardwareAcceleration();
app.setPath('userData', path.join(os.tmpdir(), `fg-roll-delete-ui-${process.pid}`));

const entry = `
  import React from 'react';
  import { createRoot } from 'react-dom/client';
  import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
  import { MemoryRouter } from 'react-router-dom';
  import RollLibrary from './src/components/RollLibrary';

  const root = createRoot(document.getElementById('root'));
  let mountVersion = 0;
  window.confirmQueue = [];
  window.confirmMessages = [];
  window.alertMessages = [];
  window.confirm = message => { window.confirmMessages.push(message); return window.confirmQueue.shift() ?? false; };
  window.alert = message => window.alertMessages.push(String(message));
  window.mountRollLibrary = async () => {
    window.queryClient?.clear();
    window.queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 0 } } });
    const keys = [
      ['favorites', 'film'], ['deleted-photos', 'film', 1], ['roll', 99], ['rollPhotos', 99],
      ['albums'], ['album-photos', 99, 'date', 'direct'], ['filmItems'],
      ['stats-costs'], ['stats-inventory'], ['photo-facets', 'digital'],
    ];
    keys.forEach(key => window.queryClient.setQueryData(key, { cached: true }));
    root.render(<QueryClientProvider key={String(++mountVersion)} client={window.queryClient}><MemoryRouter><RollLibrary /></MemoryRouter></QueryClientProvider>);
  };
  window.cachedVisibilityKeys = () => [
    ['favorites', 'film'], ['deleted-photos', 'film', 1], ['albums'], ['album-photos', 99, 'date', 'direct'],
    ['filmItems'], ['stats-costs'], ['stats-inventory'], ['photo-facets', 'digital'],
  ].map(key => ({ key: key[0], present: !!window.queryClient.getQueryState(key) }));
  window.mountRollLibrary();
`;

async function main() {
  const requests = [];
  let scenario = 'success';
  let rollExists = true;
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const json = (status, body) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (url.pathname === '/') return res.end('<!doctype html><html><body><div id="root"></div></body></html>');
    if (url.pathname === '/__reset') {
      scenario = url.searchParams.get('scenario') || 'success';
      rollExists = true;
      requests.push({ method: 'RESET', scenario });
      return json(200, { ok: true });
    }
    if (url.pathname === '/api/rolls' && req.method === 'GET') {
      requests.push({ method: 'GET', path: url.pathname, scenario });
      return json(200, rollExists ? [{ id: 1, title: 'Smoke Roll', film_type: 'Portra 400' }] : []);
    }
    if (url.pathname === '/api/rolls/1' && req.method === 'DELETE') {
      requests.push({ method: 'DELETE', path: url.pathname, scenario });
      if (scenario === 'success') { rollExists = false; return json(200, { deleted: 1 }); }
      if (scenario === 'not-found-zero') { rollExists = false; return json(200, { deleted: 0 }); }
      if (scenario === 'not-found-404') { rollExists = false; return json(404, { error: 'Roll not found' }); }
      return json(500, { error: 'Fixture delete failure' });
    }
    return json(404, { error: 'Fixture route not found' });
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
      for (let i = 0; i < 200; i += 1) {
        if (await js(`(${predicate})()`)) return;
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      throw new Error(`${label}: ${await js('document.body.innerText')}; requests=${JSON.stringify(requests)}; alerts=${JSON.stringify(await js('window.alertMessages'))}`);
    };
    const cardPresent = '() => !!document.querySelector(".card-delete[aria-label=\\\"Delete roll Smoke Roll\\\"]")';
    const clickDelete = async () => {
      await wait(cardPresent, 'roll card visible');
      await js('document.querySelector(".card-delete").click()');
    };
    const resetScenario = async name => {
      await js(`window.fetch(${JSON.stringify(`${origin}/__reset?scenario=${name}`)}).then(() => window.mountRollLibrary())`);
      await wait(cardPresent, `card for ${name}`);
    };
    const deleteCount = () => requests.filter(request => request.method === 'DELETE').length;
    const confirmCount = async () => js('window.confirmMessages.length');

    await wait(cardPresent, 'initial roll card');
    const beforeCancelRequests = deleteCount();
    await js('window.confirmQueue.push(false)');
    await clickDelete();
    assert.equal(await confirmCount(), 1, 'delete button asks for confirmation');
    await new Promise(resolve => setTimeout(resolve, 150));
    assert.equal(deleteCount(), beforeCancelRequests, 'cancel does not call the API');
    const confirmation = (await js('window.confirmMessages[0]')).toLowerCase();
    assert.match(confirmation, /smoke roll/);
    assert.match(confirmation, /#1/);
    assert.match(confirmation, /permanently delete/);
    assert.match(confirmation, /recently deleted/);
    assert.match(confirmation, /registered files used only by this roll/);
    assert.match(confirmation, /shared files are kept/);
    assert.match(await js('document.body.innerText'), /Smoke Roll/);

    await js('window.confirmQueue.push(true)');
    await clickDelete();
    await wait('() => !document.querySelector(".card-delete[aria-label=\\\"Delete roll Smoke Roll\\\"]")', 'successful deletion removes the roll card');
    assert.equal(deleteCount(), 1);
    let caches = await js('window.cachedVisibilityKeys()');
    assert.ok(caches.every(cache => !cache.present), `successful deletion clears inactive photo/film/stat caches: ${JSON.stringify(caches)}`);

    for (const [name, expectedAlert] of [
      ['not-found-zero', /Roll not found\. Nothing was deleted\./],
      ['not-found-404', /Roll not found\. Nothing was deleted\./],
    ]) {
      await resetScenario(name);
      const beforeReads = requests.filter(request => request.method === 'GET' && request.scenario === name).length;
      await js('window.confirmQueue.push(true)');
      await clickDelete();
      await wait('() => !document.querySelector(".card-delete[aria-label=\\\"Delete roll Smoke Roll\\\"]")', `${name} refreshes and removes the stale roll`);
      assert.ok(expectedAlert.test((await js('window.alertMessages.at(-1)')) || ''));
      const afterReads = requests.filter(request => request.method === 'GET' && request.scenario === name).length;
      assert.ok(afterReads > beforeReads, `${name} refetches active roll list`);
      caches = await js('window.cachedVisibilityKeys()');
      assert.ok(caches.every(cache => !cache.present), `${name} clears inactive cache entries: ${JSON.stringify(caches)}`);
    }

    await resetScenario('server-error');
    const readsBeforeFailure = requests.filter(request => request.method === 'GET' && request.scenario === 'server-error').length;
    await js('window.confirmQueue.push(true)');
    await clickDelete();
    await wait('() => window.alertMessages.some(message => message.includes("Fixture delete failure"))', '500 error is reported');
    assert.ok(await js(`(${cardPresent})()`), 'failed deletion keeps the card visible');
    assert.equal(requests.filter(request => request.method === 'GET' && request.scenario === 'server-error').length, readsBeforeFailure, '500 does not falsely refresh the roll list');

    console.log('PASS RollGrid cancel, confirmed delete, deleted:0, legacy 404, HTTP 500, and inactive cache invalidation');
  } finally {
    if (win && !win.isDestroyed()) win.destroy();
    await new Promise(resolve => server.close(resolve));
  }
}

app.whenReady().then(main).then(() => app.exit(0)).catch(error => { console.error(error); app.exit(1); });
setTimeout(() => { console.error('Roll delete UI smoke timed out'); app.exit(1); }, 90000).unref();
