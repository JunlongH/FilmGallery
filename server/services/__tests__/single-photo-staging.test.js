const fs = require('fs');
const os = require('os');
const path = require('path');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fg-single-photo-'));
process.env.DATA_ROOT = tmp;
process.env.LOCAL_TMP_ROOT = tmp;
jest.mock('../../db', () => require('../../utils/db-coordinator').coordinateDatabase(new (require('sqlite3').Database)(':memory:')));
jest.mock('../../utils/prepared-statements', () => ({ getAsync: jest.fn(async (_key, [id]) => new Promise((resolve, reject) => require('../../db').get('SELECT MAX(CAST(frame_number AS INTEGER)) AS max_frame FROM photos WHERE roll_id = ?', [id], (err, row) => err ? reject(err) : resolve(row)))) }));
jest.mock('../scan-exif-service', () => ({ extractScannerInfo: async () => null }));
jest.mock('../image-processor', () => ({
  isRawFile: () => false,
  processToJpeg: async (source, dest) => require('fs').promises.copyFile(source, dest),
  generateThumbnail: async (source, dest) => require('fs').promises.copyFile(source, dest),
}));
const db = require('../../db');
const { uploadSinglePhoto } = require('../photo-upload-service');
const run = sql => new Promise((resolve, reject) => db.run(sql, err => err ? reject(err) : resolve()));
const all = sql => new Promise((resolve, reject) => db.all(sql, (err, rows) => err ? reject(err) : resolve(rows)));
const makeFile = name => { const p = path.join(tmp, `${name}.jpg`); fs.writeFileSync(p, name); return { path: p, originalname: `${name}.jpg` }; };
beforeAll(async () => {
  await run('CREATE TABLE films (id INTEGER PRIMARY KEY, iso)');
  await run('CREATE TABLE rolls (id INTEGER PRIMARY KEY, filmId, camera, lens, photographer)');
  await run('INSERT INTO rolls (id) VALUES (1)');
  await run('CREATE TABLE photos (id INTEGER PRIMARY KEY, roll_id, frame_number, filename, full_rel_path, thumb_rel_path, negative_rel_path, original_rel_path, positive_rel_path, positive_thumb_rel_path, negative_thumb_rel_path, is_negative_source, caption, taken_at, rating, camera, lens, photographer, source_make, source_model, source_software, source_lens, source_type, capture_offset, capture_subseconds, date_taken, time_taken, iso, scanner_equip_id, scan_resolution, scan_software, scan_date, scan_bit_depth)');
});
afterAll(async () => { await new Promise(resolve => db.close(resolve)); fs.rmSync(tmp, { recursive: true, force: true }); });
test('concurrent uploads allocate distinct frames with their own contents', async () => {
  const results = await Promise.all(['one', 'two'].map(name => uploadSinglePhoto({ rollId: 1, file: makeFile(name), options: { taken_at: '2026-07-20T08:17:45.004+08:00' } })));
  expect(new Set(results.map(x => x.filename)).size).toBe(2);
  expect(await all('SELECT source_type, date_taken, time_taken, capture_offset, capture_subseconds FROM photos LIMIT 1')).toEqual([{ source_type: 'film', date_taken: '2026-07-20', time_taken: '08:17:45', capture_offset: '+08:00', capture_subseconds: '004' }]);
  const contents = results.map(x => fs.readFileSync(path.join(tmp, 'uploads', x.fullRelPath), 'utf8')).sort();
  expect(contents).toEqual(['one', 'two']);
  expect((await all('SELECT * FROM photos')).length).toBe(2);
});
test('failed insert removes only its own files', async () => {
  await run("CREATE TRIGGER fail_insert BEFORE INSERT ON photos BEGIN SELECT RAISE(FAIL, 'failure'); END");
  const dir = path.join(tmp, 'uploads', 'rolls', '1', 'full');
  const before = fs.readdirSync(dir).sort();
  await expect(uploadSinglePhoto({ rollId: 1, file: makeFile('failed') })).rejects.toThrow('failure');
  expect(fs.readdirSync(dir).sort()).toEqual(before);
  expect((await all('SELECT * FROM photos')).length).toBe(2);
  expect(fs.readdirSync(path.join(tmp, 'uploads', 'rolls', '1')).filter(x => x.startsWith('.photo-stage-'))).toEqual([]);
});

test('existing destination is never overwritten or deleted', async () => {
  await run('DROP TRIGGER fail_insert');
  const fullDir = path.join(tmp, 'uploads', 'rolls', '1', 'full');
  const existing = path.join(fullDir, '1_03.jpg');
  fs.writeFileSync(existing, 'keep');
  await expect(uploadSinglePhoto({ rollId: 1, file: makeFile('conflict') })).rejects.toMatchObject({ code: 'EEXIST' });
  expect(fs.readFileSync(existing, 'utf8')).toBe('keep');
  expect((await all('SELECT * FROM photos')).length).toBe(2);
});

test('unsupported hard links publish by renaming onto exclusively reserved files', async () => {
  fs.unlinkSync(path.join(tmp, 'uploads', 'rolls', '1', 'full', '1_03.jpg'));
  const links = jest.spyOn(fs.promises, 'link').mockRejectedValue(Object.assign(new Error('unsupported'), { code: 'ENOTSUP' }));
  try {
    const result = await uploadSinglePhoto({ rollId: 1, file: makeFile('fallback') });
    expect(fs.readFileSync(path.join(tmp, 'uploads', result.fullRelPath), 'utf8')).toBe('fallback');
    expect(links).toHaveBeenCalled();
  } finally { links.mockRestore(); }
});
test('failed fallback rename cleans reserved files without disturbing other photos', async () => {
  const links = jest.spyOn(fs.promises, 'link').mockRejectedValue(Object.assign(new Error('unsupported'), { code: 'EPERM' }));
  const originalRename = fs.promises.rename.bind(fs.promises);
  const rename = jest.spyOn(fs.promises, 'rename').mockImplementation(async (src, dest, ...args) => {
    if (String(dest).endsWith('1_04.jpg')) throw new Error('rename failed');
    return originalRename(src, dest, ...args);
  });
  try {
    await expect(uploadSinglePhoto({ rollId: 1, file: makeFile('fallback-failed') })).rejects.toThrow('rename failed');
    expect(fs.existsSync(path.join(tmp, 'uploads', 'rolls', '1', 'full', '1_04.jpg'))).toBe(false);
    expect(fs.readFileSync(path.join(tmp, 'uploads', 'rolls', '1', 'full', '1_03.jpg'), 'utf8')).toBe('fallback');
    expect((await all('SELECT * FROM photos')).length).toBe(3);
  } finally { links.mockRestore(); rename.mockRestore(); }
});
