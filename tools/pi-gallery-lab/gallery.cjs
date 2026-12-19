const { randomUUID } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { camera, METADATA_JOINS } = require('../../server/utils/photo-metadata-sql');
const { captureDateSql } = require('../../server/utils/capture-time');

function seed(db) {
  db.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE equip_cameras (id INTEGER PRIMARY KEY, name, brand, model, has_fixed_lens);
    CREATE TABLE equip_lenses (id INTEGER PRIMARY KEY);
    CREATE TABLE rolls (id INTEGER PRIMARY KEY, camera, camera_equip_id, lens_equip_id);
    CREATE TABLE photos (
      id INTEGER PRIMARY KEY, title TEXT NOT NULL, roll_id, source_type, camera, camera_unknown,
      camera_equip_id, source_make, source_model, lens_unknown, lens_equip_id, lens,
      date_taken, taken_at, deleted_at
    );
    CREATE TABLE albums (id INTEGER PRIMARY KEY, title TEXT NOT NULL, deleted_at);
    CREATE TABLE album_photos (
      album_id INTEGER NOT NULL REFERENCES albums(id), photo_id INTEGER NOT NULL REFERENCES photos(id),
      PRIMARY KEY (album_id, photo_id)
    );
    CREATE TABLE selections (id TEXT PRIMARY KEY, ids TEXT NOT NULL);
    CREATE TABLE operations (
      id TEXT PRIMARY KEY, selection_id TEXT NOT NULL REFERENCES selections(id),
      album_id INTEGER NOT NULL REFERENCES albums(id), album_title TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('pending', 'committed', 'rejected')),
      items TEXT NOT NULL DEFAULT '[]'
    );
    INSERT INTO albums VALUES (1, '旅行', NULL), (2, '已删除相册', '2026-01-01');
    INSERT INTO equip_cameras VALUES (1, 'FM2', 'Nikon', 'FM2', 0);
    INSERT INTO rolls VALUES (1, NULL, 1, NULL);
  `);
  const insert = db.prepare(`INSERT INTO photos
    (id, title, roll_id, source_type, date_taken, taken_at) VALUES (?, ?, 1, 'film', ?, ?)`);
  for (let id = 1; id <= 34; id++) {
    const day = '2025-03-' + String((id - 1) % 28 + 1).padStart(2, '0');
    insert.run(id, `样片 ${id}`, id % 2 === 0 ? day : null, day + 'T10:00:00');
  }
  db.exec(`
    UPDATE photos SET roll_id = NULL, source_type = 'digital', source_model = 'X-T5' WHERE id = 31;
    UPDATE photos SET date_taken = '2024-12-31', taken_at = NULL WHERE id = 32;
    INSERT INTO album_photos VALUES (1, 33), (2, 30);
    UPDATE photos SET deleted_at = '2026-01-01' WHERE id = 34;
  `);
}

async function createGallery() {
  const db = new DatabaseSync('');
  try { seed(db); } catch (error) { db.close(); throw error; }
  const libraryId = randomUUID();
  const summary = `SELECT p.id, p.title, ${camera.value} AS camera, ${captureDateSql('p')} AS date
    FROM photos p LEFT JOIN rolls r ON r.id = p.roll_id ${METADATA_JOINS}`;

  function photo(id) {
    return db.prepare(summary + ' WHERE p.id = ? AND p.deleted_at IS NULL').get(id) ?? null;
  }

  function search({ year, camera: cameraName }) {
    if (!Number.isInteger(year) || year < 1000 || year > 9999 || typeof cameraName !== 'string' || !cameraName.trim()) {
      throw new Error('A four-digit year and an exact camera name are required');
    }
    const captureDate = captureDateSql('p');
    const rows = db.prepare(`${summary}
      WHERE p.deleted_at IS NULL AND ${camera.value} = ? AND strftime('%Y', ${captureDate}) = ?
        AND NOT EXISTS (SELECT 1 FROM album_photos ap JOIN albums a ON a.id = ap.album_id
          WHERE ap.photo_id = p.id AND a.deleted_at IS NULL)
      ORDER BY p.id`).all(cameraName.trim(), String(year));
    return { libraryId, filters: { year, camera: cameraName.trim(), album: 'none' },
      total: rows.length, ids: rows.map(row => row.id), photos: rows };
  }

  function selection(selectionId) {
    const row = db.prepare('SELECT ids FROM selections WHERE id = ?').get(selectionId);
    if (!row) throw new Error('Selection not found in this library');
    const ids = JSON.parse(row.ids);
    return { libraryId, selectionId, count: ids.length, ids };
  }

  function freeze(ids) {
    if (!Array.isArray(ids) || !ids.length || ids.some(id => !Number.isSafeInteger(id) || id <= 0)) {
      throw new Error('Select at least one photo using positive integer IDs');
    }
    const unique = [...new Set(ids)];
    const visible = db.prepare('SELECT id FROM photos WHERE id = ? AND deleted_at IS NULL');
    if (unique.some(id => !visible.get(id))) throw new Error('Selection contains unavailable photos');
    const selectionId = randomUUID();
    db.prepare('INSERT INTO selections (id, ids) VALUES (?, ?)').run(selectionId, JSON.stringify(unique));
    return selection(selectionId);
  }

  function receipt(operationId) {
    const row = db.prepare(`SELECT selection_id, album_id, album_title, status, items
      FROM operations WHERE id = ?`).get(operationId);
    if (!row) throw new Error('Operation not found in this library');
    return { ...selection(row.selection_id), operationId, albumId: row.album_id, albumTitle: row.album_title,
      status: row.status, items: JSON.parse(row.items) };
  }

  function propose(selectionId, albumId) {
    selection(selectionId);
    const album = db.prepare('SELECT title FROM albums WHERE id = ? AND deleted_at IS NULL').get(albumId);
    if (!album) throw new Error('Album not found');
    const operationId = randomUUID();
    db.prepare(`INSERT INTO operations (id, selection_id, album_id, album_title, status)
      VALUES (?, ?, ?, ?, 'pending')`).run(operationId, selectionId, albumId, album.title);
    return receipt(operationId);
  }

  function approve(operationId) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const operation = receipt(operationId);
      if (operation.status === 'pending') {
        if (!db.prepare('SELECT id FROM albums WHERE id = ? AND deleted_at IS NULL').get(operation.albumId)) {
          throw new Error('Album is no longer available');
        }
        const visible = db.prepare('SELECT id FROM photos WHERE id = ? AND deleted_at IS NULL');
        const add = db.prepare(`INSERT INTO album_photos (album_id, photo_id) VALUES (?, ?)
          ON CONFLICT(album_id, photo_id) DO NOTHING`);
        const items = operation.ids.map(photoId => {
          let status = 'unavailable';
          if (visible.get(photoId)) status = add.run(operation.albumId, photoId).changes ? 'added' : 'already_present';
          return { photoId, status };
        });
        db.prepare("UPDATE operations SET status = 'committed', items = ? WHERE id = ?").run(JSON.stringify(items), operationId);
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    return receipt(operationId);
  }

  function reject(operationId) {
    db.prepare("UPDATE operations SET status = 'rejected' WHERE id = ? AND status = 'pending'").run(operationId);
    return receipt(operationId);
  }

  return { libraryId, search, photo, freeze, selection, propose, approve, reject, receipt, close: () => db.close() };
}

module.exports = { createGallery };
