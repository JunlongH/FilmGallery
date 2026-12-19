const fs = require('fs');
const os = require('os');
const path = require('path');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fg-cleanup-'));
// This fixture supplies its own uploads root, including for its restart child.
delete process.env.DATA_ROOT;
process.env.UPLOADS_ROOT = root;
jest.mock('../../db', () => require('../../utils/db-coordinator').coordinateDatabase(new (require('sqlite3').Database)(':memory:')));
const db = require('../../db');
const { runAsync, getAsync } = require('../../utils/db-helpers');
const cleanup = require('../photo-file-cleanup');

beforeAll(async () => {
  await runAsync('CREATE TABLE photos(id INTEGER PRIMARY KEY, filename, full_rel_path, thumb_rel_path, original_rel_path, negative_rel_path, positive_rel_path, positive_thumb_rel_path, negative_thumb_rel_path, deleted_at)');
  await runAsync('CREATE TABLE rolls(id INTEGER PRIMARY KEY, cover_photo, coverPath)');
  await runAsync('CREATE TABLE films(id INTEGER PRIMARY KEY, thumbPath, thumbnail_url)');
  await runAsync('CREATE TABLE albums(id INTEGER PRIMARY KEY, cover_photo_id REFERENCES photos(id))');
  await runAsync('CREATE TABLE photo_tags(photo_id, tag_id)');
  await runAsync('CREATE TABLE album_photos(photo_id, album_id)');
  await runAsync('CREATE TABLE tags(id INTEGER PRIMARY KEY)');
});

test('hard deletion clears album cover references with foreign keys enabled', async () => {
  await runAsync('PRAGMA foreign_keys=ON');
  await runAsync('INSERT INTO photos(id) VALUES (50)');
  await runAsync('INSERT INTO albums(id, cover_photo_id) VALUES (50, 50)');
  await expect(cleanup.deletePhoto(50)).resolves.toBe(1);
  expect((await getAsync('SELECT cover_photo_id FROM albums WHERE id=50')).cover_photo_id).toBeNull();
  await runAsync('PRAGMA foreign_keys=OFF');
});

test('film covers protect shared files', async () => {
  for (const [id, column] of [[10, 'thumbPath'], [11, 'thumbnail_url']]) {
    const name = `film-${id}.jpg`;
    fs.writeFileSync(path.join(root, name), 'cover');
    await runAsync('INSERT INTO photos(id, full_rel_path) VALUES (?, ?)', [id, name]);
    await runAsync(`INSERT INTO films(id, ${column}) VALUES (?, ?)`, [id, `/uploads/${name}`]);
    await cleanup.deletePhoto(id);
    await cleanup.drainCleanup();
    expect(fs.readFileSync(path.join(root, name), 'utf8')).toBe('cover');
  }
});

test('literal photo paths do not enqueue URL-decoded or truncated neighbors', async () => {
  const names = process.platform === 'win32' ? ['literal#name.jpg', 'literal%20name.jpg'] : ['literal#name.jpg', 'literal%20name.jpg', 'literal?name.jpg'];
  for (const [index, name] of names.entries()) {
    const neighbor = name.includes('#') ? 'literal' : name.includes('?') ? 'literal' : 'literal name.jpg';
    fs.writeFileSync(path.join(root, name), 'deleted');
    fs.writeFileSync(path.join(root, neighbor), 'neighbor');
    await runAsync('INSERT INTO photos(id, full_rel_path) VALUES (?, ?)', [20 + index, name]);
    await cleanup.deletePhoto(20 + index);
    await cleanup.drainCleanup();
    expect(fs.existsSync(path.join(root, name))).toBe(false);
    expect(fs.readFileSync(path.join(root, neighbor), 'utf8')).toBe('neighbor');
  }
});
afterAll(async () => { await new Promise(resolve => db.close(resolve)); fs.rmSync(root, { recursive: true, force: true }); });

