const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createRequire } = require('node:module');
const { _electron } = require('playwright');

const serverRequire = createRequire(path.resolve(__dirname, '../server/package.json'));

async function run(executablePath) {
  await fs.access(executablePath);
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'fg-packaged-nas-'));
  const profile = path.join(directory, 'profile');
  const dataRoot = path.join(directory, 'library');
  const username = 'gallery-tester';
  const password = randomUUID();
  Object.assign(process.env, {
    DATA_ROOT: dataRoot, DB_PATH: path.join(dataRoot, 'film.db'),
    USER_DATA: dataRoot, LOCAL_TMP_ROOT: path.join(directory, 'tmp'),
    AUTH_ACCOUNT_FILE: path.join(dataRoot, 'account.json'), SERVER_MODE: 'nas', ALLOWED_BROWSE_PATHS: directory,
  });
  let application, listener, db;
  try {
    const express = serverRequire('express');
    const sharp = serverRequire('sharp');
    db = serverRequire('./db');
    const { runAsync, getAsync } = serverRequire('./utils/db-helpers');
    await serverRequire('./utils/run-all-migrations').runAllMigrations();
    const store = serverRequire('./utils/auth-account').createAuthStore();
    store.createAccount(password, username);
    await runAsync("INSERT INTO rolls (id,title) VALUES (1,'Smoke roll')");
    await runAsync("INSERT INTO photos (id,roll_id,filename) VALUES (1,1,'fixture.jpg')");
    const image = await sharp({create: {width: 24, height: 16, channels: 3, background: '#176992'}}).jpeg().toBuffer();
    const api = express();
    api.use(serverRequire('cors')({ origin: ['null', 'file://'], credentials: true }), express.json());
    api.use(serverRequire('./utils/auth').createAuthMiddleware({accountStore: store, allowLoopback: false}));
    api.use('/api/auth', serverRequire('./routes/auth-settings').createAuthSettingsRouter({accountStore: store}));
    api.get('/api/discover', (_req, res) => res.json({app: 'FilmGallery', mode: 'nas', capabilities: {compute: false}}));
    api.get('/uploads/fixture.jpg', (_req, res) => res.type('jpeg').send(image));
    api.use('/uploads', express.static(path.join(dataRoot, 'uploads')));
    let forbiddenIngests = 0;
    let nasStoragePosts = 0;
    let receiptChecks = 0;
    api.post(['/api/photos/30/ingest-positive', '/api/photos/31/ingest-positive'], (_req, res) => {
      forbiddenIngests++;
      res.status(500).json({error: 'Direct NAS export must not ingest into the library'});
    });
    api.use('/api/export-storage', (req, res, next) => {
      if (req.method === 'GET') receiptChecks++;
      if (req.method === 'POST' && ++nasStoragePosts === 1) {
        const json = res.json.bind(res);
        res.json = body => {
          if (!body.ok) return json(body);
          res.status(503);
          return json({ok: false, error: 'Simulated lost upload acknowledgement'});
        };
      }
      next();
    }, serverRequire('./routes/export-storage'));
    api.use('/api/presets', serverRequire('./routes/presets'));
    let failFirstDelete = true;
    api.delete('/api/photos/4', (_req, res, next) => {
      if (!failFirstDelete) return next();
      failFirstDelete = false;
      res.status(503).json({ error: 'Injected temporary failure' });
    });
    api.use('/api/photos', serverRequire('./routes/photos'));
    // Boot a real router from a durable checkpoint after publication.
    await runAsync("INSERT INTO rolls (id,title) VALUES (2,'NAS recovery roll')");
    await fs.mkdir(path.join(dataRoot, 'uploads'), {recursive: true});
    await fs.writeFile(path.join(dataRoot, 'uploads', 'nas-one.jpg'), image);
    await fs.writeFile(path.join(dataRoot, 'uploads', 'nas-two.jpg'), image);
    await runAsync("INSERT INTO photos(id,roll_id,filename,positive_rel_path) VALUES (10,2,'nas-one.jpg','nas-one.jpg'), (11,2,'nas-two.jpg','nas-two.jpg')");
    const nasDir = path.join(directory, 'nas-recovery');
    const nasUiDir = path.join(directory, 'nas-ui');
    await fs.mkdir(nasUiDir);
    const filesystemRouter = serverRequire('./routes/filesystem');
    api.use('/api/filesystem', (req, res, next) =>
      req.query.purpose === 'render-export' ? filesystemRouter(req, res, next) : next());
    api.get('/api/filesystem/roots', (_req, res) => res.json({ok: true, roots: [{name: 'Export', path: nasUiDir}]}));
    api.get('/api/filesystem/browse', (_req, res) => res.json({ok: true, path: nasUiDir, parent: null, canGoUp: false, items: []}));
    await fs.mkdir(nasDir);
    const stagePath = path.join(nasDir, '.filmgallery-nas-recovery-10.tmp');
    const firstNasFile = path.join(nasDir, 'nas-one.jpg');
    await fs.writeFile(stagePath, image);
    await fs.link(stagePath, firstNasFile);
    await serverRequire('./services/batch-job-store').save('download', {
      id: 'nas-recovery', type: 'download', downloadType: 'positive', rollId: 2,
      photoIds: [10, 11], outputDir: nasDir, exif: {enabled: false}, namingPattern: '{filename}',
      status: 'processing', total: 2, available: 2, completed: 0, failed: 0, skipped: 0,
      results: [], errors: [], items: {}, checkpoints: {10: {stagePath, outputPath: firstNasFile, attempt: 0}}
    });
    let holdSecond = false;
    api.get('/api/batch-download/single/2', (req, res, next) => {
      if (!holdSecond) return next();
      req.on('close', () => {});
    });
    const downloadRouter = serverRequire('./routes/batch-download');
    await downloadRouter.recoverJobs();
    api.use('/api/batch-download', downloadRouter);
    api.use('/api/rolls', serverRequire('./routes/rolls'));
    api.get('/api/app-config', (_req, res) => res.json({onboarding_completed: 1}));
    api.use((_req, res) => res.json([]));
    listener = await new Promise((resolve, reject) => {
      const service = api.listen(0, '127.0.0.1', () => resolve(service));
      service.on('error', reject);
    });
    const base = 'http://127.0.0.1:' + listener.address().port;
    await fs.mkdir(profile);
    await fs.writeFile(path.join(profile, 'config.json'), JSON.stringify({serverMode: 'hybrid', apiBase: base}));
    const env = {...process.env, ELECTRON_ENABLE_LOGGING: '1'};
    delete env.ELECTRON_RUN_AS_NODE;
    delete env.ELECTRON_DEV;
    application = await _electron.launch({
      executablePath, args: ['--user-data-dir=' + profile], env, timeout: 30000,
    });
    let page = await application.firstWindow({timeout: 30000});
    page.setDefaultTimeout(15000);
    async function login() {
      await page.locator('input[autocomplete=username]').fill(username);
      await page.locator('input[type=password]').fill(password);
      await page.locator('input[type=password]').press('Enter');
      await page.waitForFunction(base => !!localStorage.getItem(`__fg_auth_token:${encodeURIComponent(base.replace(/\/+$/, ''))}`), base, {timeout: 15000});
      await page.locator('input[autocomplete=username]').waitFor({state: 'detached'});
    }
    console.log('SMOKE: launched');
    await page.getByRole('button', {name: '服务器连接设置'}).click();
    await page.getByRole('button', {name: '返回登录'}).click();
    await login();
    assert.equal(await page.evaluate(() => window.__electron.serverMode), 'hybrid');
    let nasJob;
    for (let attempt = 0; attempt < 100; attempt++) {
      nasJob = await serverRequire('./services/batch-job-store').get('download', 'nas-recovery');
      if (nasJob.status !== 'processing') break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.equal(nasJob.status, 'completed', JSON.stringify(nasJob));
    assert.deepEqual((await fs.readdir(nasDir)).sort(), ['nas-one.jpg', 'nas-two.jpg']);
    console.log('PASS NAS persisted checkpoint recovered without duplicate');
    await page.evaluate(() => { location.hash = '/rolls/2'; });
    await page.getByRole('button', {name: 'Batch', exact: true}).click();
    await page.getByRole('menuitem', {name: /Batch Download/}).click();
    await page.getByText('导出到 NAS', {exact: true}).click();
    await page.getByRole('button', {name: '选择...'}).click();
    await page.getByRole('button', {name: '选择当前目录'}).click();
    await page.getByRole('button', {name: '开始下载'}).click();
    await page.getByText('批量下载进度').waitFor();
    await page.waitForFunction(() => {
      const value = localStorage.getItem('__fg_background_jobs:batch-download');
      return value && JSON.parse(value).some(item => String(item.rollId) === '2');
    });
    await page.getByRole('button', {name: '×'}).click();

    const result = await page.evaluate((base) => window.__electron.filmlabGpuProcess({
      photoId: 1, imageUrl: base + '/uploads/fixture.jpg', apiBase: base,
      authToken: localStorage.getItem(`__fg_auth_token:${encodeURIComponent(base.replace(/\/+$/, ''))}`),
      params: {inverted: false, exposure: 0, contrast: 0},
    }), base);
    assert.ok(result?.ok, result?.error || 'Hybrid render failed');
    const photo = await getAsync('SELECT positive_rel_path FROM photos WHERE id=1');
    assert.ok(photo?.positive_rel_path);
    const metadata = await sharp(path.join(dataRoot, 'uploads', photo.positive_rel_path)).metadata();
    assert.equal(metadata.format, 'jpeg');
    assert.equal(metadata.width, 24);
    assert.equal(metadata.height, 16);

    async function chooseExportDirectory(name) {
      const chosenDir = path.join(directory, name);
      await fs.mkdir(chosenDir);
      await application.evaluate(({dialog}, dir) => {
        dialog.showOpenDialog = async () => ({canceled: false, filePaths: [dir]});
      }, chosenDir);
      return page.evaluate(() => window.__electron.selectDirectory());
    }
    console.log('SMOKE: hybrid render');
    const firstDirectory = await chooseExportDirectory('exports');
    async function downloadPositive(outputDir) {
      const exported = await page.evaluate(args => window.__electron.filmlabDownloadPhoto(args), {
        outputDir, photoId: 1, type: 'positive', exif: false, downloadId: randomUUID(),
      });
      assert.ok(exported?.ok, exported?.error || 'Desktop download failed');
      return exported.filePath;
    }
    const stored = await fs.readFile(path.join(dataRoot, 'uploads', photo.positive_rel_path));
    const firstExport = await downloadPositive(firstDirectory);
    assert.deepEqual(await fs.readFile(firstExport), stored);
    await fs.writeFile(firstExport, 'keep existing file');
    const otherDirectory = await chooseExportDirectory('another-export');
    const [secondExport, otherExport] = await Promise.all([
      downloadPositive(firstDirectory), downloadPositive(otherDirectory),
    ]);
    assert.equal(path.dirname(otherExport), otherDirectory);
    assert.deepEqual(await fs.readFile(otherExport), stored);
    assert.notEqual(firstExport, secondExport);
    assert.equal(await fs.readFile(firstExport, 'utf8'), 'keep existing file');
    assert.deepEqual(await fs.readFile(secondExport), stored);

    console.log('SMOKE: desktop export');
    await runAsync("INSERT INTO photos(id,roll_id,filename,negative_rel_path) VALUES (2,1,'negative.jpg','fixture.jpg')");
    await page.evaluate(() => { location.hash = '/rolls/1'; });
    await page.getByRole('button', {name: 'Select', exact: true}).click();
    await page.getByRole('button', {name: 'Selection actions'}).click();
    await page.getByRole('menuitem', {name: 'Select current view (1)'}).click();
    await page.getByRole('button', {name: 'Selected 1', exact: true}).waitFor();
    await page.getByRole('button', {name: 'Selection actions'}).click();
    await page.getByRole('menuitem', {name: 'Select entire roll (2)'}).click();
    await page.getByRole('button', {name: 'Selected 2 (1 outside this view)'}).waitFor();
    await page.getByRole('button', {name: 'Negative', exact: true}).click();
    await page.getByRole('button', {name: 'Selected 0', exact: true}).waitFor();

    console.log('SMOKE: selection');
    // Real UI job, interrupted while the second image request is still in flight.
    await runAsync("UPDATE photos SET positive_rel_path = ? WHERE id = 2", [photo.positive_rel_path]);
    await fs.writeFile(path.join(dataRoot, 'uploads', 'third.jpg'), stored);
    await runAsync("INSERT INTO photos(id,roll_id,filename,positive_rel_path) VALUES (5,1,'third.jpg','third.jpg')");
    holdSecond = true;
    const recoveryDirectory = path.join(directory, 'recovery-export');
    await fs.mkdir(recoveryDirectory);
    await page.reload();
    async function openBatchDownload(roll = 1) {
      await page.evaluate(id => { location.hash = '/rolls/' + id; }, roll);
      await page.getByRole('button', {name: 'Batch', exact: true}).click();
      await page.getByRole('menuitem', {name: /Batch Download/}).click();
      await page.getByRole('heading', {name: '批量下载', exact: true}).waitFor();
    }
    console.log('SMOKE: opened download');
    await openBatchDownload();
    await application.evaluate(({dialog}, dir) => { dialog.showOpenDialog = async () => ({canceled: false, filePaths: [dir]}); }, recoveryDirectory);
    await page.getByRole('button', {name: '选择...'}).click();
    console.log('SMOKE: started download');
    await page.getByRole('button', {name: '开始下载'}).click();
    await page.waitForFunction(() => Object.keys(localStorage).some(k => {
      if (!k.startsWith('__fg_local_download:')) return false;
      const job = JSON.parse(localStorage.getItem(k));
      return job.results?.length === 1 && job.current?.photoId === 2;
    }), null, {timeout: 30000});
    assert.equal((await fs.readdir(recoveryDirectory)).filter(name => !name.endsWith('.part')).length, 1);
    await runAsync("INSERT INTO rolls (id,title) VALUES (3,'Render recovery')");
    await runAsync(`INSERT INTO photos(id,roll_id,filename,original_rel_path,positive_rel_path) VALUES
      (20,3,'finished.jpg','fixture.jpg','finished.jpg'),
      (21,3,'uncertain.jpg','fixture.jpg',NULL),
      (22,3,'pending.jpg','fixture.jpg',NULL)`);
    const renderKey = await page.evaluate(base => {
      const session = localStorage.getItem(`__fg_auth_session:${encodeURIComponent(base)}`);
      if (!session) throw new Error('Missing fixture session');
      const key = `__fg_local_job:batch-render-local:${encodeURIComponent(base)}:${session}:3`;
      localStorage.setItem(key, JSON.stringify({
        rollId: 3, outputMode: 'library', format: 'jpeg', quality: 95, scope: 'all', paramsSource: 'custom',
        params: { inverted: false, exposure: 0 }, photoIds: [20,21,22], items: [{ photoId: 20, status: 'completed' }],
        inFlightPhotoIds: [21], status: 'processing',
      }));
      return key;
    }, base);
    console.log('SMOKE: interrupted');
    await application.close(); application = null;
    holdSecond = false;
    application = await _electron.launch({executablePath, args: ['--user-data-dir=' + profile], env, timeout: 30000});
    page = await application.firstWindow({timeout: 30000});
    page.setDefaultTimeout(15000);
    await application.evaluate(({dialog}, dir) => { dialog.showOpenDialog = async () => ({canceled: false, filePaths: [dir]}); }, recoveryDirectory);
    await openBatchDownload(2);
    await page.getByText('批量下载进度').waitFor();
    console.log('PASS NAS job reappeared in original roll after packaged restart');
    await page.getByRole('button', {name: '×'}).click();
    await openBatchDownload();
    await page.getByText(/发现上次中断的本机下载/).waitFor();
    await page.getByRole('button', {name: '跳过此照片并继续'}).click();
    await page.waitForFunction(() => Object.keys(localStorage).some(k => {
      if (!k.startsWith('__fg_local_download:')) return false;
      const job = JSON.parse(localStorage.getItem(k));
      return job.status === 'partial' && job.results?.length === 2 && job.errors?.some(e => e.photoId === 2);
    }), null, {timeout: 30000});
    const recoveryFiles = (await fs.readdir(recoveryDirectory)).filter(name => !name.endsWith('.part'));
    assert.equal(recoveryFiles.length, 2);
    assert.ok(!recoveryFiles.some(name => / \(1\)/.test(name)), `unexpected duplicate: ${recoveryFiles}`);
    console.log('PASS packaged local job interruption, restart, explicit skip and resume');
    await page.getByRole('button', {name: '×'}).click();
    await page.evaluate(() => { location.hash = '/rolls/3'; });
    await page.getByRole('button', {name: 'Batch', exact: true}).click();
    await page.getByRole('menuitem', {name: /Batch Render/}).click();
    await page.getByRole('button', {name: '确认重试 1 张结果不确定照片'}).waitFor();
    await page.getByRole('button', {name: '继续 1 张未处理照片'}).click();
    await page.waitForFunction(key => {
      const job = JSON.parse(localStorage.getItem(key) || 'null');
      return job?.items.some(item => item.photoId === 22);
    }, renderKey, {timeout: 30000});
    const resumedItem = await page.evaluate(key => JSON.parse(localStorage.getItem(key)).items.find(item => item.photoId === 22), renderKey);
    assert.equal(resumedItem.status, 'completed', resumedItem.error);
    assert.equal((await getAsync('SELECT positive_rel_path FROM photos WHERE id=20')).positive_rel_path, 'finished.jpg');
    assert.equal((await getAsync('SELECT positive_rel_path FROM photos WHERE id=21')).positive_rel_path, null);
    const resumedPhoto = await getAsync('SELECT positive_rel_path FROM photos WHERE id=22');
    assert.equal((await sharp(path.join(dataRoot, 'uploads', resumedPhoto.positive_rel_path)).metadata()).format, 'jpeg');
    console.log('PASS packaged hybrid render resumed only pending frame');

    // Exercise the packaged GUI's direct NAS path with a photo that already
    // has a positive: neither the record nor any library files may change.
    const directDir = path.join(directory, 'nas-direct');
    await fs.mkdir(directDir);
    process.env.ALLOWED_BROWSE_PATHS = directDir;
    const originalFile = path.join(dataRoot, 'uploads', 'direct-original.jpg');
    const positiveFile = path.join(dataRoot, 'uploads', 'direct-positive.jpg');
    const thumbFile = path.join(dataRoot, 'uploads', 'direct-thumb.jpg');
    const originalBytes = await sharp({create: {width: 31, height: 19, channels: 3, background: '#73512a'}}).jpeg().toBuffer();
    const positiveBytes = await sharp({create: {width: 9, height: 7, channels: 3, background: '#25b578'}}).jpeg().toBuffer();
    const thumbBytes = Buffer.from('unchanged thumbnail sentinel');
    await fs.writeFile(originalFile, originalBytes);
    await fs.writeFile(positiveFile, positiveBytes);
    await fs.writeFile(thumbFile, thumbBytes);
    await runAsync("INSERT INTO rolls (id,title) VALUES (4,'Direct NAS export')");
    await runAsync("INSERT INTO photos (id,roll_id,filename,original_rel_path,positive_rel_path,thumb_rel_path,caption) VALUES (30,4,'direct-original.jpg','direct-original.jpg','direct-positive.jpg','direct-thumb.jpg','unchanged sentinel')");
    await runAsync('INSERT INTO presets (name,category,description,params,params_json) VALUES (?,?,?,?,?)', [
      'Direct NAS smoke preset', 'custom', 'real export preset', '{}', JSON.stringify({inverted: false, exposure: 0.5, contrast: 0})
    ]);
    const rowBefore = await getAsync('SELECT * FROM photos WHERE id=30');
    const collisionFile = path.join(directDir, 'filmlab_30.jpg');
    const collisionBytes = Buffer.from('existing NAS file sentinel');
    await fs.writeFile(collisionFile, collisionBytes);
    await page.evaluate(() => { location.hash = '/rolls/4'; });
    await page.reload();
    await page.getByRole('button', {name: 'Batch', exact: true}).click();
    await page.getByRole('menuitem', {name: /Batch Render/}).click();
    await page.getByText('渲染后导出到 NAS', {exact: true}).click();
    await page.getByRole('button', {name: '选择...'}).click();
    await page.getByText('nas-direct', {exact: true}).click();
    await page.getByRole('button', {name: '选择当前目录'}).click();
    await page.getByText(/所有照片 \(1 张\)/).click();
    const presetOption = page.getByRole('option', {name: 'Direct NAS smoke preset'});
    await presetOption.waitFor({state: 'attached'});
    await presetOption.locator('..').selectOption({label: 'Direct NAS smoke preset'});
    await page.getByRole('button', {name: '开始渲染'}).click();
    await page.waitForFunction(() => Object.keys(localStorage).some(k => {
      if (!k.startsWith('__fg_local_job:batch-render-local:') || !k.endsWith(':4')) return false;
      const job = JSON.parse(localStorage.getItem(k));
      return job.status === 'completed' || job.status === 'partial';
    }), null, {timeout: 60000});
    const directJob = await page.evaluate(() => {
      const key = Object.keys(localStorage).find(k => k.startsWith('__fg_local_job:batch-render-local:') && k.endsWith(':4'));
      return JSON.parse(localStorage.getItem(key));
    });
    assert.equal(directJob.status, 'completed', JSON.stringify(directJob));
    assert.equal(directJob.items.length, 1);
    assert.equal(directJob.items[0].status, 'completed', JSON.stringify(directJob));
    assert.equal(nasStoragePosts, 1, 'expected one real NAS storage upload');
    assert.ok(receiptChecks >= 2, 'expected a receipt lookup after the lost acknowledgement');
    assert.equal(forbiddenIngests, 0, 'direct NAS export attempted library ingest');
    assert.deepEqual(await getAsync('SELECT * FROM photos WHERE id=30'), rowBefore);
    assert.deepEqual(await fs.readFile(originalFile), originalBytes);
    assert.deepEqual(await fs.readFile(positiveFile), positiveBytes);
    assert.deepEqual(await fs.readFile(thumbFile), thumbBytes);
    assert.deepEqual(await fs.readFile(collisionFile), collisionBytes);
    const directResult = directJob.items[0].filePath;
    assert.equal(await fs.realpath(path.dirname(directResult)), await fs.realpath(directDir));
    assert.equal(path.basename(directResult), 'filmlab_30 (1).jpg');
    const directBytes = await fs.readFile(directResult);
    const directMetadata = await sharp(directBytes).metadata();
    assert.equal(directMetadata.format, 'jpeg');
    assert.equal(directMetadata.width, 31);
    assert.equal(directMetadata.height, 19);
    assert.notDeepEqual(directBytes, originalBytes);
    assert.notDeepEqual(directBytes, positiveBytes);
    assert.deepEqual((await fs.readdir(directDir)).sort(), ['filmlab_30 (1).jpg', 'filmlab_30.jpg']);
    console.log('PASS packaged direct NAS render preserves library and existing destination');

    await runAsync("INSERT INTO rolls (id,title) VALUES (5,'CPU NAS export')");
    await runAsync("INSERT INTO photos (id,roll_id,filename,original_rel_path) VALUES (31,5,'cpu.jpg','direct-original.jpg')");
    await page.evaluate(() => { location.hash = '/rolls/5'; });
    await page.reload();
    await page.getByRole('button', {name: 'Batch', exact: true}).click();
    await page.getByRole('menuitem', {name: /Batch Render/}).click();
    await page.getByText('渲染后导出到 NAS', {exact: true}).click();
    await page.getByRole('button', {name: '选择...'}).click();
    await page.getByText('nas-direct', {exact: true}).click();
    await page.getByRole('button', {name: '选择当前目录'}).click();
    await page.getByRole('combobox').filter({has: page.getByRole('option', {name: /PNG/})}).selectOption('tiff16');
    await page.getByRole('button', {name: '开始渲染'}).click();
    const pngResult = await page.waitForFunction(() => {
      const key = Object.keys(localStorage).find(k => k.startsWith('__fg_local_job:batch-render-local:') && k.endsWith(':5'));
      const job = key && JSON.parse(localStorage.getItem(key));
      return job && ['completed', 'partial'].includes(job.status) && job.items[0];
    }, null, {timeout: 60000});
    const pngItem = await pngResult.jsonValue();
    assert.equal(pngItem.status, 'completed', JSON.stringify(pngItem));
    assert.match(pngItem.warning, /PNG/i);
    assert.equal(path.basename(pngItem.filePath), 'filmlab_31.png');
    const png = await sharp(pngItem.filePath).metadata();
    assert.deepEqual([png.format, png.width, png.height], ['png', 31, 19]);
    assert.equal(forbiddenIngests, 0);
    assert.equal((await getAsync('SELECT positive_rel_path FROM photos WHERE id=31')).positive_rel_path, null);
    console.log('PASS packaged CPU exports full-resolution PNG and records TIFF16 fallback');

    async function openSecurity() {
      await page.evaluate(() => { location.hash = '/settings'; });
      await page.getByRole('tab', {name: '安全'}).click();
      await page.getByRole('button', {name: '退出登录'}).waitFor();
    }
    await openSecurity();
    await page.getByRole('button', {name: '退出登录'}).click();
    await login();
    await openSecurity();
    await page.getByRole('tab').first().click();
    store.revokeSession(await page.evaluate(base => localStorage.getItem(`__fg_auth_token:${encodeURIComponent(base.replace(/\/+$/, ''))}`), base));
    await page.evaluate(base => fetch(base + '/api/photos/single/1').then(r => r.status), base);
    await login();
    await runAsync("INSERT INTO photos(id,filename,original_filename,source_type,caption,thumb_rel_path) VALUES (3,'one.jpg','DSC_0001.JPG','digital','River','fixture.jpg'),(4,'two.jpg','DSC_0002.JPG','digital','Bridge','fixture.jpg')");
    await page.evaluate(() => window.dispatchEvent(new CustomEvent('fg-set-workspace-mode', {detail: 'digital'})));
    await page.evaluate(() => { location.hash = '/library'; });
    await page.getByRole('button', {name: 'Select', exact: true}).click();
    await page.getByAltText('River', {exact: true}).click();
    await page.getByText('1 selected', {exact: true}).waitFor();
    await page.getByPlaceholder('Search photos').fill('DSC_0002');
    await page.getByAltText('River', {exact: true}).waitFor({state: 'detached'});
    await page.getByText('1 selected', {exact: true}).waitFor({state: 'detached'});
    await page.getByAltText('Bridge', {exact: true}).waitFor();
    await page.getByPlaceholder('Search photos').fill('');
    await page.getByAltText('River', {exact: true}).click();
    await page.getByAltText('Bridge', {exact: true}).click();
    await page.getByText('2 selected', {exact: true}).waitFor();
    page.once('dialog', dialog => dialog.accept());
    await page.getByRole('button', {name: 'Delete', exact: true}).click();
    await page.getByRole('alert').filter({hasText: 'Removed 1 of 2 photos'}).waitFor();
    await page.getByText('1 selected', {exact: true}).waitFor();
    page.once('dialog', dialog => dialog.accept());
    await page.getByRole('button', {name: 'Delete', exact: true}).click();
    await page.getByText('1 selected', {exact: true}).waitFor({state: 'detached'});
    const removed = await getAsync('SELECT count(*) AS n FROM photos WHERE id IN (3,4) AND deleted_at IS NOT NULL');
    assert.equal(removed.n, 2);
    console.log('PASS packaged window, scoped selection, logout, session expiry, login, hybrid render, stored NAS JPEG, non-overwriting desktop downloads and partial delete retry');
  } finally {
    if (application) await application.close();
    if (listener) await new Promise(resolve => { listener.close(resolve); listener.closeAllConnections(); });
    if (db) {
      await serverRequire('./utils/prepared-statements').finalizeAll();
      await new Promise((resolve, reject) => db.close(error => error ? reject(error) : resolve()));
    }
    await fs.rm(directory, {recursive: true, force: true, maxRetries: 5, retryDelay: 250});
  }
}
if (!process.argv[2]) throw new Error('Pass the path to the unpacked client executable');
run(path.resolve(process.argv[2])).catch(error => { console.error(error); process.exitCode = 1; });

