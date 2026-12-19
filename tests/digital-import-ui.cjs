// Hidden Electron UI smoke for the real digital import wizard. Uses only a local fixture server.
const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { bundle } = require('./fixtures/bundle-source-renderer.cjs');
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'fg-digital-import-ui-'));
app.setPath('userData', path.join(profile, 'electron-profile'));
app.commandLine.appendSwitch('disable-gpu');
app.commandLine.appendSwitch('disable-gpu-sandbox');
app.on('will-quit', () => {
  const child = spawn('node', [path.join(__dirname, 'fixtures', 'cleanup-electron-profile.cjs'), String(process.pid), profile], { detached: true, stdio: 'ignore', windowsHide: true });
  child.on('error', error => console.error('profile cleanup helper failed:', error.message));
  child.unref();
});

async function main() {
  const express = require('../server/node_modules/express');
  const web = express();
  let progressCalls = 0;
  let cancelCalls = 0;
  web.use(express.json());
  web.get('/', (_req, res) => res.send('<meta charset="utf-8"><div id="root"></div>'));
  web.get('/api/albums', (_req, res) => res.json([]));
  web.post('/api/digital/import/preview', (_req, res) => res.json({
    items: [{ file: { path: '/fixture/photo.jpg', originalname: 'photo.jpg' }, hash: 'fixture', duplicate: false }],
    total: 1, duplicates: 0, raws: 0,
  }));
  web.post('/api/digital/import/execute', (_req, res) => res.json({ ok: true, jobId: 'fixture-job' }));
  web.post('/api/digital/import/fixture-job/cancel', (_req, res) => { cancelCalls++; res.json({ ok: true, jobId: 'fixture-job' }); });
  web.get('/api/digital/import/fixture-job/progress', (_req, res) => {
    progressCalls++;
    if (progressCalls === 1) return res.status(500).json({ error: 'fixture network failure' });
    if (cancelCalls) return res.json({ status: 'cancelled', total: 1, done: 1, failed: 0, result: { imported: 1, sessionId: 2 } });
    res.json({ status: 'running', total: 1, done: 0, failed: 0 });
  });
  const server = await new Promise(resolve => { const s = web.listen(0, '127.0.0.1', () => resolve(s)); });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const script = await bundle(origin, `import React from 'react'; import { createRoot } from 'react-dom/client';
    import { MemoryRouter } from 'react-router-dom'; import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
    import DigitalImportWizard from './src/components/digital/DigitalImportWizard.jsx';
    const qc = new QueryClient(); createRoot(document.getElementById('root')).render(
      <QueryClientProvider client={qc}><MemoryRouter><DigitalImportWizard /></MemoryRouter></QueryClientProvider>);`);
  const win = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true, backgroundThrottling: false } });
  try {
    win.webContents.on('did-fail-load', (_event, code, description, url) => console.error('did-fail-load', code, description, url));
    win.webContents.on('console-message', (_event, level, message) => console.error('renderer', level, message));
    await win.loadURL(origin + '/');
    await win.webContents.executeJavaScript(script);
    const result = await win.webContents.executeJavaScript(`(async () => {
      const wait = async (fn, label) => { for (let i=0;i<180;i++) { const value=fn(); if(value) return value; await new Promise(r=>setTimeout(r,50)); } throw new Error(label+': '+document.body.innerText); };
      await wait(()=>document.querySelector('input[type=file]'), 'file input');
      const input=document.querySelector('input[type=file]'); const dt=new DataTransfer(); dt.items.add(new File(['fixture'], 'photo.jpg', {type:'image/jpeg'})); input.files=dt.files; input.dispatchEvent(new Event('change',{bubbles:true}));
      const start=await wait(()=>[...document.querySelectorAll('button')].find(b=>b.textContent.includes('Import 1 photos')), 'preview'); start.click();
      await wait(()=>document.body.innerText.includes('Starting import') || document.body.innerText.includes('Cancel import'), 'import start');
      await wait(()=>document.body.innerText.includes('fixture network failure'), 'poll error');
      const retry=[...document.querySelectorAll('button')].find(b=>b.textContent.includes('Retry progress')); if(!retry) throw new Error('missing progress retry'); retry.click();
      await wait(()=>[...document.querySelectorAll('button')].find(b=>b.textContent.includes('Cancel import')), 'running state');
      [...document.querySelectorAll('button')].find(b=>b.textContent.includes('Cancel import')).click();
      await wait(()=>document.body.innerText.includes('Remaining import cancelled'), 'cancel terminal');
      return {text:document.body.innerText, progressCalls:window.fixtureProgressCalls||0};
    })()`);
    assert.match(result.text, /Remaining import cancelled/);
    assert.match(result.text, /1 photo\(s\) were imported/);
    assert.equal(cancelCalls, 1);
    assert.ok(progressCalls >= 2, `expected retry and terminal poll, saw ${progressCalls}`);
  } finally {
    win.destroy();
    await new Promise(resolve => server.close(resolve));
    app.quit();
  }
}

app.whenReady().then(main).catch(error => { console.error(error); app.exit(1); });
