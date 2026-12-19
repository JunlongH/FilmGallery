/**
 * Tests for digital-import-service.preview() — the server-side analysis step
 * that hashes + dedups + EXIFs each uploaded file.
 *
 * Locks the multi-file contract: preview() must iterate ALL files
 * deterministically (single-shape loop, no shared mutable state that breaks
 * under batch). Regression guard for the mobile "multi-photo import fails to
 * reach reviewing" symptom — the service side must not be the cause.
 */
const path = require('path');
const os = require('os');
const fs = require('fs');

jest.mock('../../utils/prepared-statements', () => ({
  getAsync: jest.fn().mockResolvedValue(null),
  allAsync: jest.fn().mockResolvedValue([]),
}));

jest.mock('exiftool-vendored', () => ({
  exiftool: { read: jest.fn().mockResolvedValue(null) },
}));

// db-helpers.runAsync is used by execute()/processOne()/rollbackPartial;
// not touched by preview(), so safe to mock globally.
jest.mock('../../utils/db-helpers', () => ({
  runAsync: jest.fn(),
  allAsync: jest.fn(),
  getAsync: jest.fn(),
  withTransaction: fn => fn(),
}));
jest.mock('../digital-import-job-store', () => ({ setSession: jest.fn().mockResolvedValue(), isCancelRequested: jest.fn().mockResolvedValue(false), beginCommit: jest.fn().mockResolvedValue(true) }));

jest.mock('sharp', () => {
  const chain = {
    metadata: jest.fn().mockResolvedValue({ format: 'jpeg' }),
    rotate: jest.fn().mockReturnThis(),
    clone: jest.fn().mockReturnThis(),
    jpeg: jest.fn().mockReturnThis(),
    resize: jest.fn().mockReturnThis(),
    toFile: jest.fn().mockResolvedValue(undefined),
    toBuffer: jest.fn().mockResolvedValue(Buffer.from('jpeg')),
  };
  const factory = jest.fn(() => chain);
  factory.cache = jest.fn();
  return factory;
});

const PreparedStmt = require('../../utils/prepared-statements');
const dbHelpers = require('../../utils/db-helpers');
const digitalFileService = require('../digital-file-service');
const { exiftool } = require('exiftool-vendored');
const service = require('../digital-import-service');

async function makeTmpFile(name, content) {
  const filePath = path.join(os.tmpdir(), `dit-${Date.now()}-${name}`);
  await fs.promises.writeFile(filePath, Buffer.from(content));
  return filePath;
}

