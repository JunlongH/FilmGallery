const { allAsync } = require('../utils/db-helpers');
const PreparedStmt = require('../utils/prepared-statements');

/**
 * Normalize tag names: trim, deduplicate (case-insensitive), convert to lowercase
 * @param {Array<string>} input - Raw tag names from client
 * @returns {Array<string>} - Normalized lowercase tag names
 */
const normalizeTagNames = (input) => {
  if (!Array.isArray(input)) return [];
  
  const seen = new Set();
  const result = [];
  
  for (const raw of input) {
    if (raw === null || raw === undefined) continue;
    const trimmed = String(raw).trim();
    if (!trimmed) continue;
    
    const lower = trimmed.toLowerCase();
    if (!seen.has(lower)) {
      seen.add(lower);
      result.push(lower); // Store as lowercase for database
    }
  }
  
  return result;
};

async function queryBatches(values, sqlFor) {
  const rows = [];
  for (let offset = 0; offset < values.length; offset += 500) {
    const batch = values.slice(offset, offset + 500);
    const placeholders = batch.map(() => '?').join(',');
    const batchRows = await allAsync(sqlFor(placeholders), batch);
    for (const row of batchRows) rows.push(row);
  }
  return rows;
}

async function savePhotoTags(photoId, rawNames) {
  const names = normalizeTagNames(rawNames);
  for (const name of names) await PreparedStmt.runAsync('tags.insert', [name]);
  const tags = await queryBatches(names, slots => `SELECT id, name FROM tags WHERE name IN (${slots})`);
  if (tags.length !== names.length) throw new Error('Could not resolve all requested tags');
  await PreparedStmt.runAsync('photo_tags.deleteByPhoto', [photoId]);
  for (const tag of tags) await PreparedStmt.runAsync('photo_tags.insert', [photoId, tag.id]);
  return tags;
}

async function attachTagsToPhotos(rows = []) {
  if (!Array.isArray(rows) || rows.length === 0) return rows;
  const ids = rows.map(r => r && r.id).filter(id => id !== undefined && id !== null);
  if (!ids.length) return rows;
  const tagRows = await queryBatches([...new Set(ids)], slots =>
    `SELECT pt.photo_id, t.id AS tag_id, t.name
     FROM photo_tags pt JOIN tags t ON t.id = pt.tag_id
     WHERE pt.photo_id IN (${slots}) ORDER BY t.name COLLATE NOCASE`);
  const map = new Map();
  tagRows.forEach(row => {
    if (!map.has(row.photo_id)) map.set(row.photo_id, []);
    map.get(row.photo_id).push({ id: row.tag_id, name: row.name });
  });
  return rows.map(r => Object.assign({}, r, { tags: map.get(r.id) || [] }));
}

module.exports = { savePhotoTags, attachTagsToPhotos };
