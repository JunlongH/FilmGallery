const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const request = require('supertest');
const { computeGuard } = require('../../middleware/compute-guard');
const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fg-export-db-'));
process.env.DB_PATH = path.join(dbDir, 'test.db');
const router = require('../export-storage');
const db = require('../../db');
afterAll(done => { db.close(() => { fs.rmSync(dbDir, { recursive: true, force: true }); done(); }); });

test('NAS stores image atomically, retries idempotently and never overwrites', async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fg-export-')));
  const old = { ...process.env };
  process.env.SERVER_MODE = 'nas';
  process.env.ALLOWED_BROWSE_PATHS = dir;
  const app = express().use(computeGuard).use('/api/export-storage', router);
  const image = Buffer.from('ffd8ffe000010203', 'hex');
  const send = (id, bytes = image) => request(app).post('/api/export-storage').query({ directory: dir, filename: 'photo.jpg', id }).set('Content-Type', 'image/jpeg').send(bytes);
  try {
    fs.writeFileSync(path.join(dir, 'photo.jpg'), 'original');
    const status = id => request(app).get('/api/export-storage/status').query({ directory: dir, filename: 'photo.jpg', id });
    expect((await status('upload1')).body.found).toBe(false);
    fs.writeFileSync(path.join(dir, 'exact.jpg'), image);
    const exact = await request(app).post('/api/export-storage').query({ directory: dir, filename: 'exact.jpg', id: 'samebytes' }).set('Content-Type', 'image/jpeg').send(image);
    expect(exact.body.filename).toBe('exact (1).jpg');
    const first = await send('upload1');
    expect(first.status).toBe(200);
    expect(first.body.filename).toBe('photo (1).jpg');
    expect(fs.readFileSync(first.body.filePath)).toEqual(image);
    expect((await status('upload1')).body).toMatchObject({ found: true, filePath: first.body.filePath });
    expect((await send('upload1')).body.filePath).toBe(first.body.filePath);
    expect((await send('upload1', Buffer.from('ffd8ff00', 'hex'))).status).toBe(409);
    const second = await send('upload2');
    expect(second.status).toBe(200);
    expect(second.body.filePath).not.toBe(first.body.filePath);
    expect(fs.readFileSync(path.join(dir, 'photo.jpg'), 'utf8')).toBe('original');
    expect((await send('bad', Buffer.from('not an image'))).status).toBe(415);
    expect((await request(app).post('/api/export-storage').query({ directory: path.dirname(dir), filename: 'x.jpg', id: 'bad' }).set('Content-Type', 'image/jpeg').send(image)).status).toBe(400);
    expect(fs.readdirSync(dir).filter(name => name.endsWith('.tmp'))).toEqual([]);
  } finally {
    process.env = old;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('concurrent uploads choose distinct names and recover a persisted publication', async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fg-concurrent-')));
  const old = { ...process.env };
  process.env.ALLOWED_BROWSE_PATHS = dir;
  const app = express().use(computeGuard).use('/api/export-storage', router);
  const image = Buffer.from('ffd8ffe000010203', 'hex');
  const send = id => request(app).post('/api/export-storage').query({ directory: dir, filename: 'same.jpg', id }).set('Content-Type', 'image/jpeg').send(image);
  try {
    const results = await Promise.all([send('a'), send('a'), send('b')]);
    expect(results.map(r => r.status)).toEqual([200, 200, 200]);
    expect(results[0].body.filename).toBe(results[1].body.filename);
    expect(results[2].body.filename).not.toBe(results[0].body.filename);
    expect(new Set(results.map(r => r.body.filename))).toEqual(new Set(['same.jpg', 'same (1).jpg']));
    await new Promise((resolve, reject) => db.run("UPDATE desktop_export_receipts SET state='reserved' WHERE id='a'", e => e ? reject(e) : resolve()));
    const status = await request(app).get('/api/export-storage/status').query({ directory: dir, filename: 'same.jpg', id: 'a' });
    expect(status.body.found).toBe(true);
    expect(fs.readdirSync(dir).sort()).toEqual(['same (1).jpg', 'same.jpg']);
  } finally { process.env = old; fs.rmSync(dir, { recursive: true, force: true }); }
});

test.each([
  ['image/png', 'a.png', '89504e470d0a1a0a'],
  ['image/tiff', 'a.tiff', '49492a0001020304'],
  ['image/tiff', 'b.tif', '4d4d002a01020304']
])('stores %s without hard links', async (type, filename, hex) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fg-format-')));
  const old = { ...process.env };
  process.env.ALLOWED_BROWSE_PATHS = dir;
  const link = jest.spyOn(fs.promises, 'link').mockRejectedValue(Object.assign(new Error('unsupported'), { code: 'EOPNOTSUPP' }));
  try {
    const result = await request(express().use('/api/export-storage', router)).post('/api/export-storage').query({ directory: dir, filename, id: 'format' }).set('Content-Type', type).send(Buffer.from(hex, 'hex'));
    expect(result.status).toBe(200);
    expect(result.body.filename).toBe(filename);
    expect(link).not.toHaveBeenCalled();
  } finally { link.mockRestore(); process.env = old; fs.rmSync(dir, { recursive: true, force: true }); }
});


