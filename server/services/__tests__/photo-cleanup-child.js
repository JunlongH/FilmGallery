const sqlite3 = require('sqlite3');
const { coordinateDatabase } = require('../../utils/db-coordinator');
const dbPath = require.resolve('../../db');
const db = coordinateDatabase(new sqlite3.Database(process.env.TEST_DB_PATH));
require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: db };
const { runAsync } = require('../../utils/db-helpers');
const cleanup = require('../photo-file-cleanup');
(async () => {
  if (process.argv[2] === 'enqueue') {
    await runAsync('CREATE TABLE photos(id INTEGER PRIMARY KEY, filename, full_rel_path, thumb_rel_path, original_rel_path, negative_rel_path, positive_rel_path, positive_thumb_rel_path, negative_thumb_rel_path)');
    await runAsync('CREATE TABLE rolls(cover_photo, coverPath)');
    await runAsync('CREATE TABLE films(thumbPath, thumbnail_url)');
    await runAsync('CREATE TABLE albums(cover_photo_id)');
    await runAsync('CREATE TABLE photo_tags(photo_id, tag_id)');
    await runAsync('CREATE TABLE album_photos(photo_id)');
    await runAsync('CREATE TABLE tags(id)');
    await runAsync("INSERT INTO photos(id, filename) VALUES (1, 'restart.jpg')");
    await cleanup.deletePhoto(1);
    const fs = require('fs');
    fs.promises.unlink = async () => { throw Object.assign(new Error('injected'), { code: 'EACCES' }); };
    await cleanup.drainCleanup();
  } else await cleanup.drainCleanup();
  await new Promise((resolve, reject) => db.close(error => error ? reject(error) : resolve()));
})().catch(error => { console.error(error); process.exitCode = 1; });