test('shared deleted-photo and cover references protect files', async () => {
  fs.writeFileSync(path.join(root, 'shared.jpg'), 'photo');
  await runAsync("INSERT INTO photos(id,full_rel_path) VALUES (1,'shared.jpg'),(2,'shared.jpg')");
  await runAsync("UPDATE photos SET deleted_at='yes' WHERE id=2");
  await runAsync("INSERT INTO rolls(id,coverPath) VALUES (1,'https://example.test/uploads/%73hared.jpg?v=1')");
  await cleanup.deletePhoto(1); await cleanup.drainCleanup();
  expect(fs.existsSync(path.join(root, 'shared.jpg'))).toBe(true);
  await cleanup.deletePhoto(2); await cleanup.drainCleanup();
  expect(fs.existsSync(path.join(root, 'shared.jpg'))).toBe(true);
  await runAsync('UPDATE rolls SET coverPath=NULL'); await cleanup.drainCleanup();
  expect(fs.existsSync(path.join(root, 'shared.jpg'))).toBe(true);
});

test('a failed cleanup never removes a replacement at the same path', async () => {
  const target = path.join(root, 'locked');
  fs.writeFileSync(target, 'old');
  await runAsync("INSERT INTO photos(id,filename) VALUES (3,'locked')");
  await cleanup.deletePhoto(3);
  const unlink = jest.spyOn(fs.promises, 'unlink').mockRejectedValueOnce(Object.assign(new Error('injected'), { code: 'EACCES' }));
  await cleanup.drainCleanup();
  unlink.mockRestore();
  expect(await getAsync('SELECT path FROM photo_file_cleanup WHERE path=?', ['locked'])).toBeTruthy();
  fs.unlinkSync(target); fs.writeFileSync(target, 'new file');
  await cleanup.drainCleanup();
  expect(fs.readFileSync(target, 'utf8')).toBe('new file');
  expect(await getAsync('SELECT path FROM photo_file_cleanup WHERE path=?', ['locked'])).toBeNull();
});

test('one unreadable candidate does not stop other cleanup', async () => {
  for (const [id, name] of [[60, 'unreadable.jpg'], [61, 'other.jpg']]) {
    fs.writeFileSync(path.join(root, name), name);
    await runAsync('INSERT INTO photos(id, filename) VALUES (?, ?)', [id, name]);
    await cleanup.deletePhoto(id);
  }
  const original = fs.promises.lstat;
  const spy = jest.spyOn(fs.promises, 'lstat').mockImplementation((target, ...args) => target.endsWith('unreadable.jpg')
    ? Promise.reject(Object.assign(new Error('injected'), { code: 'EACCES' })) : original(target, ...args));
  await cleanup.drainCleanup();
  spy.mockRestore();
  expect(fs.existsSync(path.join(root, 'unreadable.jpg'))).toBe(true);
  expect(fs.existsSync(path.join(root, 'other.jpg'))).toBe(false);
  await cleanup.drainCleanup();
});

test('failed enqueue rolls back ownership and can be retried', async () => {
  const target = path.join(root, 'enqueue-error.jpg');
  fs.writeFileSync(target, 'data');
  await runAsync('INSERT INTO photos(id, filename) VALUES (?, ?)', [70, 'enqueue-error.jpg']);
  const original = fs.promises.lstat;
  const spy = jest.spyOn(fs.promises, 'lstat').mockImplementation((file, ...args) => file === target
    ? Promise.reject(Object.assign(new Error('injected'), { code: 'EIO' })) : original(file, ...args));
  await expect(cleanup.deletePhoto(70)).rejects.toThrow('injected');
  spy.mockRestore();
  expect(await getAsync('SELECT id FROM photos WHERE id=70')).toBeTruthy();
  expect(fs.existsSync(target)).toBe(true);
  await cleanup.deletePhoto(70);
  await cleanup.drainCleanup();
  expect(fs.existsSync(target)).toBe(false);
});

