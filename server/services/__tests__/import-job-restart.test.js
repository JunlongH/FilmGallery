const { execFile } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');

const exec = promisify(execFile);
const cwd = path.resolve(__dirname, '../../..');
const start = `
const { runAsync } = require('./server/utils/db-helpers');
const path = require('node:path');
const image = path.join(process.env.DATA_ROOT, 'scan.jpg');
const sharp = require('./server/node_modules/sharp');
async function main() {
  await require('./server/utils/run-all-migrations').runAllMigrations();
  await sharp({ create: { width: 12, height: 12, channels: 3, background: 'red' } }).jpeg().toFile(image);
  await runAsync("INSERT INTO rolls (id,title) VALUES (1,'recovery')");
  await runAsync("INSERT INTO photos (id,roll_id,filename) VALUES (1,1,'a.jpg'),(2,1,'b.jpg')");
  const helpers = require('./server/utils/db-helpers');
  const transaction = helpers.withTransaction;
  helpers.withTransaction = async fn => {
    await transaction(async () => {
      await fn();
      if (process.env.EXIT_PHASE === 'before') process.exit(72);
    });
    process.exit(72);
  };
  const app = require('./server/node_modules/express')();
  app.use(require('./server/node_modules/express').json(), require('./server/routes/import'));
  const res = await require('supertest')(app).post('/execute').send({ rollId: 1,
    matches: [1,2].map(photoId => ({ photoId, file: image, status: 'matched' })) });
  if (res.status !== 200) throw Error(JSON.stringify(res.body));
}
main().catch(e => { console.error(e); process.exit(1); });
`;

const resume = `
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs/promises');
async function main() {
  const store = require('./server/services/batch-job-store');
  const { getAsync, allAsync } = require('./server/utils/db-helpers');
  const [before] = await store.load('import');
  const committed = process.env.EXIT_PHASE === 'after';
  assert.equal(before.cursor, committed ? 1 : 0);
  const first = await getAsync('SELECT positive_rel_path FROM photos WHERE id=1');
  assert.equal(Boolean(first.positive_rel_path), committed);
  const dir = path.join(process.env.DATA_ROOT, 'uploads', 'rolls', '1', 'positive');
  const originalFiles = await fs.readdir(dir);
  assert.ok(originalFiles.length >= 2);
  const router = require('./server/routes/import');
  await router.recoverJobs();
  const app = require('./server/node_modules/express')().use(router);
  const request = require('supertest')(app);
  let result;
  for (let i = 0; i < 150; i++) {
    result = (await request.get('/' + before.id + '/progress').expect(200)).body;
    if (result.status !== 'processing') break;
    await new Promise(r => setTimeout(r, 15));
  }
  assert.equal(result.status, 'completed');
  assert.equal(result.completed, 2);
  const rows = await allAsync('SELECT positive_rel_path, positive_thumb_rel_path FROM photos ORDER BY id');
  assert.deepEqual(result.results, rows.map((row, index) => ({ photoId: index + 1, sourceFile: path.join(process.env.DATA_ROOT, 'scan.jpg'), destPath: row.positive_rel_path })));
  if (committed) assert.equal(first.positive_rel_path, rows[0].positive_rel_path);
  const expected = rows.flatMap(r => [r.positive_rel_path, r.positive_thumb_rel_path].map(f => path.basename(f))).sort();
  assert.deepEqual((await fs.readdir(dir)).sort(), expected);
  await request.delete('/' + before.id).expect(200);
  await request.get('/' + before.id + '/progress').expect(404);
  console.log('PASS recovered both photos');
}
main().catch(e => { console.error(e); process.exitCode = 1; });
`;

test.each(['before', 'after'])('recovers two imports after process exits %s the photo/checkpoint commit', async phase => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fg-import-restart-'));
  const env = { ...process.env, SERVER_MODE: 'nas', DATA_ROOT: dir, DB_PATH: path.join(dir, 'film.db'),
    ALLOWED_BROWSE_PATHS: dir, EXIT_PHASE: phase };
  try {
    await expect(exec(process.execPath, ['-e', start], { cwd, env, timeout: 20000 })).rejects.toMatchObject({ code: 72 });
    const { stdout } = await exec(process.execPath, ['-e', resume], { cwd, env, timeout: 20000 });
    expect(stdout).toContain('PASS recovered both photos');
  } finally { await fs.rm(dir, { recursive: true, force: true, maxRetries: 4 }); }
});
