const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const sharp = require('sharp');
const sqlite3 = require('sqlite3');
const { repair } = require('../repair-thumbnails');

let root, uploads;
const target = 'rolls/34/thumb/34_中文_pos-thumb.jpg';
const positive = 'rolls/34/当前正片.jpg';
const negative = 'rolls/34/底片.jpg';
const issue = (id, field, dest, sourceField, source) => ({
  photo_id: id, status: 'missing', field, path: dest, source: { field: sourceField, path: source },
});
const photo = issue(1, 'thumb_rel_path', target, 'positive_thumb_rel_path', positive);
const run = (item, apply = true) => repair(root, { issues: [item] }, apply);

async function execute(sql, params = []) {
  const db = new sqlite3.Database(path.join(root, 'film.db'));
  try {
    await new Promise((resolve, reject) => db.run(sql, params, error => error ? reject(error) : resolve()));
  } finally {
    await new Promise((resolve, reject) => db.close(error => error ? reject(error) : resolve()));
  }
}

async function imageFile(relative, width, height, background) {
  const file = path.join(uploads, relative);
  await fs.mkdir(path.dirname(file), { recursive: true });
  return sharp({ create: { width, height, channels: 3, background } }).jpeg().toFile(file);
}

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'fg-修复-'));
  uploads = path.join(root, 'uploads');
  await imageFile(positive, 83, 62, 'red');
  await imageFile(negative, 12, 21, 'blue');
  await execute('CREATE TABLE photos(id INTEGER PRIMARY KEY, source_type, is_negative_source, thumb_rel_path, positive_thumb_rel_path, negative_rel_path, positive_rel_path, original_rel_path)');
  await execute('INSERT INTO photos VALUES (1, ?, 1, ?, ?, ?, NULL, ?)', ['film', '/uploads/' + target, positive.replace(/\//g, '\\'), negative, negative]);
});

afterEach(async () => { await fs.rm(root, { recursive: true, force: true }); });

test('previews then restores the exact confirmed positive thumb even on a negative roll; retry preserves bytes', async () => {
  const file = path.join(uploads, target);
  const bytes = await fs.readFile(path.join(uploads, positive));
  const original = await fs.readFile(path.join(uploads, negative));
  expect((await run(photo, false)).results[0].status).toBe('ready');
  await expect(fs.stat(path.dirname(file))).rejects.toMatchObject({ code: 'ENOENT' });
  expect((await run(photo)).results[0].status).toBe('created');
  expect(await fs.readFile(file)).toEqual(bytes);
  expect((await run(photo)).results[0].status).toBe('already_present');
  expect(await fs.readFile(path.join(uploads, negative))).toEqual(original);
});

test('rejects stale path, wrong variant, traversal, corrupt source and references to an original', async () => {
  for (const item of [
    { ...photo, path: '../outside.jpg' },
    { ...photo, source: { field: 'negative_rel_path', path: negative } },
    { ...photo, source: { field: 'positive_thumb_rel_path', path: negative } },
  ]) expect((await run(item)).ok).toBe(false);
  await fs.writeFile(path.join(uploads, positive), 'broken');
  expect((await run(photo)).ok).toBe(false);
  await imageFile(positive, 16, 16, 'red');
  await execute('INSERT INTO photos (id, original_rel_path) VALUES (2, ?)', [target]);
  expect((await run(photo)).results[0].reason).toMatch(/conflicting/);
  await expect(fs.stat(path.join(uploads, target))).rejects.toMatchObject({ code: 'ENOENT' });
});

test('rejects a symlink directory and never writes through it', async () => {
  const outside = path.join(root, 'other');
  await fs.mkdir(outside);
  await fs.symlink(outside, path.dirname(path.join(uploads, target)), process.platform === 'win32' ? 'junction' : 'dir');
  expect((await run(photo)).results[0].reason).toMatch(/Unsafe directory/);
  expect(await fs.readdir(outside)).toEqual([]);
});

test('keeps existing files intact and renders digital derivatives from the current positive at 400px', async () => {
  await imageFile(target, 11, 9, 'black');
  const bytes = await fs.readFile(path.join(uploads, target));
  expect((await run(photo)).results[0].status).toBe('already_present');
  expect(await fs.readFile(path.join(uploads, target))).toEqual(bytes);
  const sessionThumb = 'digital/新图.jpg';
  await execute('INSERT INTO photos (id, source_type, thumb_rel_path, positive_rel_path, original_rel_path) VALUES (2, ?, ?, ?, ?)', ['digital', sessionThumb, positive, negative]);
  await imageFile(positive, 600, 300, 'orange');
  expect((await run(issue(2, 'thumb_rel_path', sessionThumb, 'positive_rel_path', positive))).ok).toBe(true);
  expect(await sharp(path.join(uploads, sessionThumb)).metadata()).toMatchObject({ width: 400, height: 200, format: 'jpeg' });
});

(process.platform === 'linux' ? test : test.skip)('Linux CLI refuses an occupied NAS lock and succeeds once it is released', async () => {
  const report = path.join(root, 'report.json');
  await fs.writeFile(report, JSON.stringify({ issues: [photo] }));
  const args = [require.resolve('../repair-thumbnails'), root, report, '--apply'];
  const held = spawnSync('flock', ['--exclusive', path.join(root, '.filmgallery.lock'), process.execPath, ...args], { encoding: 'utf8' });
  expect(held.status).toBe(2);
  expect(held.stderr).toMatch(/in use/);
  await expect(fs.stat(path.join(uploads, target))).rejects.toMatchObject({ code: 'ENOENT' });
  const free = spawnSync(process.execPath, args, { encoding: 'utf8' });
  expect(free.status).toBe(0);
  expect(JSON.parse(free.stdout).results[0].status).toBe('created');
});
