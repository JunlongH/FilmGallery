// node tools/pi-gallery-lab/filmlab-electron.cjs [--demo] [--local-rules]
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const demo = process.argv.includes('--demo');
const localRules = process.argv.includes('--local-rules');
const root = path.resolve(__dirname, '../..');

async function launch() {
  const temp = fs.realpathSync(os.tmpdir());
  const profile = fs.mkdtempSync(path.join(temp, 'fg-pi-filmlab-'));
  const env = { ...process.env, FG_PI_FILMLAB_LAB: '1', FG_PI_FIXTURE_PROFILE: profile };
  for (const key of ['ELECTRON_RUN_AS_NODE', 'ELECTRON_API_BASE', 'FG_LAB_MODEL', 'FG_LAB_API_KEY', 'FG_LAB_BASE_URL']) delete env[key];
  try {
    const child = spawn(require('electron'), [__filename, '--user-data-dir=' + profile, ...process.argv.slice(2)],
      { env, stdio: 'inherit', windowsHide: !demo });
    const [code] = await once(child, 'exit');
    process.exitCode = code ?? 1;
  } finally {
    if (path.dirname(profile) === temp && path.basename(profile).startsWith('fg-pi-filmlab-')) {
      fs.rmSync(profile, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 });
    }
  }
}

function makeScan(nativeImage, width, height, variant) {
  const pixels = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = 4 * (y * width + x);
      const u = x / width, v = y / height;
      const band = (Math.floor(8 * u) + Math.floor(6 * v)) % 2 === 0 ? 18 : -14;
      pixels[i] = 51 + Math.round(48 * (variant ? v : u)) + band;
      pixels[i + 1] = 92 + Math.round(65 * (variant ? u : v)) + band;
      pixels[i + 2] = 138 + Math.round(76 * (variant ? 1 - v : u)) + band;
      pixels[i + 3] = 255;
    }
  }
  return nativeImage.createFromBitmap(pixels, { width, height }).toJPEG(96);
}

function createSampleServer(nativeImage) {
  const photos = [1, 2].map((id, i) => ({
    id, roll_id: 1, frame_number: id, caption: '合成负片 ' + (i === 0 ? 'A' : 'B'),
    source_type: 'film', filename: '/uploads/' + id + '.jpg', negative_rel_path: id + '.jpg',
  }));
  const files = new Map([['/uploads/1.jpg', makeScan(nativeImage, 320, 192, 0)],
    ['/uploads/2.jpg', makeScan(nativeImage, 288, 192, 1)]]);
  const writes = [], violations = [];
  const intents = [];
  let delayed;
  const holdNextIntent = () => {
    const entered = Promise.withResolvers();
    const gate = Promise.withResolvers();
    delayed = { signal: entered.resolve, wait: gate.promise };
    return { entered: entered.promise, release: gate.resolve };
  };
  const server = http.createServer(async (req, res) => {
    const route = new URL(req.url, 'http://127.0.0.1').pathname;
    const json = (code, data) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)); };
    try {
      if (req.method === 'GET') {
        if (route === '/') {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          return res.end('<!doctype html><meta charset="utf-8"><title>FilmGallery · Pi 双配方临时图库</title><div id="root"></div>');
        }
        if (files.has(route)) {
          res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-store' });
          return res.end(files.get(route));
        }
        if (route === '/api/rolls/1/photos') return json(200, photos);
        if (route === '/api/discover') return json(200, { capabilities: { compute: false } });
        if (route.startsWith('/api/photos/single/')) {
          const photo = photos.find(row => route === '/api/photos/single/' + row.id);
          return json(photo ? 200 : 404, photo || { error: 'Unknown photo' });
        }
        if (route.startsWith('/api/')) return json(200, []);
        return json(404, {});
      }
      if (req.method === 'POST' && route === '/api/ai/ui-intent') {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const intent = JSON.parse(Buffer.concat(chunks));
        // Only the planner response is scripted here. The sidebar, registry, and action handlers are real.
        assert.deepEqual(Object.keys(intent).sort(), ['actions', 'active', 'message']);
        const actions = { '下一张照片': 'viewer_next', '上一张照片': 'viewer_previous', '查看照片信息': 'viewer_info',
          '比较当前照片的两种配方': 'filmlab_compare' };
        const action = actions[intent.message];
        assert.ok(intent.actions.includes(action), 'planner request did not offer ' + action);
        assert.ok(intent.actions.every(id => Object.values(actions).includes(id)), 'unexpected actions offered');
        assert.deepEqual(intent.active, [action === 'filmlab_compare' ? 'filmlab_ready' : 'viewer_photo']);
        intents.push(action);
        if (delayed) {
          const current = delayed;
          delayed = null;
          current.signal();
          await current.wait;
        }
        if (!res.destroyed) json(200, { action });
        return;
      }
      const photo = photos.find(row => route === '/api/photos/' + row.id + '/update-positive');
      if (req.method === 'PUT' && photo) {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const form = await new Response(Buffer.concat(chunks), { headers: { 'Content-Type': req.headers['content-type'] } }).formData();
        const jpeg = form.get('image');
        assert.equal(jpeg.type, 'image/jpeg');
        const bytes = Buffer.from(await jpeg.arrayBuffer());
        assert.ok(!nativeImage.createFromBuffer(bytes).isEmpty(), 'positive JPEG is unreadable');
        photo.positive_rel_path = photo.id + '-positive.jpg';
        photo.updated_at = new Date().toISOString();
        files.set('/uploads/' + photo.positive_rel_path, bytes);
        writes.push(photo.id);
        return json(200, { ok: true, newPath: photo.positive_rel_path });
      }
      throw new Error('Unexpected write or NAS compute: ' + req.method + ' ' + route);
    } catch (error) {
      violations.push(error.message);
      json(400, { error: error.message });
    }
  });
  return { server, writes, violations, holdNextIntent, intents };
}

