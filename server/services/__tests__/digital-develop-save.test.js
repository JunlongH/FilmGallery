const fs = require('fs').promises;
const os = require('os');
const path = require('path');
const sharp = require('sharp');

let root, uploads, db, run, get, service, request, originals;
const savedEnv = { DATA_ROOT: process.env.DATA_ROOT, DB_PATH: process.env.DB_PATH };

beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'fg-digital-save-'));
  process.env.DATA_ROOT = root;
  process.env.DB_PATH = path.join(root, 'film.db');
  uploads = path.join(root, 'uploads');
  await fs.mkdir(path.join(uploads, 'digital'), { recursive: true });
  db = require('../../db');
  await require('../../utils/run-all-migrations').runAllMigrations();
  ({ runAsync: run, getAsync: get } = require('../../utils/db-helpers'));
  service = require('../digital-develop-service');
  const app = require('express')();
  app.use(require('express').json()).use('/develop', require('../../routes/digital-develop'));
  request = require('supertest')(app);
  originals = await sharp({ create: { width: 18, height: 12, channels: 3, background: '#785032' } }).jpeg().toBuffer();
});

afterAll(async () => {
  if (db) {
    await require('../../utils/prepared-statements').finalizeAll();
    await new Promise((resolve, reject) => db.close(err => err ? reject(err) : resolve()));
  }
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  if (root) await fs.rm(root, { recursive: true, force: true });
});

async function addPhoto(id, withOriginal = true) {
  const positive = 'digital/legacy-' + id + '.jpg';
  await fs.writeFile(path.join(uploads, positive), originals);
  await run(`INSERT INTO photos(id, filename, source_type, original_rel_path, positive_rel_path, thumb_rel_path)
    VALUES(?, ?, 'digital', ?, ?, ?)`, [id, id + '.jpg', withOriginal ? positive : null, positive, positive]);
  return positive;
}

const row = id => get('SELECT * FROM photos WHERE id=?', [id]);
const read = file => fs.readFile(path.join(uploads, file));

test('locally rendered JPEGs share the atomic save, retry and stale edit checks', async () => {
  const source = await addPhoto(71);
  const { body: ctx } = await request.get('/develop/71/params?context=1').expect(200);
  expect(ctx.sourceUrl).toBe('/uploads/' + source);
  const edited = await sharp({ create: { width: 18, height: 12, channels: 3, background: '#173969' } }).jpeg().toBuffer();
  const send = (params, thumb = edited) => request.post('/develop/ingest').field('photo_id', '71')
    .field('revision', ctx.revision).field('sourceKey', ctx.sourceKey).field('params_json', JSON.stringify(params))
    .attach('positive', edited, 'positive.jpg').attach('thumb', thumb, 'thumb.jpg');
  await send({ exposure: 3 }, Buffer.from('not JPEG')).expect(422);
  expect((await row(71)).develop_params_json).toBeNull();
  const { body: saved } = await send({ exposure: 1 }).expect(200);
  expect(await read(saved.positivePath)).toEqual(edited);
  expect(await read(saved.thumbPath)).toEqual(edited);
  expect((await send({ exposure: 1 }).expect(200)).body).toEqual(saved);
  await send({ exposure: 2 }).expect(409);
  expect((await row(71)).develop_params_json).toBe('{"exposure":1}');
  expect(await read(source)).toEqual(originals);
  await run('UPDATE photos SET original_rel_path=? WHERE id=71', [saved.positivePath]);
  await send({ exposure: 1 }).expect(409);
  await run("UPDATE photos SET deleted_at=CURRENT_TIMESTAMP WHERE id=71");
  await request.get('/develop/71/params?context=1').expect(404);
  await send({}).expect(404);
});

