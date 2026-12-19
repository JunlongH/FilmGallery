// Run with electron tests/filmlab-save-ui-smoke.js.
const path = require('node:path');
const http = require('node:http');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { app, BrowserWindow, nativeImage } = require('electron');
const esbuild = require('esbuild');

app.commandLine.appendSwitch('use-angle', 'swiftshader');
app.commandLine.appendSwitch('enable-unsafe-swiftshader');
const root = path.resolve(__dirname, '..');

async function main() {
  const jpeg = nativeImage.createFromBitmap(Buffer.alloc(32 * 24 * 4, 255), { width: 32, height: 24 }).toJPEG(96);
  const chart = Buffer.alloc(640 * 400 * 4);
  for (let y = 0; y < 400; y++) {
    for (let x = 0; x < 640; x++) {
      const i = (y * 640 + x) * 4;
      chart[i] = 75;
      chart[i + 1] = Math.round(y * 255 / 399);
      chart[i + 2] = Math.round(x * 255 / 639);
      chart[i + 3] = 255;
    }
  }
  const chartJPEG = nativeImage.createFromBitmap(chart, { width: 640, height: 400 }).toJPEG(96);
  const state = { renders: [], uploads: [], writes: 0, violations: [] };
  const server = http.createServer(async (req, res) => {
    const route = new URL(req.url, 'http://localhost').pathname;
    const json = (status, data) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)); };
    try {
      if (route === '/') { res.end('<!doctype html><meta charset="utf-8"><div id="root"></div>'); return; }
      if (route === '/stats') { json(200, state); return; }
      if (route === '/api/rolls/5/photos') { json(200, [11, 12, 13].map(id => ({ id }))); return; }
      if (route === '/api/discover') { json(200, { capabilities: { compute: true } }); return; }
      if (route.startsWith('/uploads/')) { res.writeHead(200, { 'Content-Type': 'image/jpeg' }); res.end(route === '/uploads/13.jpg' ? chartJPEG : jpeg); return; }
      const id = Number(route.split('/')[3]);
      if (route.endsWith('/render-positive') || route.endsWith('/update-positive')) {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = Buffer.concat(chunks);
        if (route.endsWith('/render-positive')) {
          assert.equal(req.method, 'POST');
          const { params, sourceType, format } = JSON.parse(body);
          assert.equal(sourceType, 'original');
          assert.equal(format, 'jpeg');
          state.renders.push({ id, exposure: params.exposure });
          res.writeHead(200, { 'Content-Type': 'image/jpeg' }); res.end(jpeg); return;
        }
        assert.equal(req.method, 'PUT');
        const form = await new Response(body, { headers: { 'content-type': req.headers['content-type'] } }).formData();
        assert.deepEqual([...form.keys()], ['image']);
        const image = form.get('image');
        assert.equal(image.type, 'image/jpeg');
        assert.deepEqual(Buffer.from(await image.arrayBuffer()), jpeg);
        state.uploads.push(id);
        if (state.uploads.length === 1) { json(503, { error: 'fixture upload failed' }); return; }
        state.writes++;
        json(200, { ok: true }); return;
      }
      if (req.method === 'GET') { json(200, []); return; }
      throw new Error('Unexpected write: ' + req.method + ' ' + route);
    } catch (error) {
      state.violations.push(error.message);
      json(400, { error: error.message });
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  try {
    const bundle = await esbuild.build({
      absWorkingDir: root, entryPoints: ['tests/fixtures/filmlab-save-ui.jsx'],
      write: false, format: 'iife', bundle: true, minify: true, logLevel: 'error',
      nodePaths: [path.join(root, 'client/node_modules')],
      loader: { '.js': 'jsx', '.css': 'empty' },
      define: { 'process.env.NODE_ENV': '"production"', 'process.env.REACT_APP_API_BASE': JSON.stringify(origin) },
      plugins: [{ name: 'unused-fixture-routes', setup(build) {
        build.onResolve({ filter: /PhotoDetailsSidebar\.jsx$|digital\/DigitalDevelop$|\?worker&inline$/ },
          args => ({ path: args.path, namespace: 'unmounted' }));
        build.onLoad({ filter: /.*/, namespace: 'unmounted' },
          () => ({ contents: 'export default function unused() {throw new Error("Unexpected fixture route")}' }));
      } }],
    });
    const win = new BrowserWindow({ show: false, width: 1200, height: 800, webPreferences: {
      nodeIntegration: false, contextIsolation: true, sandbox: true, backgroundThrottling: false,
      partition: 'filmlab-save-smoke',
    } });
    await win.loadURL(origin);
    await win.webContents.insertCSS(require('node:fs').readFileSync(path.join(root, 'client/src/styles.css'), 'utf8'));
    await win.webContents.executeJavaScript(bundle.outputFiles[0].text);
    const result = await win.webContents.executeJavaScript('window.verifyFilmLabSave().catch(e => ({ error: e.stack }))');
    assert.deepEqual(state.violations, []);
    assert.ok(!result.error, result.error);
    console.log(JSON.stringify(result, null, 2));
    win.show();
    await require('./fixtures/filmlab-viewport-input.cjs')(win.webContents);
  } finally { server.close(); }
}

app.whenReady().then(main).then(() => app.exit(0)).catch(error => { console.error(error); app.exit(1); });
setTimeout(() => { console.error('SAVE UI test timed out'); app.exit(1); }, 60000).unref();