test('aborted streaming request removes its temporary file', async () => {
  const http = require('http');
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fg-abort-')));
  const old = { ...process.env };
  process.env.ALLOWED_BROWSE_PATHS = dir;
  const server = express().use('/api/export-storage', router).listen(0);
  try {
    await new Promise(resolve => server.once('listening', resolve));
    await new Promise(resolve => {
      const query = new URLSearchParams({ directory: dir, filename: 'aborted.jpg', id: 'abort' });
      const req = http.request({ port: server.address().port, path: `/api/export-storage?${query}`, method: 'POST', headers: { 'Content-Type': 'image/jpeg', 'Content-Length': '1000000' } });
      req.on('error', () => resolve());
      req.write(Buffer.from('ffd8ff00', 'hex'));
      setTimeout(() => req.destroy(), 30);
    });
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(fs.readdirSync(dir)).toEqual([]);
  } finally { await new Promise(resolve => server.close(resolve)); process.env = old; fs.rmSync(dir, { recursive: true, force: true }); }
});

test('status publishes a verified reserved stage after a process interruption', async () => {
  const crypto = require('crypto');
  const dir = await fs.promises.realpath(fs.mkdtempSync(path.join(os.tmpdir(), 'fg-recover-')));
  const old = { ...process.env };
  process.env.ALLOWED_BROWSE_PATHS = dir;
  const image = Buffer.from('ffd8ffe000010203', 'hex');
  const token = 'filmgallery-reservation-test';
  const temp = path.join(dir, `.fg-export-${crypto.randomUUID()}.tmp`);
  const run = (sql, args) => new Promise((resolve, reject) => db.run(sql, args, e => e ? reject(e) : resolve()));
  try {
    await request(express().use('/api/export-storage', router)).get('/api/export-storage/status').query({ directory: dir, filename: 'init.jpg', id: 'init' });
    fs.writeFileSync(temp, image);
    fs.writeFileSync(path.join(dir, 'recover.jpg'), token);
    const stat = fs.statSync(temp, { bigint: true }), digest = crypto.createHash('sha256').update(image).digest('hex');
    await run('INSERT INTO desktop_export_receipts VALUES (?,?,?,?,?,?,?,?)', [dir, 'recover', 'recover.jpg', 'recover.jpg', image.length, digest, token, 'reserved']);
    await run('INSERT INTO desktop_export_temps VALUES (?,?,?,?,?,?,?,?)', [dir, 'recover', temp, String(stat.dev), String(stat.ino), 'prepared', image.length, digest]);
    const app = express().use('/api/export-storage', router);
    const result = await request(app).get('/api/export-storage/status').query({ directory: dir, filename: 'recover.jpg', id: 'recover' });
    expect(result.body.found).toBe(true);
    expect(fs.readFileSync(path.join(dir, 'recover.jpg'))).toEqual(image);
    expect(fs.existsSync(temp)).toBe(false);
    expect((await request(app).get('/api/export-storage/status').query({ directory: dir, filename: 'recover.jpg', id: 'recover' })).body.found).toBe(true);
  } finally { process.env = old; fs.rmSync(dir, { recursive: true, force: true }); }
});

