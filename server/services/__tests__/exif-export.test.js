const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const sharp = require('sharp');
const { ExifTool, exiftool } = require('exiftool-vendored');
const { APP_VERSION } = require('../../constants/app-info');
const { buildExifData, writeExifWithExiftool, parseShutterSpeed } = require('../exif-service');

const writes = jest.spyOn(ExifTool.prototype, 'write');
const directory = fs.mkdtemp(path.join(os.tmpdir(), 'filmgallery-exif-test-'));

afterAll(async () => {
  const writers = new Set(writes.mock.contexts);
  writes.mockRestore();
  await Promise.all([...writers, exiftool].map(tool => tool.end()));
  await fs.rm(await directory, { recursive: true, force: true });
});

test.each([['0.8', 0.8], [1.5, 1.5], ['1/2.5', 0.4], ['1/125', 0.008], ['1/0', null], ['-1', null]])(
  'exports shutter %s as its original duration', (value, expected) => {
    const fraction = parseShutterSpeed(value);
    expect(fraction && fraction.numerator / fraction.denominator).toBe(expected);
  }
);

test('exports precision from a legacy inline timestamp in its original wall clock', () => {
  expect(buildExifData({ taken_at: '2025-01-02T08:09:03.0007-03:30' })).toMatchObject({
    DateTimeOriginal: '2025:01:02 08:09:03', SubSecTimeOriginal: '0007', OffsetTimeOriginal: '-03:30'
  });
});

test('rewrites a digital JPEG with effective names, original wall clock precision, GPS, and human-entered text', async () => {
  const file = path.join(await directory, 'digital.jpg');
  await sharp({ create: { width: 5, height: 5, channels: 3, background: '#234' } }).jpeg().toFile(file);
  const metadata = buildExifData({
    source_type: 'digital', source_make: 'Example', source_model: 'Camera', camera_metadata_source: 'source_exif',
    effective_camera: 'Example Camera', effective_lens: 'Frame lens', effective_photographer: '本帧作者',
    source_software: 'Camera firmware', flash_state: 0, white_balance: 'Auto', color_space: 'sRGB', shutter_speed: '0.8',
    copyright: 'Explicit rights', caption: '说明', notes: '备注', date_taken: '2024-06-07', time_taken: '11:20:31',
    capture_offset: '+08:00', capture_subseconds: '0030', latitude: 0, longitude: -104.5, altitude: -3.25
  });
  await writeExifWithExiftool(file, metadata, { keywords: ['用户标签'] });
  const tags = await exiftool.read(file, { readArgs: ['-EXIF:Flash#', '-SubSecTimeOriginal#', '-Composite:GPSAltitude#', '-all'] });
  expect(tags).toMatchObject({ Make: 'Example', Model: 'Camera', LensModel: 'Frame lens', Artist: '本帧作者', Flash: 0,
    ColorSpace: 'sRGB', ExposureTime: 0.8, Copyright: 'Explicit rights', ImageDescription: '说明', UserComment: '备注',
    Software: 'FilmGallery v' + APP_VERSION, GPSLatitude: 0, GPSLongitude: -104.5, GPSAltitude: -3.25,
    OffsetTimeOriginal: '+08:00', SubSecTimeOriginal: '0030' });
  expect(tags.DateTimeOriginal.rawValue).toBe('2024:06:07 11:20:31.0030+08:00');
  const raw = await exiftool.readRaw(file, ['-G1', '-EXIF:DateTimeOriginal']);
  expect(raw['ExifIFD:DateTimeOriginal']).toBe('2024:06:07 11:20:31');
  expect([tags.Subject].flat()).toEqual(['用户标签']);
  expect(tags.ScannerMake).toBeUndefined();
  expect(tags.CreateDate).toBeUndefined();
});

test.each([['film', null], ['digital', '+08:00']])('keeps minute precision in raw XMP for %s records', async (source_type, capture_offset) => {
  const file = path.join(await directory, source_type + '-minute.jpg');
  await sharp({ create: { width: 5, height: 5, channels: 3, background: '#345' } }).jpeg().toFile(file);
  await exiftool.write(file, {
    'EXIF:DateTimeOriginal': '2024:06:07 11:20:00', 'EXIF:OffsetTimeOriginal': '-04:00', 'EXIF:SubSecTimeOriginal': '123',
    'XMP-exif:DateTimeOriginal': '2024-06-07T11:20:00.123-04:00'
  });
  await writeExifWithExiftool(file, buildExifData({ source_type, capture_offset, date_taken: '2024-06-07', time_taken: '11:20' }));
  const raw = await exiftool.readRaw(file, ['-G1', '-EXIF:DateTimeOriginal', '-EXIF:SubSecTimeOriginal', '-EXIF:OffsetTimeOriginal', '-XMP-exif:DateTimeOriginal']);
  for (const key of ['ExifIFD:DateTimeOriginal', 'ExifIFD:OffsetTimeOriginal', 'ExifIFD:SubSecTimeOriginal', 'XMP-exif:DateTimeOriginal']) {
    expect(raw[key]).toBeUndefined();
  }
  const bytes = (await fs.readFile(file)).toString('utf8');
  expect(bytes).toContain(`<photoshop:DateCreated>2024-06-07T11:20${capture_offset || ''}</photoshop:DateCreated>`);
  expect(buildExifData({ date_taken: '2024-06-07', time_taken: '11:20:00' }).DateTimeOriginal).toBe('2024:06:07 11:20:00');
});

test('film-only metadata has its own fields, date-only and explicitly unknown records clear stale JPEG tags', async () => {
  const file = path.join(await directory, 'film.jpg');
  await sharp({ create: { width: 5, height: 5, channels: 3, background: '#345' } }).withIccProfile('srgb').jpeg().toFile(file);
  const icc = (await sharp(file).metadata()).icc;
  await exiftool.write(file, { Artist: 'Other', Make: 'Scan camera', LensModel: 'Old optics',
    DateTimeOriginal: '2024:06:07 12:00:00', GPSLatitude: 5, GPSLongitude: 7, GPSAltitude: 80,
    UserComment: 'old note', Subject: ['old tag'] });
  const row = { date_taken: '2024-06-07', taken_at: '2024-06-07T12:00:00', source_make: 'Scanner maker',
    film_name: 'Stock', develop_lab: 'Lab', effective_camera: null, effective_lens: null,
    effective_photographer: null, caption: 'Frame', notes: 'Keep this', altitude: 0 };
  await writeExifWithExiftool(file, buildExifData(row), { keywords: [] });
  expect((await sharp(file).metadata()).icc).toEqual(icc);
  const tags = await exiftool.read(file);
  expect(tags).toMatchObject({ ScannerMake: 'Scanner maker', FilmName: 'Stock', DevelopLab: 'Lab',
    ImageDescription: 'Frame', UserComment: 'Keep this', GPSAltitude: 0 });
  for (const key of ['Artist','Make','LensModel','Subject','GPSLatitude','GPSLongitude']) {
    expect(tags[key]).toBeUndefined();
  }
  const raw = await exiftool.readRaw(file, ['-G1', '-DateTimeOriginal', '-DateCreated']);
  expect(raw['ExifIFD:DateTimeOriginal']).toBeUndefined();
  expect(raw['XMP-photoshop:DateCreated']).toBe('2024:06:07');
});
