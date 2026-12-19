const { randomUUID } = require('node:crypto');
const { getAsync, allAsync, runAsync, withTransaction } = require('../utils/db-helpers');
const { addMemberships } = require('./album-membership');

async function createOperationTables() {
  await runAsync('CREATE TABLE IF NOT EXISTS album_operation_library (singleton INTEGER PRIMARY KEY CHECK(singleton = 1), library_id TEXT NOT NULL)');
  await runAsync('INSERT OR IGNORE INTO album_operation_library VALUES (1, ?)', [randomUUID()]);
  await runAsync(`CREATE TABLE IF NOT EXISTS album_operations (
    id TEXT PRIMARY KEY, owner TEXT NOT NULL, album_id INTEGER NOT NULL, album_title TEXT NOT NULL,
    photo_ids TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', items TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`);
  await runAsync('CREATE INDEX IF NOT EXISTS album_operations_owner ON album_operations (owner, created_at DESC)');
}

const fail = (status, message) => Object.assign(new Error(message), { status });
async function libraryId() {
  return (await getAsync('SELECT library_id FROM album_operation_library WHERE singleton = 1')).library_id;
}
async function assertLibrary(expected) {
  if (expected !== await libraryId()) throw fail(409, '图库已变化，请重新选择照片。');
}
function receipt(row) {
  return { operationId: row.id, albumId: row.album_id, albumTitle: row.album_title, createdAt: row.created_at,
    photoIds: JSON.parse(row.photo_ids), status: row.status, items: JSON.parse(row.items) };
}
async function find(owner, id) {
  return getAsync('SELECT * FROM album_operations WHERE owner = ? AND id = ?', [owner, id]);
}
async function prepare(owner, { operationId, libraryId: expected, albumId, photoIds }) {
  return withTransaction(async () => {
    await assertLibrary(expected);
    const existing = await find(owner, operationId);
    if (existing) {
      if (existing.album_id !== albumId || existing.photo_ids !== JSON.stringify(photoIds)) throw fail(409, '操作编号已绑定另一组选区或相册。');
      return receipt(existing);
    }
    const album = await getAsync('SELECT title FROM albums WHERE id = ? AND deleted_at IS NULL', [albumId]);
    if (!album) throw fail(404, '相册已不可用。');
    await runAsync('INSERT INTO album_operations (id, owner, album_id, album_title, photo_ids) VALUES (?, ?, ?, ?, ?)',
      [operationId, owner, albumId, album.title, JSON.stringify(photoIds)]);
    return receipt(await find(owner, operationId));
  });
}
async function readReceipt(owner, expected, id) {
  await assertLibrary(expected);
  const row = await find(owner, id);
  if (!row) throw fail(404, '在当前图库和登录会话中找不到该操作。');
  return receipt(row);
}
async function decide(owner, expected, id, confirm) {
  return withTransaction(async () => {
    const operation = await readReceipt(owner, expected, id);
    if (operation.status !== 'pending') return operation;
    let items, status;
    if (confirm) {
      try {
        items = await addMemberships(operation.albumId, operation.photoIds, true);
        status = 'committed';
      } catch (error) {
        if (error.status !== 404) throw error;
        status = 'album_unavailable';
        items = operation.photoIds.map(photoId => ({ photoId, status }));
      }
    } else {
      status = 'cancelled';
      items = operation.photoIds.map(photoId => ({ photoId, status }));
    }
    await runAsync('UPDATE album_operations SET status = ?, items = ? WHERE owner = ? AND id = ?', [status, JSON.stringify(items), owner, id]);
    return { ...operation, status, items };
  });
}
async function recent(owner) {
  const rows = await allAsync(`SELECT id AS operationId, album_title AS albumTitle, status, created_at AS createdAt
    FROM album_operations WHERE owner = ? ORDER BY created_at DESC, rowid DESC LIMIT 30`, [owner]);
  return { libraryId: await libraryId(), operations: rows };
}

module.exports = { createOperationTables, libraryId, recent, prepare, readReceipt, decide };