async function rendererBundle(origin) {
  const esbuild = require('esbuild');
  const bundle = await esbuild.build({
    absWorkingDir: root, entryPoints: ['tools/pi-gallery-lab/filmlab-fixture.jsx'], bundle: true,
    write: false, format: 'iife', logLevel: 'error', minify: true,
    nodePaths: [path.join(root, 'client/node_modules')], loader: { '.js': 'jsx', '.css': 'empty' },
    define: { 'process.env.NODE_ENV': '"production"', 'process.env.REACT_APP_API_BASE': JSON.stringify(origin) },
    plugins: [{ name: 'unused-fixture-routes', setup(build) {
      build.onResolve({ filter: /PhotoDetailsSidebar\.jsx$|digital\/DigitalDevelop$|\?worker&inline$/ },
        args => ({ path: args.path, namespace: 'unused-fixture-route' }));
      build.onLoad({ filter: /.*/, namespace: 'unused-fixture-route' },
        () => ({ contents: 'export default function unused() { throw new Error("Unloaded fixture route"); }' }));
    } }],
  });
  return bundle.outputFiles[0].text;
}

async function electronMain() {
  const { app, BrowserWindow, ipcMain, nativeImage } = require('electron');
  const { registerPiFilmLab } = require('../../electron-pi-filmlab.cjs');
  if (!process.env.FG_PI_FIXTURE_PROFILE) throw new Error('Use node to launch this temporary fixture');
  app.setPath('userData', process.env.FG_PI_FIXTURE_PROFILE);
  app.commandLine.appendSwitch('use-angle', 'swiftshader');
  app.commandLine.appendSwitch('enable-unsafe-swiftshader');
  await app.whenReady();
  let win;
  const { server, writes, violations, holdNextIntent, intents } = createSampleServer(nativeImage);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  try {
    for (const [name, value] of Object.entries({
      'get-server-port-sync': server.address().port, 'config-get-api-base-sync': origin, 'config-get-server-mode-sync': 'hybrid',
    })) ipcMain.on(name, event => { event.returnValue = value; });
    ipcMain.handle('filmlab-gpu:process', () => ({ ok: false }));
    let received, release;
    const held = new Promise(resolve => { received = resolve; });
    const gate = new Promise(resolve => { release = resolve; });
    let hold = !demo;
    let forwards = 0;
    let cancellations = 0;
    const registrar = {
      on: ipcMain.on.bind(ipcMain),
      handle(name, handler) {
        ipcMain.handle(name, async (event, ...args) => {
          const result = await handler(event, ...args);
          if (name === 'pi-filmlab:recipes') {
            if (hold) { hold = false; received(result); await gate; }
            forwards++;
          } else if (name === 'pi-filmlab:cancel') cancellations++;
          return result;
        });
      },
    };
    registerPiFilmLab(registrar, { allowedSender: event => event.sender === win?.webContents && event.senderFrame === win.webContents.mainFrame });
    win = new BrowserWindow({ show: false, width: 1280, height: 900, webPreferences: {
      preload: path.join(root, 'electron-preload.js'), additionalArguments: localRules ? [] : ['--fg-pi-filmlab'],
      sandbox: true, contextIsolation: true, nodeIntegration: false,
      partition: 'pi-filmlab-fixture', backgroundThrottling: false,
    } });
    win.webContents.session.webRequest.onBeforeRequest((details, callback) => {
      const external = /^https?:/.test(details.url) && new URL(details.url).origin !== origin;
      callback({ cancel: external });
    });
    await win.loadURL(origin + (demo ? '/' : '/?smoke'));
    const wc = win.webContents;
    await wc.insertCSS(fs.readFileSync(path.join(root, 'client/src/styles.css'), 'utf8'));
    await wc.insertCSS(fs.readFileSync(path.join(root, 'client/src/components/FilmLab/PiRecipeCompare.css'), 'utf8'));
    await wc.executeJavaScript(await rendererBundle(origin));
    const js = code => wc.executeJavaScript(code);
    assert.equal(await js('window.__electron.serverMode'), 'hybrid');
    assert.equal(await js('typeof window.__electron.piFilmLabRecipes'), localRules ? 'undefined' : 'function');
    if (!demo) await js('piFixture.verifyViewer()');
    await js('window.openPiFilmLabEditor()');
    if (demo) {
      win.show();
      console.log('FilmLab 临时图库已打开：合成负片 A、B，' + (localRules ? '本地白平衡规则。' : '离线 Pi。'));
      await once(win, 'closed');
      return;
    }
    const pixelsA = await js('piFixture.editorPixels()');
    const compare = () => js('piFixture.command("比较当前照片的两种配方")');
    const lateIntent = holdNextIntent();
    await compare();
    await lateIntent.entered;
    await js('piFixture.switchTo("B")');
    assert.notEqual(await js('piFixture.editorPixels()'), pixelsA);
    assert.equal(await js('piFixture.hasResult()'), false);
    await js('piFixture.switchTo("A")');
    const reloadedA = await js('piFixture.editorPixels()');
    const reloadedSettings = await js('piFixture.settings()');
    lateIntent.release();
    await js('new Promise(resolve => setTimeout(resolve, 250))');
    assert.equal(forwards, 0);
    assert.equal(await js('piFixture.hasResult()'), false, 'Late planner response affected A after A/B/A');
    if (!localRules) {
      await compare();
      const first = await held;
      assert.equal(first.recipes.length, 2);
      await js('piFixture.switchTo("B")');
      await js('piFixture.switchTo("A")');
      release();
      await js('new Promise(resolve => setTimeout(resolve, 250))');
      assert.equal(forwards, 1);
      assert.equal(await js('piFixture.hasResult()'), false, 'Late Pi recipe affected A after A/B/A');
    }
    assert.equal(await js('piFixture.editorPixels()'), reloadedA, 'Old draft modified A');
    assert.equal(await js('piFixture.settings()'), reloadedSettings);
    await compare();
    const previews = await js('piFixture.compareDrafts()');
    await js('piFixture.leaveUiMode()');
    await compare();
    await js('piFixture.compareDrafts()');
    await js('piFixture.edit()');
    await js('piFixture.start()');
    await js('piFixture.compareDrafts()');
    const beforeSettings = await js('piFixture.settings()');
    await js('piFixture.apply()');
    assert.notEqual(await js('piFixture.settings()'), beforeSettings);
    await js('piFixture.undo()');
    assert.equal(await js('piFixture.settings()'), beforeSettings, 'Undo should restore the preceding draft');
    await js('piFixture.start()');
    await js('piFixture.compareDrafts()');
    const beforeApply = await js('piFixture.editorPixels()');
    await js('piFixture.apply()');
    let afterApply = beforeApply;
    for (let i = 0; afterApply === beforeApply && i < 100; i++) {
      await new Promise(resolve => setTimeout(resolve, 30));
      afterApply = await js('piFixture.editorPixels()');
    }
    assert.notEqual(afterApply, beforeApply, 'Selected recipe did not update editor');
    assert.deepEqual(writes, []);
    assert.equal(await js('piFixture.refreshes()'), 0);
    await js('piFixture.confirmDialog()');
    await js('piFixture.cancelSave()');
    assert.deepEqual(writes, []);
    await js('piFixture.confirmDialog()');
    assert.deepEqual(writes, []);
    await js('piFixture.confirmSave()');
    assert.deepEqual(writes, [1]);
    await js('piFixture.verifyLibraryChange()');
    assert.deepEqual(writes, [1]);
    assert.deepEqual(violations, []);
    console.log(JSON.stringify({ mode: 'hybrid', source: localRules ? 'local rules' : 'Pi', previews, intents, forwards, cancellations, staleIgnored: true, assistantPortal: true, libraryExpired: true, writes }, null, 2));
  } finally {
    if (win && !win.isDestroyed()) win.destroy();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}

if (process.versions.electron) {
  const { app } = require('electron');
  if (!demo) setTimeout(() => { console.error('FilmLab Pi fixture timed out'); app.exit(1); }, 60000).unref();
  electronMain().then(() => app.exit(0), error => { console.error(error); app.exit(1); });
} else {
  launch().catch(error => { console.error(error); process.exitCode = 1; });
}