describe('digital-import-service.preview — multi-file', () => {
  let tmpFiles = [];
  afterEach(async () => {
    await Promise.all(
      tmpFiles.map((f) => fs.promises.unlink(f).catch(() => {})),
    );
    tmpFiles = [];
    PreparedStmt.getAsync.mockReset();
    PreparedStmt.getAsync.mockResolvedValue(null);
    exiftool.read.mockReset();
    exiftool.read.mockResolvedValue(null);
  });

  test('processes multiple JPEG files, returns correct per-item shape', async () => {
    const paths = await Promise.all([
      makeTmpFile('a.jpg', 'jpeg-bytes-A'),
      makeTmpFile('b.jpg', 'jpeg-bytes-B'),
      makeTmpFile('c.jpg', 'jpeg-bytes-C'),
    ]);
    tmpFiles = paths;

    const files = paths.map((p, i) => ({
      path: p,
      originalname: `photo${i + 1}.jpg`,
      size: 12,
    }));

    const result = await service.preview(files);

    expect(result.total).toBe(3);
    expect(result.items).toHaveLength(3);
    expect(result.duplicates).toBe(0);
    expect(result.jpeg).toBe(3);
    expect(result.raws).toBe(0);
    expect(result.rawUnsupported).toBe(0);
    result.items.forEach((item, i) => {
      expect(item.file.originalname).toBe(`photo${i + 1}.jpg`);
      expect(typeof item.hash).toBe('string');
      expect(item.hash).toHaveLength(64); // sha256 hex
      expect(item.duplicate).toBe(false);
      expect(item.existingId).toBe(null);
      expect(item.isRaw).toBe(false);
      expect(item.rawSupported).toBe(null);
    });
  });

  test('NAS accepts signed JPEG previews and rejects RAW, renamed images and altered execute items', async () => {
    const previousMode = process.env.SERVER_MODE;
    process.env.SERVER_MODE = 'nas';
    try {
      const file = { path: await makeTmpFile('nas.jpg', 'sample'), originalname: 'photo.JPG', size: 6 };
      tmpFiles.push(file.path);
      const { items: [item] } = await service.preview([file]);
      expect(service.isAcceptedPreview(JSON.parse(JSON.stringify(item)))).toBe(true);
      expect(service.isAcceptedPreview({ ...item, file: { ...file, path: 'changed' } })).toBe(false);
      expect(service.isAcceptedPreview({ ...item, isRaw: true })).toBe(false);
      expect(service.isAcceptedPreview({ ...item, previewSignature: undefined })).toBe(false);
      await expect(service.preview([{ ...file, originalname: 'photo.dng' }])).rejects.toMatchObject({ status: 415 });
      require('sharp')().metadata.mockResolvedValueOnce({ format: 'png' });
      await expect(service.preview([file])).rejects.toMatchObject({ code: 'JPEG_REQUIRED' });
    } finally {
      if (previousMode === undefined) delete process.env.SERVER_MODE;
      else process.env.SERVER_MODE = previousMode;
    }
  });

  test('computes distinct sha256 hashes per distinct file content', async () => {
    const paths = await Promise.all([
      makeTmpFile('u1', 'unique-content-one'),
      makeTmpFile('u2', 'unique-content-two'),
    ]);
    tmpFiles = paths;

    const result = await service.preview(
      paths.map((p, i) => ({ path: p, originalname: `u${i}.jpg`, size: 1 })),
    );

    const hashes = result.items.map((i) => i.hash);
    expect(hashes[0]).not.toBe(hashes[1]);
  });

  test('flags duplicate when PreparedStmt returns an existing row', async () => {
    const fp = await makeTmpFile('dup', 'dup-content');
    tmpFiles = [fp];
    PreparedStmt.getAsync.mockResolvedValueOnce({ id: 42 });

    const result = await service.preview([
      { path: fp, originalname: 'dup.jpg', size: 1 },
    ]);

    expect(result.duplicates).toBe(1);
    expect(result.items[0].duplicate).toBe(true);
    expect(result.items[0].existingId).toBe(42);
  });

  test('excludes duplicates from exif_summary', async () => {
    const a = await makeTmpFile('sum-a', 'content-a');
    const b = await makeTmpFile('sum-b', 'content-b');
    tmpFiles = [a, b];
    PreparedStmt.getAsync
      .mockResolvedValueOnce({ id: 7 }) // first is dup
      .mockResolvedValueOnce(null); // second is new

    const result = await service.preview([
      { path: a, originalname: 'a.jpg', size: 1 },
      { path: b, originalname: 'b.jpg', size: 1 },
    ]);

    expect(result.duplicates).toBe(1);
    // summarizeExif runs on non-duplicates only — must not crash and must
    // return a summary object. With EXIF unavailable/empty the camera name
    // falls back to 'Unknown'; we only assert shape here, not specific values.
    expect(result.exif_summary).toEqual(
      expect.objectContaining({ dateRange: null, hasGps: false }),
    );
    expect(Array.isArray(result.exif_summary.cameras)).toBe(true);
  });

  test('handles a large batch (20 files) without state corruption', async () => {
    const names = Array.from({ length: 20 }, (_, i) => `batch-${i}.jpg`);
    const paths = await Promise.all(
      names.map((n, i) => makeTmpFile(n, `content-${i}`)),
    );
    tmpFiles = paths;

    const result = await service.preview(
      paths.map((p, i) => ({ path: p, originalname: names[i], size: 10 })),
    );

    expect(result.total).toBe(20);
    expect(result.items).toHaveLength(20);
    // Every item must have a hash and an originalname
    expect(result.items.every((i) => i.hash && i.file.originalname)).toBe(true);
    // Filenames preserved in order
    expect(result.items.map((i) => i.file.originalname)).toEqual(names);
  });

  test('normalizes ExposureTime to canonical shutter strings', async () => {
    const cases = [
      ['1/125', '1/125'],   // exiftool fractional string — kept
      ['1/60', '1/60'],
      ['0.008', '1/125'],   // decimal-seconds string — converted
      [0.008, '1/125'],     // decimal-seconds number — converted
      [2.5, '2.5'],         // long exposure ≥ 1s — plain seconds
      [0.8, '0.8'],
      ['0.6', '0.6'],
      [10.125, '10.125'],
      ['30', '30'],
    ];
    const paths = await Promise.all(
      cases.map((_, i) => makeTmpFile(`sh-${i}`, `shutter-${i}`)),
    );
    tmpFiles = paths;
    cases.forEach(([raw], i) => {
      exiftool.read.mockResolvedValueOnce({ ExposureTime: raw });
    });

    const result = await service.preview(
      paths.map((p, i) => ({ path: p, originalname: `sh${i}.jpg`, size: 1 })),
    );

    expect(result.items.map((i) => i.exif && i.exif.exposureTime)).toEqual(
      cases.map(([, expected]) => expected),
    );
  });

  test('retains explicit EXIF description, authorship, flash bits, color and capture precision', async () => {
    exiftool.read.mockResolvedValueOnce({
      DateTimeOriginal: { rawValue: '2026:08:07 14:30:05' },
      SubSecDateTimeOriginal: { rawValue: '2026:08:07 14:30:05.0030+08:00' },
      ColorSpace: 'sRGB', ColorSpaceData: 'RGB', WhiteBalance: 0,
      Flash: 0, Artist: 'Artist', Copyright: 'Rights', UserComment: 'Notes', ImageDescription: 'Caption',
      GPSLatitude: 0, GPSLongitude: 0, GPSAltitudeRef: 1, GPSAltitude: 2,
    });
    expect(await service.safeParseExif('sample.jpg')).toMatchObject({
      dateTimeOriginal: '2026-08-07 14:30:05', captureSubseconds: '0030', captureOffset: '+08:00',
      colorSpace: 'sRGB', whiteBalance: '0', flashState: 0, photographer: 'Artist', copyright: 'Rights',
      notes: 'Notes', caption: 'Caption', gpsLatitude: 0, gpsLongitude: 0, altitude: -2,
    });
    exiftool.read.mockResolvedValueOnce({
      DateTimeOriginal: { rawValue: '2026:08:07', tzoffsetMinutes: -240, inferredZone: true },
    });
    expect(await service.safeParseExif('date-only.jpg')).toEqual({ dateTimeOriginal: '2026-08-07' });
    exiftool.read.mockResolvedValueOnce({ DateTimeOriginal: '2026:02:30 12:34:56', Creator: ['A', 'B'],
      Description: { 'x-default': 'XMP caption' }, Rights: 'Explicit XMP rights' });
    expect(await service.safeParseExif('xmp.jpg')).toEqual({ photographer: 'A; B', caption: 'XMP caption', copyright: 'Explicit XMP rights' });
  });

  test('unparseable ExposureTime yields no exposureTime field (not NaN)', async () => {
    const fp = await makeTmpFile('bad-shutter', 'bad-shutter-content');
    tmpFiles = [fp];
    exiftool.read.mockResolvedValueOnce({ ExposureTime: 'Bulb' });

    const result = await service.preview([
      { path: fp, originalname: 'bad.jpg', size: 1 },
    ]);

    expect(result.items[0].exif).not.toBeNull();
    expect(result.items[0].exif.exposureTime).toBeUndefined();
  });
});

