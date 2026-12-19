const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { spawn, execFileSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');

const root = path.resolve(__dirname, '../..');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const year = new Date().getFullYear() - 1;
const camera = 'Fixture, Camera';

async function runGallery() {
  const tempRoot = fs.realpathSync(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(tempRoot, 'fg-selection-'));
  const env = process.env;
  Object.assign(env, { DATA_ROOT: dir, DB_PATH: path.join(dir, 'film.db'), SERVER_MODE: 'nas',
    LOCAL_TMP_ROOT: dir, AI_API_KEY: 'fixture-only', AI_TEXT_MODEL: 'fixture', AI_ENABLED: '1' });
  const token = randomUUID();
  const app = require('../../server/node_modules/express')();
  let server, db, child;
  try {
    const build = path.join(dir, 'build');
    execFileSync(process.execPath, [path.join(root, 'client/node_modules/vite/bin/vite.js'), 'build', '--outDir', build],
      { cwd: path.join(root, 'client'), stdio: 'pipe', windowsHide: true });
    assert.equal(require('../../server/config/db-config').getDbPath(), env.DB_PATH);
    db = require('../../server/db');
    const { runAsync, getAsync, allAsync } = require('../../server/utils/db-helpers');
    const migrations = await require('../../server/utils/run-all-migrations').runAllMigrations();
    assert.equal(migrations.failed, 0);
    await runAsync('CREATE TABLE IF NOT EXISTS ai_config (id INTEGER PRIMARY KEY, monthly_tokens_used INTEGER, budget_reset_at TEXT, updated_at TEXT, engine TEXT, api_base_url TEXT, api_key TEXT)');
    await runAsync("INSERT INTO ai_config (id, engine) VALUES (1, 'legacy') ON CONFLICT(id) DO UPDATE SET engine=excluded.engine");
    await runAsync('CREATE TABLE IF NOT EXISTS ai_models (id INTEGER PRIMARY KEY, model_id TEXT, api_key TEXT, api_base_url TEXT, enabled INTEGER, is_default_text INTEGER, sort_order INTEGER)');
    await runAsync("INSERT INTO albums (id,title) VALUES (1,'Fixture Album'),(2,'Existing')");
    for (let i = 1; i <= 34; i++) {
      await runAsync('INSERT INTO photos (id,filename,caption,source_type,camera,date_taken,deleted_at) VALUES (?,?,?,?,?,?,?)',
        [i, i + '.jpg', 'fixture ' + i, 'digital', i === 31 ? 'Other' : camera,
          (i === 32 ? year - 1 : year) + '-02-02', i === 34 ? '2026-05-01' : null]);
    }
    await runAsync('INSERT INTO album_photos (album_id,photo_id,sort_order) VALUES (2,33,0)');
    const express = require('../../server/node_modules/express');
    app.use(express.json());
    let droppedReplies = 0;
    const configurationWrites = [];
    app.use('/api', (req, res, next) => {
      if (req.get('Authorization') !== 'Bearer ' + token) return res.sendStatus(401);
      req.auth = { token };
      if (req.method === 'PUT' && req.path === '/ai/config') configurationWrites.push(Object.keys(req.body));
      if (req.method === 'POST' && req.path.endsWith('/confirm')) {
        res.json = () => {
          droppedReplies++;
          res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': 1024 });
          res.write('{');
          setTimeout(() => res.destroy(), 20);
        };
      }
      next();
    });
    const calls = [];
    app.post('/fixture/v1/chat/completions', (req, res) => {
      const content = req.body.messages.find(message => message.role === 'user').content;
      const frame = JSON.parse(Array.isArray(content) ? content.map(part => part.text).join('') : content);
      calls.push(frame);
      const action = JSON.stringify(frame).includes('去年') ? 'find_unfiled_by_camera' : 'review_selected_album';
      assert.deepEqual(req.body.tools.map(tool => tool.function.name), ['propose_ui_action']);
      const tool = { index: 0, id: 'proposal', type: 'function',
        function: { name: 'propose_ui_action', arguments: JSON.stringify({ action }) } };
      const chunk = (delta, finish_reason) => JSON.stringify({ id: 'fixture', model: 'fixture', object: 'chat.completion.chunk',
        choices: [{ index: 0, delta, finish_reason }] });
      res.type('text/event-stream');
      res.end('data: ' + chunk({ role: 'assistant', tool_calls: [tool] }, null) + '\n\ndata: ' +
        chunk({}, 'tool_calls') + '\n\ndata: [DONE]\n\n');
    });
    app.use('/api/photos', require('../../server/routes/photos'));
    app.use('/api/albums', require('../../server/routes/albums'));
    app.get('/api/ai/*', (req, res, next) => req.path === '/api/ai/config' ? next() : res.json([]));
    app.use('/api/ai', require('../../server/routes/ai-chat'));
    app.get('/api/app-config', (_req, res) => res.json({ onboarding_completed: 1 }));
    app.get('/api/*', (_req, res) => res.json([]));
    app.get('/', (_req, res) => {
      const setup = '<script>window.__electron={API_BASE:location.origin};localStorage.setItem("__fg_auth_token:"+encodeURIComponent(location.origin),'
        + JSON.stringify(token) + ');localStorage.setItem("fg-workspace-mode","digital");</script>';
      res.type('html').send(fs.readFileSync(path.join(build, 'index.html'), 'utf8').replace('<head>', '<head>' + setup));
    });
    app.use(express.static(build));
    app.use(require('../../server/middleware/error-handler').errorHandler);
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const origin = 'http://127.0.0.1:' + server.address().port;
    env.AI_API_BASE_URL = origin + '/fixture/v1';
    const childEnv = { ...env, FG_LIBRARY_FIXTURE: origin, FG_LIBRARY_PROFILE: path.join(dir, 'profile') };
    delete childEnv.ELECTRON_RUN_AS_NODE;
    child = spawn(require('electron'), [__filename, '--user-data-dir=' + childEnv.FG_LIBRARY_PROFILE],
      { env: childEnv, stdio: 'inherit', windowsHide: true });
    const [code] = await once(child, 'exit');
    assert.equal(code, 0);
    assert.deepEqual(configurationWrites, [['api_base_url', 'expected_api_base_url']]);
    assert.equal(calls.length, 3);
    assert.ok(droppedReplies >= 1);
    assert.ok(calls.every(frame => !JSON.stringify(frame).includes('fixture 30')));
    const membership = await allAsync('SELECT photo_id FROM album_photos WHERE album_id=1 ORDER BY photo_id');
    assert.deepEqual(membership.map(row => row.photo_id), Array.from({ length: 30 }, (_, i) => i + 1));
    assert.equal((await getAsync('SELECT COUNT(*) AS n FROM album_operations')).n, 1);
    console.log('Verified Pi tool calls with an old gallery setting, camera/year/unfiled search, 30 frozen IDs, manual confirmation and recovery after losing the committed reply.');
  } finally {
    if (child && child.exitCode === null) child.kill();
    if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
    if (db) {
      await require('../../server/utils/prepared-statements').finalizeAllWithCheckpoint();
      await new Promise((resolve, reject) => db.close(error => error ? reject(error) : resolve()));
    }
    if (path.dirname(dir) === tempRoot && path.basename(dir).startsWith('fg-selection-')) {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 });
    }
  }
}

