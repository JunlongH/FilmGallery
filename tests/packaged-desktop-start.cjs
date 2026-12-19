const assert = require('node:assert/strict');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { _electron } = require('playwright');

async function run(executablePath, variant) {
  assert.ok(executablePath && path.isAbsolute(executablePath), 'Pass an absolute path to the packaged executable');
  assert.ok(['dist_v9', 'dist_v9_client'].includes(variant), 'Expected dist_v9 or dist_v9_client');
  await fs.access(executablePath);
  const clientOnly = variant === 'dist_v9_client';
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fg-desktop-start-'));
  const profile = path.join(root, 'profile');
  const library = path.join(root, 'library');
  let application, fixture, apiBase;
  try {
    await Promise.all([fs.mkdir(profile), fs.mkdir(library)]);
    if (clientOnly) {
      fixture = http.createServer((req, res) => {
        res.setHeader('Access-Control-Allow-Origin', req.headers.origin === 'file://' ? 'file://' : 'null');
        res.setHeader('Access-Control-Allow-Credentials', 'true');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
        res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
        if (req.method === 'OPTIONS') return res.writeHead(204).end();
        if (req.url !== '/api/auth/status') return res.writeHead(404).end();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, configured: true, can_setup: false }));
      });
      fixture.listen(0, '127.0.0.1');
      await once(fixture, 'listening');
      apiBase = 'http://127.0.0.1:' + fixture.address().port;
      await fs.writeFile(path.join(profile, 'config.json'), JSON.stringify({ serverMode: 'remote', apiBase }));
    }
    const env = {
      ...process.env,
      DATA_ROOT: library,
      DB_PATH: path.join(library, 'film.db'),
      AUTH_ACCOUNT_FILE: path.join(library, 'auth-account.json'),
      LOCAL_TMP_ROOT: path.join(root, 'tmp'),
      FG_TLS_DISABLE: '1',
      FG_LAN_HTTP: '0',
    };
    for (const key of ['NODE_PATH', 'ELECTRON_DEV', 'ELECTRON_RUN_AS_NODE', 'ELECTRON_API_BASE',
      'FG_ADMIN_PASSWORD', 'SERVER_MODE', 'UPLOADS_ROOT', 'PORT']) delete env[key];
    application = await _electron.launch({
      executablePath, env, timeout: 30000,
      args: ['--user-data-dir=' + profile, '--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'],
    });
    assert.equal(await application.evaluate(({ app }) => app.isPackaged), true);
    const page = await application.firstWindow({ timeout: 30000 });
    page.on('pageerror', err => console.error('Renderer error:', err.message));
    page.setDefaultTimeout(30000);
    await Promise.all([
      page.locator('input[autocomplete="username"]').waitFor({ state: 'visible' }),
      page.locator('input[type="password"]').waitFor({ state: 'visible' }),
      page.waitForFunction(() => document.visibilityState === 'visible'),
    ]);
    assert.match(page.url(), /^file:.*\/app\.asar\/client\/build\/index\.html/);
    const win = await application.browserWindow(page);
    const deadline = Date.now() + 15000;
    while (!(await win.evaluate(window => window.isVisible()))) {
      assert.ok(Date.now() < deadline, 'Main window never became visible');
      await delay(100);
    }
    const bridge = await page.evaluate(() => ({ mode: window.__electron.serverMode, base: window.__electron.API_BASE }));
    assert.equal(bridge.mode, clientOnly ? 'remote' : 'local');
    if (clientOnly) {
      assert.equal(bridge.base, apiBase);
    } else {
      assert.match(bridge.base, /^http:\/\/127\.0\.0\.1:\d+$/);
      assert.ok((await fs.stat(env.DB_PATH)).size > 0, 'Embedded database is empty');
    }
    console.log('PASS packaged startup', variant, bridge.mode, 'visible login window');
  } catch (err) {
    for (const file of ['electron-main.log', 'server-err.log']) {
      const tail = await fs.readFile(path.join(profile, file), 'utf8').catch(() => '');
      if (tail) console.error(file, tail.slice(-1800));
    }
    throw err;
  } finally {
    try {
      if (application) await application.close();
    } finally {
      if (fixture) {
        fixture.closeAllConnections();
        fixture.close();
      }
      await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 });
    }
  }
}

setTimeout(() => {
  console.error('Packaged startup exceeded 120 seconds');
  process.exit(1);
}, 120000).unref();
run(process.argv[2], process.argv[3]).catch(err => {
  console.error(err);
  process.exitCode = 1;
});
