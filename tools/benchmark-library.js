const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { createRequire } = require('node:module');
const request = require('supertest');

const serverRequire = createRequire(require.resolve('../server/package.json'));
const photoCount = 10000;
const pageSize = 24;

async function main() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fg-library-bench-'));
  process.env.DATA_ROOT = root;
  process.env.DB_PATH = path.join(root, 'film.db');
  process.env.SERVER_MODE = 'nas';
  process.env.NODE_ENV = 'test';
  const db = serverRequire('./db');
  const { runAsync } = serverRequire('./utils/db-helpers');
  const { finalizeAll } = serverRequire('./utils/prepared-statements');
  try {
    await serverRequire('./utils/run-all-migrations').runAllMigrations();
    const express = serverRequire('express');
    const sharp = serverRequire('sharp');
    const uploads = path.join(root, 'uploads');
    await fs.mkdir(uploads, { recursive: true });
    const image = await sharp({ create: { width: 240, height: 160, channels: 3, background: 'navy' } }).jpeg().toBuffer();
    await Promise.all(Array.from({ length: pageSize }, (_, n) => fs.writeFile(path.join(uploads, n + '.jpg'), image)));
    await runAsync("INSERT INTO rolls(id,title) VALUES (1,'benchmark')");
    await runAsync(`WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<?)
      INSERT INTO photos(id,roll_id,filename,date_taken,thumb_rel_path)
      SELECT i,1,'frame-'||i,date('2020-01-01','+'||(i%2000)||' days'),(i%?)||'.jpg' FROM seq`,
    [photoCount, pageSize]);
    const app = express();
    app.use('/api/photos', serverRequire('./routes/photos'));
    app.use('/uploads', express.static(uploads));
    const api = request(app);
    const list = [];
    const firstPage = [];
    for (let i = 0; i <= 20; i++) {
      const start = performance.now();
      const result = await api.get('/api/photos?page=1&pageSize=' + pageSize).expect(200);
      if (result.body.data.length !== pageSize) throw new Error('Unexpected fixture page length');
      const listMs = performance.now() - start;
      await Promise.all(result.body.data.map(p => api.get('/uploads/' + p.thumb_rel_path).expect(200)));
      if (i > 0) { list.push(listMs); firstPage.push(performance.now() - start); }
    }
    const p95 = a => Number(a.sort((x, y) => x - y)[Math.ceil(a.length * 0.95) - 1].toFixed(1));
    console.log(JSON.stringify({ photoCount, pageSize, samples: list.length, listP95Ms: p95(list),
      listAndThumbnailsP95Ms: p95(firstPage), rssPeakMiB: Math.round(process.resourceUsage().maxRSS / 1024) }));
  } finally {
    await finalizeAll();
    await new Promise((resolve, reject) => db.close(e => e ? reject(e) : resolve()));
    await fs.rm(root, { recursive: true, force: true });
  }
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
