const sqlite3 = require('sqlite3');
const { photoForClient, METADATA_COLUMNS, METADATA_JOINS, camera, lens, photographer, countMetadata } = require('../photo-metadata-sql');

let db;
const rows = (sql, params = []) => new Promise((resolve, reject) =>
  db.all(sql, params, (err, result) => err ? reject(err) : resolve(result))
);
const from = `FROM photos p LEFT JOIN rolls r ON r.id = p.roll_id ${METADATA_JOINS}`;

beforeAll(async () => {
  db = new sqlite3.Database(':memory:');
  await new Promise((resolve, reject) => db.exec(`
    CREATE TABLE rolls(id INTEGER PRIMARY KEY, camera, lens, photographer, camera_equip_id, lens_equip_id);
    CREATE TABLE equip_cameras(id INTEGER PRIMARY KEY, name, brand, model, has_fixed_lens, fixed_lens_focal_length, fixed_lens_max_aperture);
    CREATE TABLE equip_lenses(id INTEGER PRIMARY KEY, name, brand, model);
    CREATE TABLE photos(id INTEGER PRIMARY KEY, roll_id, source_type, camera, lens, photographer, camera_equip_id, lens_equip_id,
      camera_unknown DEFAULT 0, lens_unknown DEFAULT 0, photographer_unknown DEFAULT 0, source_make, source_model, source_lens,
      source_artist, deleted_at, date_taken, time_taken, taken_at);
    INSERT INTO equip_cameras VALUES(1,'Roll camera','Catalog','Roll body',0,NULL,NULL),(2,'Compact',NULL,'Body',1,35,2.8);
    INSERT INTO equip_lenses VALUES(3,'Roll lens','Catalog','Optic');
    INSERT INTO rolls VALUES(1,'Roll camera text','Roll lens text','Roll author',1,3);
    INSERT INTO photos(id,roll_id,source_type,camera,lens,photographer) VALUES
      (1,1,'film','Frame camera','Frame lens','Frame author'), (2,1,NULL,NULL,NULL,NULL);
    INSERT INTO photos(id,roll_id,source_type,camera_equip_id) VALUES(3,1,'film',2);
    INSERT INTO photos(id,roll_id,source_type,source_make,source_model,source_lens,source_artist) VALUES
      (4,1,'digital','Source','Body','Source optics','Source author');
    INSERT INTO photos(id,roll_id,source_type,camera_unknown,lens_unknown,photographer_unknown) VALUES(5,1,'film',1,1,1);
    INSERT INTO photos(id,roll_id,deleted_at) VALUES(6,1,'yesterday');
  `, error => error ? reject(error) : resolve()));
});

afterAll(() => new Promise((resolve, reject) => db.close(error => error ? reject(error) : resolve())));

test('resolves whole equipment records, frame overrides, film inheritance, fixed lenses, digital originals and explicit unknown', async () => {
  const photos = await rows(`SELECT p.*, ${METADATA_COLUMNS}, meta_camera.brand AS selected_brand ${from} WHERE p.deleted_at IS NULL ORDER BY p.id`);
  expect(photos.map(p => [p.effective_camera, p.effective_lens, p.effective_photographer])).toEqual([
    ['Frame camera','Frame lens','Frame author'], ['Roll camera','Roll lens','Roll author'],
    ['Compact','Compact 35mm f/2.8','Roll author'], ['Source Body','Source optics','Source author'], [null,null,null]
  ]);
  expect(photos.map(p => [p.camera_metadata_source, p.lens_metadata_source, p.photographer_metadata_source])).toEqual([
    ['photo_text','photo_text','photo_text'], ['roll_equipment','roll_equipment','roll_text'],
    ['photo_equipment','fixed_lens','roll_text'], ['source_exif','source_exif','source_exif'], ['unknown','unknown','unknown']
  ]);
  expect(photos[0].effective_lens_equip_id).toBeNull();
  expect(photos[2].selected_brand).toBeNull();
  expect(photos[1].lens).toBeNull();
  expect(photoForClient(photos[1])).toMatchObject({
    camera: 'Roll camera', lens: 'Roll lens', photographer: 'Roll author',
    raw_camera: null, raw_lens: null, raw_photographer: null,
    raw_camera_equip_id: null, raw_lens_equip_id: null, camera_equip_id: 1, lens_equip_id: 3
  });
});

test('each gear facet matches the same photo set as a filter or statistics query', async () => {
  for (const [field, expression] of [['camera', camera.value], ['lens', lens.value]]) {
    const counts = await rows(countMetadata(field, 'p.deleted_at IS NULL'));
    expect(counts.reduce((sum, row) => sum + row.count, 0)).toBe(4);
    for (const { value, count } of counts) {
      const matching = await rows(`SELECT p.id ${from} WHERE p.deleted_at IS NULL AND (${expression}) = ?`, [value]);
      expect(matching).toHaveLength(count);
    }
  }
  expect(await rows(`SELECT p.id ${from} WHERE p.deleted_at IS NULL AND (${photographer.value}) = 'Roll author' ORDER BY p.id`)).toEqual([{ id: 2 }, { id: 3 }]);
});
