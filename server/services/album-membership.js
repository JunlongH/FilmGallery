const { getAsync, allAsync, runAsync } = require('../utils/db-helpers');

// The caller holds the transaction across availability checks, writes and any receipt.
async function addMemberships(albumId, ids, detailed = false) {
  const album = await getAsync('SELECT id FROM albums WHERE id = ? AND deleted_at IS NULL', [albumId]);
  if (!album) throw Object.assign(new Error('Album not found'), { status: 404 });
  const live = new Map();
  for (let i = 0; i < ids.length; i += 500) {
    const batch = ids.slice(i, i + 500);
    const placeholders = batch.map(() => '?').join(',');
    const rows = await allAsync(
      `SELECT p.id, ap.photo_id AS present FROM photos p
       LEFT JOIN album_photos ap ON ap.photo_id = p.id AND ap.album_id = ?
       WHERE p.id IN (${placeholders}) AND p.deleted_at IS NULL`, [albumId, ...batch]
    );
    for (const row of rows) live.set(row.id, !!row.present);
  }
  const available = ids.filter(id => live.has(id));
  const unavailable = ids.filter(id => !live.has(id));
  let added = 0;
  for (let i = 0; i < available.length; i += 400) {
    const batch = available.slice(i, i + 400);
    const values = batch.map(() => '(?, ?, 0)').join(', ');
    const result = await runAsync(
      `INSERT INTO album_photos (album_id, photo_id, sort_order) VALUES ${values}
       ON CONFLICT(album_id, photo_id) DO NOTHING`, batch.flatMap(id => [albumId, id])
    );
    added += result.changes;
  }
  if (detailed) return ids.map(photoId => ({
    photoId, status: !live.has(photoId) ? 'unavailable' : live.get(photoId) ? 'already_present' : 'added',
  }));
  return { added, already_present: available.length - added, unavailable: unavailable.length,
    unavailable_ids: unavailable, valid_photos: available.length };
}

module.exports = { addMemberships };