test.each([2, 6])('digital source EXIF orientation %i precedes recipe rotation and crop', async orientation => {
  const id = 100 + orientation;
  const rel = 'digital/geometry-' + id + '.jpg';
  const pixels = Buffer.alloc(80 * 40 * 3);
  for (let y = 0; y < 40; y++) for (let x = 0; x < 80; x++) {
    const i = (y * 80 + x) * 3;
    pixels[i] = x < 40 ? 220 : 20; pixels[i + 1] = y < 20 ? 25 : 200; pixels[i + 2] = 90;
  }
  const file = path.join(uploads, rel);
  await sharp(pixels, { raw: { width: 80, height: 40, channels: 3 } }).withMetadata({ orientation }).jpeg().toFile(file);
  await run("INSERT INTO photos(id, filename, source_type, original_rel_path) VALUES(?, 'geometry.jpg', 'digital', ?)", [id, rel]);
  const crop = { x: 0, y: 0, w: 0.5, h: 0.5 };
  const result = await service.renderExport(id, { rotation: 90, crop });
  const oriented = await sharp(file).autoOrient().png().toBuffer();
  const rotated = await sharp(oriented).rotate(90).png().toBuffer();
  const size = await sharp(rotated).metadata();
  const width = size.width / 2, height = size.height / 2;
  expect([result.width, result.height]).toEqual([width, height]);
  const expected = await sharp(rotated).extract({ left: 0, top: 0, width, height }).raw().toBuffer();
  const actual = await sharp(result.buffer).raw().toBuffer();
  const pos = (Math.floor(height / 2) * width + Math.floor(width / 2)) * 3;
  for (let c = 0; c < 3; c++) expect(Math.abs(actual[pos + c] - expected[pos + c])).toBeLessThanOrEqual(3);
});

test('digital preview and saved JPEGs match the sRGB values of a translucent Display P3 scan', async () => {
  const relative = 'digital/translucent-p3.tiff';
  const source = await sharp({ create: { width: 40, height: 32, channels: 4, background: { r: 31, g: 145, b: 199, alpha: 0.5 } } })
    .toColourspace('rgb16').withIccProfile('p3').tiff({ compression: 'lzw' }).toBuffer();
  await fs.writeFile(path.join(uploads, relative), source);
  await run("INSERT INTO photos(id, filename, source_type, original_rel_path) VALUES(90, 'scan.tiff', 'digital', ?)", [relative]);
  const preview = (await request.post('/develop/preview').send({ photo_id: 90 }).expect(200)).body;
  const { positivePath, thumbPath } = await service.save(90, {});
  for (const jpeg of [preview, await read(positivePath), await read(thumbPath)]) {
    const meta = await sharp(jpeg).metadata();
    expect(meta.icc.toString('ascii', 16, 20)).toBe('RGB ');
    const rgb = await sharp(jpeg, { ignoreIcc: true }).raw().toBuffer();
    [16, 73, 100].forEach((expected, i) => expect(Math.abs(rgb[i] - expected)).toBeLessThanOrEqual(3));
  }
  expect(await read(relative)).toEqual(source);
});

test('normal save publishes one coherent pair, preserves an original shared with legacy slots, and a retry reuses the result', async () => {
  const old = await addPhoto(1);
  const payload = { photo_id: 1, params_json: { exposure: 1 } };
  const first = (await request.post('/develop/save').send(payload).expect(200)).body;
  expect((await request.post('/develop/save').send(payload).expect(200)).body).toEqual(first);
  const photo = await row(1);
  expect(photo).toMatchObject({ original_rel_path: old, positive_rel_path: first.positivePath, full_rel_path: first.positivePath,
    thumb_rel_path: first.thumbPath, positive_thumb_rel_path: first.thumbPath, develop_params_json: '{"exposure":1}' });
  expect(await read(old)).toEqual(originals);
  for (const file of [first.positivePath, first.thumbPath]) expect((await sharp(await read(file)).metadata()).format).toBe('jpeg');
});

test('legacy positive-only input remains the source across different recipes, and shared references survive retirement', async () => {
  const old = await addPhoto(2, false);
  const a = await service.save(2, { exposure: 0 });
  await run("INSERT INTO photos(id, filename, original_rel_path) VALUES(20,'shared.jpg',?)", ['/uploads/' + a.positivePath]);
  await run('INSERT INTO rolls(id,title,cover_photo) VALUES(20,?,?)', ['cover', a.thumbPath]);
  const b = await service.save(2, { exposure: 1 });
  expect((await row(2)).full_rel_path).toBe(old);
  expect((await row(2)).original_rel_path).toBeNull();
  expect(service.getSourcePath(await row(2))).toBe(path.join(uploads, old));
  expect(await read(old)).toEqual(originals);
  for (const file of [a.positivePath, a.thumbPath, b.positivePath, b.thumbPath]) await expect(read(file)).resolves.toBeInstanceOf(Buffer);
});