test('unreadable reference directories defer cleanup until resolved', async () => {
  const dir = path.join(root, 'reference-dir');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(root, 'deferred.jpg'), 'data');
  await runAsync('INSERT INTO photos(id, filename) VALUES (?, ?), (?, ?)', [71, 'deferred.jpg', 72, 'reference-dir/other.jpg']);
  await cleanup.deletePhoto(71);
  const original = fs.promises.readdir;
  const spy = jest.spyOn(fs.promises, 'readdir').mockImplementation((target, ...args) => target === dir
    ? Promise.reject(Object.assign(new Error('injected'), { code: 'EACCES' })) : original(target, ...args));
  await cleanup.drainCleanup();
  spy.mockRestore();
  expect(fs.existsSync(path.join(root, 'deferred.jpg'))).toBe(true);
  expect(await getAsync('SELECT path FROM photo_file_cleanup WHERE path=?', ['deferred.jpg'])).toBeTruthy();
  await cleanup.drainCleanup();
  expect(fs.existsSync(path.join(root, 'deferred.jpg'))).toBe(false);
});

test('absolute and legacy paths work without deleting ambiguous neighbors', async () => {
  const absolute = path.join(root, 'absolute.jpg');
  fs.writeFileSync(absolute, 'absolute');
  await runAsync('INSERT INTO photos(id, filename) VALUES (?, ?)', [73, absolute]);
  await cleanup.deletePhoto(73); await cleanup.drainCleanup();
  expect(fs.existsSync(absolute)).toBe(false);
  fs.writeFileSync(path.join(root, 'legacy.jpg'), 'legacy');
  await runAsync('INSERT INTO photos(id, filename) VALUES (?, ?)', [74, 'uploads/legacy.jpg']);
  await cleanup.deletePhoto(74); await cleanup.drainCleanup();
  expect(fs.existsSync(path.join(root, 'legacy.jpg'))).toBe(false);
  fs.mkdirSync(path.join(root, 'uploads'), { recursive: true });
  fs.writeFileSync(path.join(root, 'ambiguous.jpg'), 'one');
  fs.writeFileSync(path.join(root, 'uploads', 'ambiguous.jpg'), 'two');
  await runAsync('INSERT INTO photos(id, filename) VALUES (?, ?)', [75, 'uploads/ambiguous.jpg']);
  await cleanup.deletePhoto(75); await cleanup.drainCleanup();
  expect(fs.readFileSync(path.join(root, 'ambiguous.jpg'), 'utf8')).toBe('one');
  expect(fs.readFileSync(path.join(root, 'uploads', 'ambiguous.jpg'), 'utf8')).toBe('two');
});

test('legacy leading slash protects the remaining filename owner', async () => {
  const file = path.join(root, 'old-scan.jpg');
  fs.writeFileSync(file, 'old scan');
  await runAsync("INSERT INTO photos(id, full_rel_path) VALUES (81, 'old-scan.jpg')");
  await runAsync("INSERT INTO photos(id, filename) VALUES (82, '/old-scan.jpg')");
  await cleanup.deletePhoto(81);
  await cleanup.drainCleanup();
  expect(fs.readFileSync(file, 'utf8')).toBe('old scan');
  await cleanup.deletePhoto(82);
  await cleanup.drainCleanup();
  expect(fs.existsSync(file)).toBe(false);
});

test('retains both files when a prefixed path could be a URL or a literal name', async () => {
  for (const name of ['two%20scans.jpg', 'two scans.jpg']) fs.writeFileSync(path.join(root, name), name);
  await runAsync("INSERT INTO photos(id, full_rel_path) VALUES (83, '/uploads/two%20scans.jpg')");
  await cleanup.deletePhoto(83);
  await cleanup.drainCleanup();
  for (const name of ['two%20scans.jpg', 'two scans.jpg']) expect(fs.readFileSync(path.join(root, name), 'utf8')).toBe(name);
});

