// Hidden Electron smoke for the real film-positive import modal with a local API fixture.
const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { bundle } = require('./fixtures/bundle-source-renderer.cjs');
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'fg-positive-import-ui-'));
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
  web.post('/api/import/preview', (_req, res) => res.json({ success: true,
    matches: [{ file: '/fixture/positive.jpg', photo: { id: 3 }, frame: 1, status: 'matched' }],
    stats: { total: 1, matched: 1, conflict: 0, unmatched: 0 }, unmatchedPhotos: [],
  }));
  web.post('/api/import/execute', (_req, res) => res.json({ jobId: 'fixture-job', total: 1 }));
  web.post('/api/import/fixture-job/cancel', (_req, res) => { cancelCalls++; res.json({ ok: true, jobId: 'fixture-job' }); });
  web.get('/api/import/fixture-job/progress', (_req, res) => {
    progressCalls++;
    if (progressCalls === 1) return res.status(500).json({ error: 'fixture progress failure' });
    if (cancelCalls) return res.json({ status: 'cancelled', total: 1, completed: 1, failed: 0, skipped: 0, results: [] });
    res.json({ status: 'running', total: 1, completed: 0, failed: 0, skipped: 0 });
  });
  const server = await new Promise(resolve => { const s = web.listen(0, '127.0.0.1', () => resolve(s)); });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const script = await bundle(origin, `import React from 'react'; import { createRoot } from 'react-dom/client';
    import ImportPositiveModal from './src/components/ImportPositive/ImportPositiveModal.jsx';
    createRoot(document.getElementById('root')).render(<ImportPositiveModal isOpen rollId={1} rollName="Fixture" onClose={() => {}} />);`);
  const win = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true, backgroundThrottling: false } });
  try {
    await win.loadURL(origin + '/');
    await win.webContents.executeJavaScript(script);
    const result = await win.webContents.executeJavaScript(`(async () => {
      const wait = async (fn, label) => { for (let i=0;i<180;i++) { const value=fn(); if(value) return value; await new Promise(r=>setTimeout(r,50)); } throw new Error(label+': '+document.body.innerText); };
      const input=await wait(()=>document.querySelector('input[type=text]'), 'path input');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,'/fixture/positive.jpg'); input.dispatchEvent(new Event('input',{bubbles:true}));
      [...document.querySelectorAll('button')].find(b=>b.textContent.includes('预览匹配')).click();
      const execute=await wait(()=>[...document.querySelectorAll('button')].find(b=>b.textContent.includes('导入 1 张')), 'match preview'); execute.click();
      await wait(()=>[...document.querySelectorAll('button')].find(b=>b.textContent.includes('重试进度')), 'visible poll error');
      [...document.querySelectorAll('button')].find(b=>b.textContent.includes('重试进度')).click();
      await wait(()=>[...document.querySelectorAll('button')].find(b=>b.textContent.includes('取消剩余导入')), 'running import');
      [...document.querySelectorAll('button')].find(b=>b.textContent.includes('取消剩余导入')).click();
      await wait(()=>document.body.innerText.includes('已取消剩余导入'), 'cancel result');
      return document.body.innerText;
    })()`);
    assert.match(result, /已取消剩余导入/);
    assert.match(result, /成功:\s*1 张/);
    assert.equal(cancelCalls, 1);
    assert.ok(progressCalls >= 2, `expected network recovery + terminal poll, saw ${progressCalls}`);
  } finally {
    win.destroy();
    await new Promise(resolve => server.close(resolve));
    app.quit();
  }
}

app.whenReady().then(main).catch(error => { console.error(error); app.exit(1); });
