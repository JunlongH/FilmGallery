const fs = require('fs');
const os = require('os');
const path = require('path');
const mockRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fg-batch-test-'));
process.env.ALLOWED_BROWSE_PATHS = mockRoot;
jest.mock('../../db', () => ({ all: jest.fn() }));
jest.mock('../../config/paths', () => ({ uploadsDir: mockRoot }));
jest.mock('../exif-service', () => ({ buildExifData: jest.fn(), writeExif: jest.fn(), writeExifWithExiftool: jest.fn() }));
const db = require('../../db');
const { batchDownload } = require('../download-service');
afterAll(() => fs.rmSync(mockRoot, { recursive: true, force: true }));

test('exclusive retry never overwrites an earlier successful file', async () => {
  const output = path.join(mockRoot, 'out');
  fs.mkdirSync(output);
  fs.writeFileSync(path.join(mockRoot, 'source.jpg'), 'new image');
  fs.writeFileSync(path.join(output, 'same.jpg'), 'earlier success');
  db.all.mockImplementation((sql, params, cb) => cb(null, [{ id: 5, filename: 'same.jpg', positive_rel_path: 'source.jpg' }]));
  const result = await batchDownload([5], 'positive', output, { exclusive: true });
  expect(result.failed).toBe(1);
  expect(result.errors[0].photoId).toBe(5);
  expect(fs.readFileSync(path.join(output, 'same.jpg'), 'utf8')).toBe('earlier success');
});

test('ordinary NAS download chooses a bounded unique name instead of overwriting an existing export', async () => {
  const output = path.join(mockRoot, 'out-unique');
  fs.mkdirSync(output);
  fs.writeFileSync(path.join(mockRoot, 'first.jpg'), 'photo one');
  fs.writeFileSync(path.join(mockRoot, 'second.jpg'), 'photo two');
  fs.writeFileSync(path.join(output, 'same.jpg'), 'user file');
  db.all.mockImplementation((_sql, ids, callback) => callback(null, ids.map((id, index) => ({
    id,
    filename: 'same.jpg',
    positive_rel_path: index === 0 ? 'first.jpg' : 'second.jpg',
  }))));

  const result = await batchDownload([5, 6], 'positive', output);

  expect(result.success).toBe(2);
  expect(result.files.map(file => path.basename(file))).toEqual(['same (1).jpg', 'same (2).jpg']);
  expect(fs.readFileSync(path.join(output, 'same.jpg'), 'utf8')).toBe('user file');
  expect(fs.readFileSync(path.join(output, 'same (1).jpg'), 'utf8')).toBe('photo one');
  expect(fs.readFileSync(path.join(output, 'same (2).jpg'), 'utf8')).toBe('photo two');
});

test('resumes after publication before item checkpoint without another export', async () => {
  const output = path.join(mockRoot, 'recovery');
  fs.mkdirSync(output);
  fs.writeFileSync(path.join(mockRoot, 'resume.jpg'), 'recoverable image');
  db.all.mockImplementation((_sql, _ids, callback) => callback(null, [{ id: 21, filename: 'resume.jpg', positive_rel_path: 'resume.jpg' }]));
  const saved = new Map();
  const checkpoint = { get: id => saved.get(id), set: async (id, value) => saved.set(id, value) };
  await expect(batchDownload([21], 'positive', output, { jobId: 'recovery-test', checkpoint, onItem: async () => { throw new Error('interrupted'); } })).rejects.toThrow('interrupted');
  fs.unlinkSync(path.join(mockRoot, 'resume.jpg'));
  db.all.mockImplementation(() => { throw new Error('photo query should not be needed'); });
  const items = [];
  await batchDownload([21], 'positive', output, { jobId: 'recovery-test', checkpoint, onItem: async item => items.push(item) });
  expect(items).toEqual([{ photoId: 21, file: path.join(output, 'resume.jpg') }]);
  expect(fs.readdirSync(output)).toEqual(['resume.jpg']);
});

test('writes EXIF before publishing and recovers atomic reservation fallback without overwriting', async () => {
  const output = path.join(mockRoot, 'exif-output');
  fs.mkdirSync(output);
  fs.writeFileSync(path.join(mockRoot, 'exif-source.jpg'), 'original');
  db.all.mockImplementation((sql, ids, callback) => callback(null, sql.includes('photo_tags') ? [] : [{ id: 31, filename: 'delivered.jpg', positive_rel_path: 'exif-source.jpg' }]));
  const exif = require('../exif-service');
  exif.writeExifWithExiftool.mockImplementation(async file => {
    expect(fs.existsSync(path.join(output, 'delivered.jpg'))).toBe(false);
    fs.appendFileSync(file, '+exif');
  });
  const result = await batchDownload([31], 'positive', output, { writeExif: true });
  expect(fs.readFileSync(result.files[0], 'utf8')).toBe('original+exif');
  const link = jest.spyOn(fs, 'linkSync').mockImplementation(() => { throw Object.assign(new Error('unsupported'), { code: 'ENOTSUP' }); });
  const saved = new Map();
  const checkpoint = { get: id => saved.get(id), set: async (id, value) => saved.set(id, value) };
  await expect(batchDownload([31], 'positive', output, { jobId: 'fallback', checkpoint, onItem: async () => { throw new Error('interrupted'); } })).rejects.toThrow('interrupted');
  fs.unlinkSync(path.join(mockRoot, 'exif-source.jpg'));
  db.all.mockImplementation(() => { throw new Error('photo query should not be needed'); });
  const items = [];
  await batchDownload([31], 'positive', output, { jobId: 'fallback', checkpoint, onItem: async item => items.push(item) });
  link.mockRestore();
  expect(items).toEqual([{ photoId: 31, file: path.join(output, 'delivered (1).jpg') }]);
  expect(fs.readFileSync(path.join(output, 'delivered.jpg'), 'utf8')).toBe('original+exif');
  expect(fs.readFileSync(path.join(output, 'delivered (1).jpg'), 'utf8')).toBe('original');
  expect(fs.existsSync(path.join(output, 'delivered (2).jpg'))).toBe(false);
});

