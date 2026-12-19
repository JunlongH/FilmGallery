// electron tools/filmlab-desktop-benchmark.cjs [--runs 3] [--previews directory] scan.tif camera.dng
const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const { values, positionals } = require('node:util').parseArgs({ args: process.argv.slice(2),
  options: { runs: { type: 'string', default: '1' }, previews: { type: 'string' }, 'fine-raw': { type: 'boolean' } }, allowPositionals: true });
const previewDirectory = values.previews && path.resolve(values.previews);
const runs = Number(values.runs);
const files = positionals.map(name => path.resolve(name));
const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'fg-render-bench-'));
app.setPath('userData', userData);
app.on('window-all-closed', () => {});
app.on('quit', () => {
  if (path.dirname(path.resolve(userData)) === path.resolve(os.tmpdir())) {
    try { fs.rmSync(userData, { recursive: true, force: true }); } catch { /* Chromium can still hold its cache on Windows. */ }
  }
});

async function run() {
  assert.ok(files.length, 'Supply one or more RAW/TIFF files.');
  assert.ok(Number.isSafeInteger(runs) && runs >= 1, 'runs must be a positive integer');
  for (const file of files) assert.ok(fs.statSync(file).isFile(), 'Expected a local file');
  if (previewDirectory) fs.mkdirSync(previewDirectory, { recursive: true });
  const assets = path.join(process.env.FG_BENCH_BUILD || path.join(__dirname, '../client/build'), 'assets');
  const chunk = fs.readdirSync(assets).find(name => /^ComputeService-.*\.js$/.test(name));
  assert.ok(chunk, 'Build the desktop client before measuring.');
  const moduleUrl = pathToFileURL(path.join(assets, chunk)).href;
  const html = path.join(userData, 'benchmark.html');
  fs.writeFileSync(html, '<!doctype html><meta charset=utf-8><div id="root"></div>');
  const token = crypto.randomBytes(24).toString('hex');
  let reads = 0;
  const server = http.createServer((req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Access-Control-Allow-Origin', 'null');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization,Content-Type,Cache-Control');
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    if (req.method === 'OPTIONS') return res.end();
    if (req.method !== 'GET' || req.headers.authorization !== 'Bearer ' + token) {
      res.writeHead(403); return res.end();
    }
    const url = new URL(req.url, 'http://localhost');
    const match = /^\/(api\/photos\/single|uploads)\/(\d+)(\.[a-z\d]+)?$/i.exec(url.pathname);
    const file = match && files[Number(match[2]) - 1];
    if (!file) { res.writeHead(404); return res.end(); }
    if (match[1] === 'uploads') {
      reads++;
      return fs.createReadStream(file).on('error', err => res.destroy(err)).pipe(res);
    }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ original_rel_path: match[2] + path.extname(file) }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const apiBase = 'http://127.0.0.1:' + server.address().port;
  try {
    for (let run = 1; run <= runs; run++) for (const [index, file] of files.entries()) {
      const win = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true, backgroundThrottling: false, partition: 'filmlab-benchmark' } });
      try {
        await win.loadFile(html);
        const traceStages = () => {
          const post = Worker.prototype.postMessage;
          Worker.prototype.postMessage = function (...args) {
            if (args[0]?.bitmap) {
              window.stageTimes.encodeStart = performance.now();
            } else {
              window.stageTimes.workerStart = performance.now();
              const onResult = this.onmessage;
              this.onmessage = function (event) {
                window.stageTimes.workerDone = performance.now();
                return onResult?.call(this, event);
              };
            }
            return post.apply(this, args);
          };
          const encode = HTMLCanvasElement.prototype.toBlob;
          HTMLCanvasElement.prototype.toBlob = function (callback, ...options) {
            window.stageTimes.encodeStart = performance.now();
            return encode.call(this, callback, ...options);
          };
        };
        const runAction = async (phase, id, fineRawPreview) => {
          const start = performance.now();
          window.stageTimes = {};
          const svc = Object.values(await import(window.computeModule)).find(value => value?.smartFilmlabPreview);
          const result = phase === 'preview'
            ? await svc.smartFilmlabPreview({ photoId: id, sourceType: 'original', params: {}, maxWidth: 2000, fineRawPreview })
            : await svc.smartRenderPositive(id, { exposure: 5, contrast: 8 }, { format: 'jpeg' });
          const ms = Math.round(performance.now() - start);
          if (!result.ok) throw new Error(result.error);
          window.benchmarkImage = result.blob;
          const { workerStart, workerDone, encodeStart } = window.stageTimes;
          return { ms, stages: {
            loadMs: Math.round(workerStart - start), decodeMs: Math.round(workerDone - workerStart),
            editMs: Math.round(encodeStart - workerDone), encodeMs: Math.round(start + ms - encodeStart)
          } };
        };
        const measureOutput = async retain => {
          const blob = window.benchmarkImage;
          delete window.benchmarkImage;
          const buffer = await blob.arrayBuffer();
          const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', buffer));
          const jpegHash = Array.from(digest, n => n.toString(16).padStart(2, '0')).join('');
          const base64 = retain ? await new Promise(resolve => {
            const reader = new FileReader();
            reader.onload = () => resolve(reader.result.split(',')[1]);
            reader.readAsDataURL(blob);
          }) : null;
          return { jpegHash, bytes: buffer.byteLength, base64 };
        };
        await win.webContents.executeJavaScript(`window.__electron={API_BASE:${JSON.stringify(apiBase)},serverMode:'hybrid'}; window.computeModule=${JSON.stringify(moduleUrl)}; localStorage.setItem('__fg_auth_token:'+encodeURIComponent(window.__electron.API_BASE),${JSON.stringify(token)}); window.runAction=(${runAction}); window.measureOutput=(${measureOutput}); (${traceStages})();`);
        const pid = win.webContents.getOSProcessId();
        const memoryMiB = () => {
          const processInfo = app.getAppMetrics().find(p => p.pid === pid);
          if (!processInfo) throw new Error('Renderer exited.');
          return Math.round(processInfo.memory.workingSetSize / 1024);
        };
        let firstExport;
        for (const phase of ['preview', 'export-1', 'export-2']) {
          const readsBefore = reads;
          const startMiB = memoryMiB();
          let peakMiB = startMiB;
          let elapsed;
          const timer = setInterval(() => {
            const m = app.getAppMetrics().find(p => p.pid === pid);
            if (m) peakMiB = Math.max(peakMiB, Math.round(m.memory.workingSetSize / 1024));
          }, 35);
          try {
            elapsed = await win.webContents.executeJavaScript(`window.runAction(${JSON.stringify(phase)},${index + 1},${!!values['fine-raw']})`);
            peakMiB = Math.max(peakMiB, memoryMiB());
          } finally { clearInterval(timer); }
          const result = await win.webContents.executeJavaScript(`window.measureOutput(${!!previewDirectory && run === 1 && phase === 'preview'})`);
          if (result.base64) fs.writeFileSync(path.join(previewDirectory, index + '.jpg'), Buffer.from(result.base64, 'base64'));
          if (phase === 'export-1') firstExport = result.jpegHash;
          if (phase === 'export-2') assert.equal(result.jpegHash, firstExport);
          assert.equal(reads - readsBefore, 1);
          console.log(JSON.stringify({ run, file: path.basename(file), phase, ...elapsed, startMiB, peakMiB, bytes: result.bytes, jpegHash: result.jpegHash }));
        }
      } finally { win.destroy(); }
    }
  } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
}
app.whenReady().then(run).then(() => app.exit(0), err => { console.error(err); app.exit(1); });