// ── execute() — cancellation cleanup ────────────────────────────────────────
//
// Cancellation retains committed photos, hides empty sessions, and releases upload sources.
describe('digital-import-service.execute — cancellation cleanup', () => {
  const fsp = fs.promises;
  let fspSpies;
  let ensureDirsSpy;
  let jobRegistry;

  beforeEach(() => {
    fspSpies = {
      access: jest.spyOn(fsp, 'access').mockResolvedValue(undefined),
      mkdir: jest.spyOn(fsp, 'mkdir').mockResolvedValue(undefined),
      copyFile: jest.spyOn(fsp, 'copyFile').mockResolvedValue(undefined),
      open: jest.spyOn(fsp, 'open').mockResolvedValue({writeFile: jest.fn().mockResolvedValue(), close: jest.fn().mockResolvedValue(), stat: jest.fn().mockResolvedValue({dev:1,ino:1,size:1,mtimeNs:1,ctimeNs:1})}),
      readFile: jest.spyOn(fsp, 'readFile').mockResolvedValue(Buffer.from('img-bytes')),
      unlink: jest.spyOn(fsp, 'unlink').mockResolvedValue(undefined),
    };
    ensureDirsSpy = jest.spyOn(digitalFileService, 'ensureDigitalDirs').mockResolvedValue(undefined);

    let photoId = 1;
    dbHelpers.runAsync.mockImplementation((sql) => {
      if (/INSERT INTO digital_sessions/.test(sql)) {
        return Promise.resolve({ lastID: 9001, changes: 1 });
      }
      if (/INSERT INTO photos/.test(sql)) {
        return Promise.resolve({ lastID: photoId++, changes: 1 });
      }
      return Promise.resolve({ changes: 1 });
    });

    jobRegistry = {
      start: jest.fn(),
      tick: jest.fn(),
      isCancelled: jest.fn().mockReturnValue(false),
      markCancelled: jest.fn(),
      complete: jest.fn(),
      fail: jest.fn(),
      recordError: jest.fn(),
      get: jest.fn().mockReturnValue(null),
    };
  });

  afterEach(() => {
    fspSpies.access.mockRestore();
    fspSpies.mkdir.mockRestore();
    fspSpies.copyFile.mockRestore();
    fspSpies.open.mockRestore();
    fspSpies.readFile.mockRestore();
    fspSpies.unlink.mockRestore();
    ensureDirsSpy.mockRestore();
    dbHelpers.runAsync.mockReset();
  });

  test('mid-batch cancellation preserves committed photos and reports count', async () => {
    jobRegistry.isCancelled.mockReturnValueOnce(false).mockReturnValueOnce(false).mockReturnValueOnce(true);
    const items = ['a','b','c'].map(name => ({file:{path:`/tmp/${name}.jpg`,originalname:`${name}.jpg`}, hash:name, exif:{}}));
    await service.execute({items}, 'job-cancel-1', jobRegistry);
    expect(dbHelpers.runAsync.mock.calls.some(([sql]) => /^DELETE FROM photos/.test(sql))).toBe(false);
    expect(dbHelpers.runAsync).toHaveBeenCalledWith('UPDATE digital_sessions SET file_count = ? WHERE id = ?', [2,9001]);
    expect(jobRegistry.markCancelled).toHaveBeenCalledWith('job-cancel-1', {sessionId:9001,imported:2});
    expect(jobRegistry.complete).not.toHaveBeenCalled();
  });

  test('two jobs releasing the same preview concurrently clean it exactly once', async () => {
    jobRegistry.isCancelled.mockReturnValue(true);
    const file = { path: '/tmp/shared-preview.jpg', originalname: 'shared.jpg' };
    const items = [{ file, hash: 'shared', exif: {} }];
    await Promise.all([
      service.execute({ items }, 'first-job', jobRegistry),
      service.execute({ items }, 'second-job', jobRegistry),
    ]);
    expect(fspSpies.unlink.mock.calls.filter(([name]) => name === file.path)).toHaveLength(1);
    expect(jobRegistry.markCancelled).toHaveBeenCalledTimes(2);
  });

  test('cancel with zero photos processed: no file/row cleanup, session still soft-deleted', async () => {
    // isCancelled true on the very first check — nothing processed yet.
    jobRegistry.isCancelled.mockReturnValue(true);

    const items = [
      { file: { path: '/tmp/di-x.jpg', originalname: 'x.jpg', size: 10 }, hash: 'h1', duplicate: false, exif: {} },
    ];

    await service.execute({ items }, 'job-cancel-empty', jobRegistry);

    // No photo rows to delete, no display/thumb/original to unlink.
    const deleteCalls = dbHelpers.runAsync.mock.calls.filter(
      ([sql]) => /^DELETE FROM photos WHERE id = \?/.test(sql),
    );
    expect(deleteCalls).toHaveLength(0);

    // Session was created, so it must be soft-deleted to avoid a ghost row.
    const sessionDelCalls = dbHelpers.runAsync.mock.calls.filter(
      ([sql]) => /^UPDATE digital_sessions SET deleted_at = CURRENT_TIMESTAMP WHERE id = \? AND deleted_at IS NULL/.test(sql),
    );
    expect(sessionDelCalls).toHaveLength(1);

    // Temp cleanup still runs.
    expect(fspSpies.unlink).toHaveBeenCalledWith('/tmp/di-x.jpg');
    expect(jobRegistry.markCancelled).toHaveBeenCalledWith('job-cancel-empty', {sessionId:9001,imported:0});
  });

  test('encoding failure rolls back the item and continues', async () => {
    require('sharp')().toBuffer.mockRejectedValueOnce(new Error('sharp encode failed'));
    const items = ['fail','ok'].map(name => ({file:{path:`/tmp/${name}.jpg`,originalname:`${name}.jpg`}, hash:name, exif:{}}));
    await service.execute({items}, 'job-fail-1', jobRegistry);
    expect(jobRegistry.recordError).toHaveBeenCalledWith('job-fail-1','fail.jpg','sharp encode failed');
    expect(jobRegistry.complete).toHaveBeenCalledWith('job-fail-1', expect.objectContaining({imported:1}));
  });

  test('processOne splits EXIF datetime into date_taken/time_taken and stores canonical shutter speed', async () => {
    const items = [
      {
        file: { path: '/tmp/di-dt.jpg', originalname: 'dt.jpg', size: 10 },
        hash: 'h1',
        duplicate: false,
        exif: {
          dateTimeOriginal: '2026-08-07 14:30:05', exposureTime: '1/125',
          gpsLatitude: 0, gpsLongitude: 0, altitude: 0, photographer: 'A',
          caption: 'C', notes: 'N', copyright: 'R', flashState: 0, captureOffset: '+01:00', captureSubseconds: '0004',
        },
      },
      {
        file: { path: '/tmp/di-nodt.jpg', originalname: 'nodt.jpg', size: 10 },
        hash: 'h2',
        duplicate: false,
        exif: {},
      },
    ];

    await service.execute({ items }, 'job-dt-1', jobRegistry);

    const insertCalls = dbHelpers.runAsync.mock.calls.filter(
      ([sql]) => /INSERT INTO photos/.test(sql),
    );
    expect(insertCalls).toHaveLength(2);

    // Param order: sessionId, hash, filename, original_filename, date_taken,
    // time_taken, focal_length, aperture, shutter_speed, iso, ...
    const withDt = insertCalls[0][1];
    expect(withDt[4]).toBe('2026-08-07');
    expect(withDt[5]).toBe('14:30:05');
    expect(withDt[8]).toBe('1/125');
    expect(withDt.slice(12, 15)).toEqual([0, 0, 0]);
    expect(withDt.slice(24,32)).toEqual(['C', 'N', 'A', 'R', 0, '+01:00', '0004', 'A']);

    const noDt = insertCalls[1][1];
    expect(noDt[4]).toBe(null);
    expect(noDt[5]).toBe(null);
    expect(noDt[8]).toBe(null);
  });
});