test('cleanup queue survives process exit and a new process retries it', () => {
  const { spawnSync } = require('child_process');
  const fixture = path.join(__dirname, 'photo-cleanup-child.js');
  const target = path.join(root, 'restart.jpg');
  const dbPath = path.join(root, 'restart.sqlite');
  fs.writeFileSync(target, 'old');
  const env = { ...process.env, UPLOADS_ROOT: root, TEST_DB_PATH: dbPath };
  for (const phase of ['enqueue', 'retry']) {
    const child = spawnSync(process.execPath, [fixture, phase], { env, encoding: 'utf8' });
    expect({ status: child.status, stderr: child.stderr }).toEqual({ status: 0, stderr: expect.any(String) });
    if (phase === 'enqueue') expect(fs.existsSync(target)).toBe(true);
  }
  expect(fs.existsSync(target)).toBe(false);
});

test('database failure rolls back both deletion and cleanup queue', async () => {
  await runAsync("INSERT INTO photos(id,filename) VALUES (4,'rollback.jpg')");
  await runAsync("CREATE TRIGGER fail_delete BEFORE DELETE ON photos BEGIN SELECT RAISE(ABORT, 'injected'); END");
  await expect(cleanup.deletePhoto(4)).rejects.toThrow('injected');
  expect(await getAsync('SELECT id FROM photos WHERE id=4')).toBeTruthy();
  expect(await getAsync('SELECT path FROM photo_file_cleanup WHERE path=?', ['rollback.jpg'])).toBeNull();
  await runAsync('DROP TRIGGER fail_delete');
});

test('roll enqueue registers only owned files and retains shared equipment and covers', async () => {
  const rollDir = path.join(root, 'rolls', '90');
  const protectedDir = path.join(root, 'equipment');
  fs.mkdirSync(rollDir, { recursive: true }); fs.mkdirSync(protectedDir, { recursive: true });
  for (const name of ['original.raw', 'positive.jpg', 'legacy.raw', 'cover.jpg', 'unknown.jpg', 'shared.jpg']) fs.writeFileSync(path.join(rollDir, name), name);
  fs.writeFileSync(path.join(protectedDir, 'camera.jpg'), 'equipment');
  const importName = path.join(root, 'unrelated', 'import-name.jpg');
  fs.mkdirSync(path.dirname(importName), { recursive: true });
  fs.writeFileSync(importName, 'different import');
  await runAsync('CREATE TABLE equip_cameras(id INTEGER, image_path TEXT)');
  await runAsync("INSERT INTO equip_cameras VALUES (1, 'rolls/90/shared.jpg')");
  await runAsync("INSERT INTO photos(id, full_rel_path) VALUES (90, 'rolls/90/original.raw')");
  await cleanup.ensureQueue();
  await require('../../utils/db-helpers').withTransaction(async () => {
    await cleanup.enqueueRollAssets({id:90, folderName:'90', cover_photo:'rolls/90/cover.jpg', coverPath:'equipment/camera.jpg'}, [
      {original_rel_path:'rolls/90/original.raw', positive_rel_path:'rolls/90/positive.jpg', filename:'rolls/90/legacy.raw'},
      {full_rel_path:'rolls/90/shared.jpg'},
      {full_rel_path:'rolls/90/positive.jpg', filename:'unrelated/import-name.jpg'},
      {full_rel_path:'rolls/90'},
    ]);
    await runAsync('DELETE FROM photos WHERE id=90');
  });
  await cleanup.drainCleanup();
  for (const name of ['original.raw','positive.jpg','legacy.raw','cover.jpg']) expect(fs.existsSync(path.join(rollDir,name))).toBe(false);
  for (const name of ['unknown.jpg','shared.jpg']) expect(fs.existsSync(path.join(rollDir,name))).toBe(true);
  expect(fs.existsSync(path.join(protectedDir,'camera.jpg'))).toBe(true);
  expect(fs.readFileSync(importName, 'utf8')).toBe('different import');
});