async function driveClient() {
  const { app, BrowserWindow } = require('electron');
  const origin = process.env.FG_LIBRARY_FIXTURE;
  if (new URL(origin).hostname !== '127.0.0.1' || !process.env.FG_LIBRARY_PROFILE) throw new Error('Use the Node fixture launcher');
  app.setPath('userData', process.env.FG_LIBRARY_PROFILE);
  app.disableHardwareAcceleration();
  await app.whenReady();
  const win = new BrowserWindow({ show: false, width: 1400, height: 1000, webPreferences: { sandbox: true } });
  const wc = win.webContents;
  wc.session.webRequest.onBeforeRequest((request, done) => done({ cancel:
    /^https?:/.test(request.url) && new URL(request.url).origin !== origin }));
  const js = expr => wc.executeJavaScript(expr);
  async function wait(expr) {
    for (let i = 0; i < 160; i++) { if (await js(expr)) return; await delay(60); }
    throw new Error('Missing ' + expr + ' ' + await js('document.body.innerText.slice(-1200)'));
  }
  const button = name => "[...document.querySelectorAll('button')].find(b=>b.textContent.trim()===" + JSON.stringify(name) + ')';
  const click = async expr => { await wait('!!(' + expr + ')'); await js(expr + '.click()'); };
  async function send(text) {
    await js("(()=>{const el=document.querySelector('#agent-ui-command'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(el,"
      + JSON.stringify(text) + "); el.dispatchEvent(new Event('input',{bubbles:true}));})()");
    const submit = "document.querySelector('section[aria-label=\"界面操作\"] button[type=submit]')";
    await wait('!' + submit + '.disabled');
    await js(submit + '.click()');
  }
  try {
    await win.loadURL(origin + '/#/settings');
    await click(button('AI 助手'));
    const endpoint = "document.querySelector('input[aria-label=\"API 端点\"]')";
    await wait("!!" + endpoint);
    assert.equal(await js("document.querySelector('select[aria-label=界面操作规划器]') === null"), true);
    async function inputAddress(address) {
      await js("(()=>{const el=" + endpoint + "; Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(el,"
        + JSON.stringify(address) + "); el.dispatchEvent(new Event('input',{bubbles:true}));})()");
    }
    await inputAddress('incomplete');
    await click(button('保存连接'));
    await wait("document.body.innerText.includes('请输入完整的 HTTP')");
    await inputAddress(origin + '/fixture/draft');
    await click(button('保存连接'));
    await wait(endpoint + ".value===" + JSON.stringify(origin + '/fixture/v1') + " && !" + endpoint + ".disabled");
    await win.loadURL(origin + '/#/library');
    await wait("document.body.innerText.includes('33 photos')");
    await js("window.dispatchEvent(new KeyboardEvent('keydown',{key:'a',ctrlKey:true,shiftKey:true}))");
    await click(button('界面操作'));
    await wait("document.querySelector('#agent-ui-command') && document.body.innerText.includes('数码图库筛选')");
    await send('找出去年用 ' + camera + ' 拍、还没整理进相册的照片');
    await wait("document.body.innerText.includes('30 / 30 loaded')");
    await click(button('Select'));
    await wait("document.querySelectorAll('[data-selection-index]').length===30");
    await js("document.querySelector('[data-selection-index=\"0\"]').click()");
    await js("document.querySelector('[data-selection-index=\"29\"]').dispatchEvent(new MouseEvent('click',{bubbles:true,shiftKey:true}))");
    await wait("document.body.innerText.includes('30 selected') && document.body.innerText.includes('数码图库选区')");
    await send('把刚才选中的 31 张加进相册');
    await wait("document.body.innerText.includes('指令中是 31 张，当前选中了 30 张')");
    assert.equal(await js("document.querySelector('[role=dialog]') === null"), true);
    await send('把刚才选中的 30 张加进相册');
    await wait("document.body.innerText.includes('已固定 30 张')");
    await click(button('Fixture Album · #1'));
    await click(button('确认将 30 张加入相册'));
    await wait("document.body.innerText.includes('结果未知')");
    assert.equal(await js(button('确认将 30 张加入相册') + ' == null'), true);
    const reloaded = once(wc, 'did-finish-load');
    wc.reload();
    await reloaded;
    await click(button('相册操作记录'));
    await click("[...document.querySelectorAll('button')].find(b=>b.textContent.includes('Fixture Album') && b.textContent.includes('已提交'))");
    await wait("document.querySelectorAll('[role=dialog] li').length===30");
    assert.ok(await js("[...document.querySelectorAll('[role=dialog] li')].every(el=>el.textContent.includes('本次新增'))"));
  } finally {
    win.destroy();
  }
}

if (process.versions.electron) {
  const { app } = require('electron');
  const timer = setTimeout(() => app.exit(1), 75_000);
  driveClient().then(() => { clearTimeout(timer); app.exit(0); }, error => { console.error(error); app.exit(1); });
} else {
  runGallery().catch(error => { console.error(error); process.exitCode = 1; });
}