test('thumbnail write and DB commit failures leave all previous pointers, recipe and bytes intact', async () => {
  await addPhoto(3);
  const previous = await service.save(3, {});
  const before = await row(3);
  const files = () => fs.readdir(path.join(uploads, 'digital')).then(list => list.filter(name => name.startsWith('3-')).sort());
  const initial = await files();
  const bytes = await read(previous.positivePath);
  const open = fs.open.bind(fs);
  const inject = jest.spyOn(fs, 'open').mockImplementation((file, mode) => {
    if (mode === 'wx' && String(file).endsWith('-develop-thumb.jpg')) throw new Error('thumbnail failed');
    return open(file, mode);
  });
  try { await expect(service.save(3, { exposure: 2 })).rejects.toThrow('thumbnail failed'); }
  finally { inject.mockRestore(); }
  await run("CREATE TRIGGER reject_develop BEFORE UPDATE ON photos WHEN NEW.id=3 BEGIN SELECT RAISE(ABORT,'commit failed'); END");
  try { await expect(service.save(3, { exposure: 2 })).rejects.toThrow('commit failed'); }
  finally { await run('DROP TRIGGER reject_develop'); }
  expect(await row(3)).toEqual(before);
  expect(await files()).toEqual(initial);
  expect(await read(previous.positivePath)).toEqual(bytes);
  await service.save(3, { exposure: 2 });
  await expect(read(previous.positivePath)).rejects.toMatchObject({ code: 'ENOENT' });
});

test('a concurrent edit wins as a whole and a stale startup rebuild cannot overwrite it', async () => {
  await addPhoto(4);
  const stale = await row(4);
  let release, notify;
  const hold = new Promise(resolve => { release = resolve; });
  const entered = new Promise(resolve => { notify = resolve; });
  const open = fs.open.bind(fs);
  let first = true;
  const inject = jest.spyOn(fs, 'open').mockImplementation(async (file, mode) => {
    if (first && mode === 'wx' && String(file).endsWith('-develop-thumb.jpg')) {
      first = false; notify(); await hold;
    }
    return open(file, mode);
  });
  try {
    const losing = service.save(4, { exposure: 1 });
    await entered;
    const winning = await service.save(4, { exposure: 2 });
    release();
    await expect(losing).rejects.toMatchObject({ status: 409 });
    await expect(service.rebuildImportedDerivatives(stale, false)).rejects.toMatchObject({ status: 409 });
    expect(await row(4)).toMatchObject({ positive_rel_path: winning.positivePath, thumb_rel_path: winning.thumbPath,
      develop_params_json: '{"exposure":2}' });
    const bytes = await read(winning.positivePath);
    await require('../digital-thumb-regen').regenDigitalThumbs();
    expect(await read(winning.positivePath)).toEqual(bytes);
    expect((await fs.readdir(path.join(uploads, 'digital'))).filter(n => n.startsWith('4-'))).toHaveLength(2);
  } finally { release(); inject.mockRestore(); }
});

test('startup rebuild publishes independent display and thumbnail paths, preserving shared legacy bytes', async () => {
  const jpeg = await addPhoto(5);
  const rawDisplay = await addPhoto(6);
  await run("UPDATE photos SET original_filename = 'capture.dng' WHERE id=6");
  const marker = path.join(uploads, 'digital', '.thumb-regen-400q80.done');
  await fs.rm(marker, { force: true });
  await require('../digital-thumb-regen').regenDigitalThumbs();
  const colour = await row(5);
  const raw = await row(6);
  expect(colour.positive_rel_path).not.toBe(jpeg);
  expect(colour.original_rel_path).toBe(jpeg);
  expect(raw.positive_rel_path).toBe(rawDisplay);
  expect(raw.thumb_rel_path).not.toBe(rawDisplay);
  expect(colour.develop_params_json).toBeNull();
  expect(raw.develop_params_json).toBeNull();
  for (const file of [jpeg, rawDisplay]) expect(await read(file)).toEqual(originals);
  for (const file of [colour.positive_rel_path, colour.thumb_rel_path, raw.thumb_rel_path]) {
    expect((await sharp(await read(file)).metadata()).format).toBe('jpeg');
  }
});
