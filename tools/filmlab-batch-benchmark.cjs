// Usage: node tools/filmlab-batch-benchmark.cjs --build <client-build> --output <empty-dir> [--mode desktop|nas] [--delay-ms 50] file.dng ...
// JSON lines include renderer timings and SHA-256 hashes. Outputs are retained.
// Node owns the temporary directory and removes it after Chromium has exited.
if (!process.versions.electron) {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { spawn } = require('child_process');
  const electron = require('electron');
  const root = path.resolve(os.tmpdir());
  const temp = fs.mkdtempSync(path.join(root, 'fg-batch-bench-'));
  const environment = { ...process.env, FG_BATCH_TEMP: temp };
  delete environment.ELECTRON_RUN_AS_NODE;
  const child = spawn(electron, [__filename, ...process.argv.slice(2)], { env: environment, stdio: 'inherit' });
  let exitCode = 1;
  child.on('error', error => console.error('Could not launch Electron:', error));
  child.on('exit', code => { exitCode = code ?? 1; });
  child.on('close', async () => {
    try {
      const target = path.resolve(temp);
      const stat = await fs.promises.lstat(target);
      if (path.dirname(target) !== root || !path.basename(target).startsWith('fg-batch-bench-') || !stat.isDirectory() || stat.isSymbolicLink()) {
        throw new Error('Refusing to remove unexpected temporary path');
      }
      await fs.promises.rm(target, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch (error) {
      if (error.code !== 'ENOENT') { console.error('Could not remove benchmark temporary directory:', temp, error.message); exitCode = 1; }
    }
    process.exitCode = exitCode;
  });
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { if (!child.killed) child.kill(signal); });
  return;
}

const { app, BrowserWindow, ipcMain } = require('electron');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const assert = require('assert/strict');
const { fork } = require('child_process');
const { pathToFileURL } = require('url');
const { parseArgs } = require('util');
const { createDesktopRenderExport } = require('../electron-download-export');
const { values, positionals } = parseArgs({ args: process.argv.slice(2), options: {
  build: { type: 'string' }, output: { type: 'string' }, mode: { type: 'string', default: 'desktop' },
  'delay-ms': { type: 'string', default: '0' }
}, allowPositionals: true });
const temp = process.env.FG_BATCH_TEMP || fs.mkdtempSync(path.join(os.tmpdir(), 'fg-batch-bench-'));
app.setPath('userData', temp);
app.on('window-all-closed', () => {});

// Original reads can begin while the preceding photo is still being saved.
// Durations are observational: grade includes canvas transfer/setup after worker decode.
async function renderBatch(config) {
  const module = await import(config.moduleUrl);
  const service = Object.values(module).find(value => value?.batchProcess);
  if (!service) throw new Error('batchProcess unavailable');
  const events = [];
  const start = performance.now();
  let photoId = null;
  const mark = (event, extra = {}) => events.push({ event, photoId, ms: performance.now() - start, ...extra });
  const nativeFetch = window.fetch;
  window.fetch = async (...args) => {
    const url = String(args[0]?.url ?? args[0]);
    const read = /\/uploads\/(\d+)\./.exec(url);
    const write = /\/api\/export-storage\?/.test(url) && args[1]?.method === 'POST';
    const readId = read && Number(read[1]);
    if (read) mark('read-start', { photoId: readId });
    if (write) mark('persist-start');
    const response = await nativeFetch(...args);
    if (write) mark('persist-end');
    if (read) {
      const finishRead = () => mark('read-end', { photoId: readId });
      for (const method of ['arrayBuffer', 'blob']) {
        const consume = response[method].bind(response);
        response[method] = async () => { const data = await consume(); finishRead(); return data; };
      }
      if (response.body) {
        const getReader = response.body.getReader.bind(response.body);
        response.body.getReader = (...options) => {
          const reader = getReader(...options);
          const readChunk = reader.read.bind(reader);
          reader.read = async () => {
            const chunk = await readChunk();
            if (chunk.done) finishRead();
            return chunk;
          };
          return reader;
        };
      }
    }
    return response;
  };
  const post = Worker.prototype.postMessage;
  Worker.prototype.postMessage = function (...args) {
    const stage = args[0]?.bitmap ? 'encode' : 'decode';
    mark(stage + '-start');
    const id = photoId;
    this.addEventListener('message', () => mark(stage + '-end', { photoId: id }), { once: true });
    return post.apply(this, args);
  };
  const toBlob = HTMLCanvasElement.prototype.toBlob;
  HTMLCanvasElement.prototype.toBlob = function (callback, ...args) {
    mark('encode-start');
    const id = photoId;
    return toBlob.call(this, blob => { mark('encode-end', { photoId: id }); callback(blob); }, ...args);
  };
  window.addEventListener('message', event => {
    if (event.data?.fgBenchWrite) mark(event.data.fgBenchWrite, { ms: event.data.time - start, photoId: event.data.photoId });
  });
  const result = await service.batchProcess(config.ids, { exposure: 5, contrast: 8 }, {
    format: 'jpeg', quality: 95, concurrency: 1, uploadToServer: false, maxRetries: 0,
    outputDir: config.mode === 'desktop' ? config.output : undefined,
    nasDirectory: config.mode === 'nas' ? config.output : undefined, nasExportId: 'benchmark',
    onItemStart: item => { photoId = item.photoId; mark('item-start'); },
    onItemComplete: item => { mark('item-end', { photoId: item.photoId }); }
  });
  // Allow preload postMessage events already queued to be delivered.
  await new Promise(resolve => setTimeout(resolve, 0));
  const stages = config.ids.map(id => {
    const own = events.filter(e => e.photoId === id);
    const time = name => own.find(e => e.event === name)?.ms;
    const duration = (a, b) => Number.isFinite(time(a)) && Number.isFinite(time(b)) ? Math.round(time(b) - time(a)) : null;
    return { photoId: id, readMs: duration('read-start', 'read-end'), decodeMs: duration('decode-start', 'decode-end'),
      gradeMs: duration('decode-end', 'encode-start'), encodeMs: duration('encode-start', 'encode-end'),
      persistMs: duration('persist-start', 'persist-end'), totalMs: duration('item-start', 'item-end') };
  });
  return { result, events, stages, ms: Math.round(performance.now() - start) };
}

async function run() {
  assert.ok(values.build && values.output && positionals.length, 'Specify --build, --output, and input files');
  assert.ok(['desktop', 'nas'].includes(values.mode), 'mode must be desktop or nas');
  const delay = Number(values['delay-ms']);
  assert.ok(Number.isSafeInteger(delay) && delay >= 0 && delay <= 10000, 'delay-ms must be an integer from 0 to 10000');
  const files = await Promise.all(positionals.map(f => fs.promises.realpath(path.resolve(f))));
  assert.equal(new Set(files.map(f => process.platform === 'win32' ? f.toLowerCase() : f)).size, files.length, 'Inputs must resolve to distinct files');
  for (const file of files) assert.ok((await fs.promises.stat(file)).isFile(), 'Input must be a regular file');
  const output = path.resolve(values.output);
  fs.mkdirSync(output, { recursive: true });
  assert.equal(fs.readdirSync(output).length, 0, 'Output must be an empty directory');
  const assets = path.join(path.resolve(values.build), 'assets');
  const chunk = fs.readdirSync(assets).find(f => /^ComputeService-.*\.js$/.test(f));
  assert.ok(chunk, 'ComputeService build chunk not found');
  const token = crypto.randomBytes(24).toString('hex');
  const child = fork(path.join(__dirname, 'filmlab-batch-server.cjs'), [], { execPath: 'node',
    env: { ...process.env, FG_BATCH_FIXTURE: JSON.stringify({ files, token, output, dataRoot: temp, mode: values.mode, delay }) },
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
  let win;
  try {
    const port = await new Promise((resolve, reject) => {
      child.once('message', m => resolve(m.port)); child.once('error', reject);
      child.once('exit', code => reject(new Error('Fixture server exited: ' + code)));
    });
    const base = 'http://127.0.0.1:' + port;
    const selectedDirectory = await fs.promises.realpath(output);
    const writer = createDesktopRenderExport({ getSession: () => ({ apiBase: base, token }), getSelectedDirectories: () => [selectedDirectory] });
    ipcMain.handle('benchmark-write', async (event, payload) => {
      if (delay) await new Promise(resolve => setTimeout(resolve, delay));
      return writer.write(event, payload);
    });
    const preload = path.join(temp, 'preload.cjs');
    fs.writeFileSync(preload, `const { contextBridge, ipcRenderer } = require('electron');
      contextBridge.exposeInMainWorld('__electron', { API_BASE: ${JSON.stringify(base)}, serverMode: 'hybrid',
        filmlabWriteExport: async payload => {
          const photoId = Number(/^filmlab_(\\d+)\./.exec(payload.filename)?.[1]);
          window.postMessage({fgBenchWrite:'persist-start', photoId, time:performance.now()}, '*');
          try { return await ipcRenderer.invoke('benchmark-write', payload); }
          finally { window.postMessage({fgBenchWrite:'persist-end', photoId, time:performance.now()}, '*'); }
        } });`);
    const html = path.join(temp, 'index.html');
    fs.writeFileSync(html, '<!doctype html><meta charset="utf-8"><div id="root"></div>');
    win = new BrowserWindow({ show: false, webPreferences: { preload, contextIsolation: true, sandbox: true, backgroundThrottling: false } });
    await win.loadFile(html);
    await win.webContents.executeJavaScript(`localStorage.setItem('__fg_auth_token:'+encodeURIComponent(${JSON.stringify(base)}),${JSON.stringify(token)});`);
    const pid = win.webContents.getOSProcessId();
    const memory = () => Math.round((app.getAppMetrics().find(p => p.pid === pid)?.memory.workingSetSize || 0) / 1024);
    let peakMiB = memory(); const startMiB = peakMiB;
    const timer = setInterval(() => { peakMiB = Math.max(peakMiB, memory()); }, 35);
    let measurement;
    try {
      const config = { moduleUrl: pathToFileURL(path.join(assets, chunk)).href, ids: files.map((_, i) => i + 1), output, mode: values.mode };
      measurement = await win.webContents.executeJavaScript(`(${renderBatch.toString()})(${JSON.stringify(config)})`);
    } finally { clearInterval(timer); }
    console.log(JSON.stringify({ type: 'batch', build: path.resolve(values.build), mode: values.mode, delayMs: delay, files, startMiB, peakMiB, ...measurement }));
    assert.ok(measurement.result.ok && measurement.result.completed === files.length, 'Batch failed or incomplete');
    const entries = await fs.promises.readdir(output);
    assert.equal(entries.length, files.length, 'Output directory must contain exactly one file per input');
    const paths = new Set();
    for (const [i, file] of files.entries()) {
      const result = measurement.result.results.find(x => x.photoId === i + 1);
      assert.ok(result?.ok && result.filePath, `Missing output for photo ${i + 1}`);
      const actual = await fs.promises.realpath(result.filePath);
      assert.equal(path.dirname(actual).toLowerCase(), selectedDirectory.toLowerCase(), 'Output escaped selected directory');
      assert.ok(!paths.has(actual.toLowerCase()), 'Outputs must be distinct'); paths.add(actual.toLowerCase());
      assert.ok((await fs.promises.stat(actual)).isFile(), 'Output must be a regular file');
      const bytes = await fs.promises.readFile(actual);
      console.log(JSON.stringify({ type: 'output', photoId: i + 1, input: file, filePath: actual, bytes: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex') }));
    }
  } finally {
    if (win) { try { await win.webContents.session.clearStorageData(); } catch {} win.destroy(); }
    if (child.connected) { const exited = new Promise(resolve => child.once('exit', resolve)); child.disconnect(); await exited; }
    ipcMain.removeHandler('benchmark-write');
  }
}
function finish(code) {
  if (!process.env.FG_BATCH_TEMP) console.error('Direct Electron invocation leaves temporary files at', temp, '; use the Node CLI for cleanup.');
  app.exit(code);
}
app.whenReady().then(run).then(() => finish(0), e => { console.error(e); return finish(1); });