test('status refuses to publish an unowned or altered staged file', async () => {
  const crypto = require('crypto');
  const dir = await fs.promises.realpath(fs.mkdtempSync(path.join(os.tmpdir(), 'fg-unowned-')));
  const old = { ...process.env };
  process.env.ALLOWED_BROWSE_PATHS = dir;
  const image = Buffer.from('ffd8ffe000010203', 'hex');
  const temp = path.join(dir, `.fg-export-${crypto.randomUUID()}.tmp`);
  const run = (sql, args) => new Promise((resolve, reject) => db.run(sql, args, e => e ? reject(e) : resolve()));
  try {
    fs.writeFileSync(temp, image);
    fs.writeFileSync(path.join(dir, 'safe.jpg'), 'owned-token');
    const stat = fs.statSync(temp, { bigint: true }), digest = crypto.createHash('sha256').update(image).digest('hex');
    await run('INSERT INTO desktop_export_receipts VALUES (?,?,?,?,?,?,?,?)', [dir, 'unowned', 'safe.jpg', 'safe.jpg', image.length, digest, 'owned-token', 'reserved']);
    await run('INSERT INTO desktop_export_temps VALUES (?,?,?,?,?,?,?,?)', [dir, 'unowned', temp, String(stat.dev), String(stat.ino + 1n), 'prepared', image.length, digest]);
    const result = await request(express().use('/api/export-storage', router)).get('/api/export-storage/status').query({ directory: dir, filename: 'safe.jpg', id: 'unowned' });
    expect(result.body.found).toBe(false);
    expect(fs.readFileSync(temp)).toEqual(image);
    expect(fs.readFileSync(path.join(dir, 'safe.jpg'), 'utf8')).toBe('owned-token');
  } finally { process.env = old; fs.rmSync(dir, { recursive: true, force: true }); }
});

test('startup removes owned interrupted uploads but preserves replaced files', async () => {
  const { execFileSync } = require('child_process');
  const dir = await fs.promises.realpath(fs.mkdtempSync(path.join(os.tmpdir(), 'fg-startup-')));
  const database = path.join(dir, 'startup.db');
  try {
    const script = `const fs=require('fs'),path=require('path'),crypto=require('crypto'),sqlite=require('./server/node_modules/sqlite3');
      const db=new sqlite.Database(process.argv[1]),dir=process.argv[2];
      const run=(sql,args=[])=>new Promise((resolve,reject)=>db.run(sql,args,e=>e?reject(e):resolve()));
      (async()=>{
        await run('CREATE TABLE desktop_export_receipts (directory TEXT NOT NULL,id TEXT NOT NULL,requested TEXT NOT NULL,filename TEXT NOT NULL,size INTEGER NOT NULL,digest TEXT NOT NULL,token TEXT NOT NULL,state TEXT NOT NULL,PRIMARY KEY(directory,id),UNIQUE(directory,filename))');
        await run('CREATE TABLE desktop_export_temps (directory TEXT NOT NULL,id TEXT NOT NULL,temp TEXT PRIMARY KEY,dev TEXT,ino TEXT,state TEXT NOT NULL,size INTEGER,digest TEXT)');
        const good=path.join(dir,'.fg-export-'+crypto.randomUUID()+'.tmp'),bad=path.join(dir,'.fg-export-'+crypto.randomUUID()+'.tmp');
        fs.writeFileSync(good,'partial');fs.writeFileSync(bad,'user replacement');
        const a=fs.statSync(good,{bigint:true}),b=fs.statSync(bad,{bigint:true});
        await run('INSERT INTO desktop_export_temps VALUES (?,?,?,?,?,?,?,?)',[dir,'good',good,String(a.dev),String(a.ino),'receiving',null,null]);
        await run('INSERT INTO desktop_export_temps VALUES (?,?,?,?,?,?,?,?)',[dir,'bad',bad,String(b.dev),'different','receiving',null,null]);
        process.env.ALLOWED_BROWSE_PATHS=dir;
        const m=require.resolve('./server/db');require.cache[m]={id:m,filename:m,loaded:true,exports:db};
        const app=require('./server/node_modules/express')().use('/api/export-storage',require('./server/routes/export-storage'));
        const response=await require('supertest')(app).get('/api/export-storage/status').query({directory:dir,filename:'x.jpg',id:'x'});
        console.log(JSON.stringify({status:response.status,good:fs.existsSync(good),bad:fs.readFileSync(bad,'utf8')}));
        db.close();
      })().catch(e=>{console.error(e);process.exitCode=1});`;
    const result = JSON.parse(execFileSync(process.execPath, ['-e', script, database, dir], { cwd: process.cwd(), encoding: 'utf8' }));
    expect(result).toEqual({ status: 200, good: false, bad: 'user replacement' });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