test('a URL stored for a remote photo cannot delete the same relative filename on the NAS', async () => {
  const local = path.join(root, 'same-name.jpg');
  fs.writeFileSync(local, 'local original');
  await cleanup.ensureQueue();
  await cleanup.enqueueRollAssets({ id: 95 }, [{
    filename: 'remote.jpg',
    full_rel_path: 'https://remote.invalid/uploads/same-name.jpg',
  }]);
  await cleanup.drainCleanup();
  expect(fs.readFileSync(local, 'utf8')).toBe('local original');
});

test('a stale path with a non-directory parent does not block unrelated cleanup', async () => {
  const blocker = path.join(root, 'old-folder');
  const owned = path.join(root, 'registered.jpg');
  fs.writeFileSync(blocker, 'now a file');
  fs.writeFileSync(owned, 'owned');
  await runAsync("INSERT INTO photos(id, full_rel_path) VALUES (96, 'old-folder/missing.jpg')");
  await cleanup.enqueueRollAssets({ id: 97 }, [{ original_rel_path: 'old-folder/missing.raw', thumb_rel_path: 'registered.jpg' }]);
  await cleanup.drainCleanup();
  expect(fs.readFileSync(blocker, 'utf8')).toBe('now a file');
  expect(fs.existsSync(owned)).toBe(false);
});

test('roll enqueue participates in caller rollback', async () => {
  const name = 'roll-transaction.raw'; fs.writeFileSync(path.join(root,name), 'data');
  await cleanup.ensureQueue();
  await expect(require('../../utils/db-helpers').withTransaction(async () => {
    await cleanup.enqueueRollAssets({id:91}, [{original_rel_path:name}]);
    throw new Error('rollback');
  })).rejects.toThrow('rollback');
  expect(await getAsync('SELECT path FROM photo_file_cleanup WHERE path=?', [name])).toBeNull();
});
const p = require('path');
test('ambiguous existing paths remain protected before asset folder filtering', async () => {
  for (const relative of ['films/ambiguous.jpg', 'uploads/films/ambiguous.jpg']) {
    fs.mkdirSync(p.dirname(p.join(root, relative)), { recursive: true });
    fs.writeFileSync(p.join(root, relative), relative);
  }
  await runAsync("INSERT INTO photos(id, full_rel_path) VALUES (92, 'uploads/films/ambiguous.jpg')");
  await cleanup.deletePhoto(92); await cleanup.drainCleanup();
  for (const relative of ['films/ambiguous.jpg', 'uploads/films/ambiguous.jpg']) expect(fs.existsSync(p.join(root, relative))).toBe(true);
});

test('inaccessible resolved path rolls back the deletion', async () => {
  const file = p.join(root, 'realpath-denied.jpg'); fs.writeFileSync(file, 'x');
  await runAsync("INSERT INTO photos(id, filename) VALUES (93, 'realpath-denied.jpg')");
  const realpath = fs.promises.realpath;
  const spy = jest.spyOn(fs.promises, 'realpath').mockImplementation((target, ...args) => target === file
    ? Promise.reject(Object.assign(new Error('injected realpath'), {code:'EACCES'})) : realpath(target, ...args));
  await expect(cleanup.deletePhoto(93)).rejects.toThrow('injected realpath');
  spy.mockRestore();
  expect(await getAsync('SELECT id FROM photos WHERE id=93')).toBeTruthy();
});
test('resolves each protected root at most once for a roll transaction', async () => {
  const names = ['cache-1.raw', 'cache-2.raw', 'cache-3.raw'];
  for (const name of names) fs.writeFileSync(path.join(root, name), name);
  const spy = jest.spyOn(fs.promises, 'realpath');
  await cleanup.ensureQueue();
  await require('../../utils/db-helpers').withTransaction(() => cleanup.enqueueRollAssets({id:95}, names.map(name => ({original_rel_path:name}))));
  for (const folder of ['films','equipment','cameras','lenses','flashes','scanners','film-backs']) {
    expect(spy.mock.calls.filter(([value]) => value === path.join(root, folder))).toHaveLength(1);
  }
  spy.mockRestore();
  await cleanup.drainCleanup();
});