test('reservation conflict preserves a replaced user file', async () => {
  const output = path.join(mockRoot, 'reservation-conflict');
  fs.mkdirSync(output);
  fs.writeFileSync(path.join(mockRoot, 'conflict-source.jpg'), 'image');
  db.all.mockImplementation((_sql, _ids, callback) => callback(null, [{ id: 40, filename: 'conflict.jpg', positive_rel_path: 'conflict-source.jpg' }]));
  const link = jest.spyOn(fs, 'linkSync').mockImplementation(() => { throw Object.assign(new Error('unsupported'), { code: 'ENOTSUP' }); });
  const originalWrite = fs.writeFileSync;
  const write = jest.spyOn(fs, 'writeFileSync').mockImplementation((file, data, options) => {
    originalWrite(file, data, options);
    if (file === path.join(output, 'conflict.jpg') && options?.flag === 'wx') originalWrite(file, 'user replacement');
  });
  try {
    const result = await batchDownload([40], 'positive', output);
    expect(result.files).toEqual([path.join(output, 'conflict (1).jpg')]);
    expect(fs.readFileSync(path.join(output, 'conflict.jpg'), 'utf8')).toBe('user replacement');
  } finally { write.mockRestore(); link.mockRestore(); }
});

test('rejects an unconfined recovery checkpoint without touching its files', async () => {
  const output = path.join(mockRoot, 'confined');
  fs.mkdirSync(output);
  const outside = path.join(mockRoot, 'outside-user.jpg');
  fs.writeFileSync(outside, 'user data');
  db.all.mockImplementation((_sql, _ids, callback) => callback(null, [{ id: 41, filename: 'safe.jpg', positive_rel_path: 'conflict-source.jpg' }]));
  const checkpoint = { get: () => ({ stagePath: outside, outputPath: outside, attempt: 0 }), set: jest.fn() };
  const result = await batchDownload([41], 'positive', output, { jobId: 'bad', checkpoint });
  expect(result.failed).toBe(1);
  expect(result.errors[0].error).toMatch(/checkpoint path/);
  expect(fs.readFileSync(outside, 'utf8')).toBe('user data');
});

 test.each(['partial-copy', 'stage-renamed'])('recovers interruption at %s without touching unrelated files', async phase => {
  const output = path.join(mockRoot, `window-${phase}`);
  fs.mkdirSync(output);
  const source = path.join(mockRoot, `${phase}.jpg`);
  fs.writeFileSync(source, 'complete source data');
  fs.writeFileSync(path.join(output, 'user.jpg'), 'keep me');
  db.all.mockImplementation((_sql, _ids, cb) => cb(null, [{ id: 51, filename: 'result.jpg', positive_rel_path: path.basename(source) }]));
  const saved = new Map();
  const checkpoint = { get: id => saved.get(id), set: async (id, value) => saved.set(id, value) };
  const failure = Object.assign(new Error('simulated crash'), { checkpointFailure: true });
  let spy;
  if (phase === 'partial-copy') {
    spy = jest.spyOn(fs.promises, 'copyFile').mockImplementation(async (_source, dest) => { fs.writeFileSync(dest, 'partial'); throw failure; });
  } else {
    const rename = fs.renameSync;
    spy = jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => { rename(from, to); throw failure; });
  }
  try {
    await expect(batchDownload([51], 'positive', output, { jobId: 'window', checkpoint })).rejects.toThrow('simulated crash');
  } finally { spy.mockRestore(); }
  const result = await batchDownload([51], 'positive', output, { jobId: 'window', checkpoint });
  expect(result.success).toBe(1);
  expect(fs.readFileSync(path.join(output, 'result.jpg'), 'utf8')).toBe('complete source data');
  expect(fs.readFileSync(path.join(output, 'user.jpg'), 'utf8')).toBe('keep me');
  expect(fs.readdirSync(output).sort()).toEqual(['result.jpg', 'user.jpg']);
});

test('completed-stage recovery removes only the same hard link', () => {
  const { removeCompletedStage } = require('../download-service');
  const output = path.join(mockRoot, 'completed-cleanup');
  fs.mkdirSync(output);
  const stage = path.join(output, '.filmgallery-cleanup-99.tmp');
  const delivered = path.join(output, 'delivered.jpg');
  const cp = { stagePath: stage, outputPath: delivered, attempt: 0 };
  fs.writeFileSync(delivered, 'delivered');
  fs.writeFileSync(stage, 'user replacement');
  removeCompletedStage(output, 'cleanup', 99, cp, delivered);
  expect(fs.readFileSync(stage, 'utf8')).toBe('user replacement');
  fs.unlinkSync(stage);
  fs.linkSync(delivered, stage);
  removeCompletedStage(output, 'cleanup', 99, cp, delivered);
  expect(fs.existsSync(stage)).toBe(false);
  expect(fs.readFileSync(delivered, 'utf8')).toBe('delivered');
});
