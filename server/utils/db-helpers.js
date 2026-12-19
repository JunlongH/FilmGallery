const db = require('../db');

const runAsync = (sql, params = []) => {
  return new Promise((resolve, reject) => {
    let retries = 0;
    const maxRetries = 3;
    
    const attempt = () => {
      db.run(sql, params, function(err) {
        if (err) {
          if (err.code === 'SQLITE_BUSY' && retries < maxRetries) {
            retries++;
            console.warn(`[DB] SQLITE_BUSY, retrying (${retries}/${maxRetries})...`);
            setTimeout(attempt, 200);
            return;
          }
          return reject(err);
        }
        resolve(this);
      });
    };
    attempt();
  });
};

const allAsync = (sql, params = []) => new Promise((resolve, reject) => {
  db.all(sql, params, (err, rows) => {
    if (err) return reject(err);
    resolve(rows || []);
  });
});

const getAsync = (sql, params = []) => new Promise((resolve, reject) => {
  db.get(sql, params, (err, row) => {
    if (err) return reject(err);
    resolve(row || null);
  });
});

async function validatePhotoUpdate(photoId, body) {
  const row = await getAsync('SELECT p.*, r.start_date, r.end_date FROM photos p LEFT JOIN rolls r ON r.id=p.roll_id WHERE p.id=?', [photoId]);
  if (!row || row.deleted_at != null) throw Object.assign(new Error('Photo not found'), { status: 404 });
  const patch = { ...body };
  const fields = ['camera', 'lens', 'photographer'].filter(field =>
    body[field + '_mode'] === undefined && !row[field] && !row[field + '_equip_id'] &&
    (body[field] !== undefined || body[field + '_equip_id'] !== undefined) &&
    (row.roll_id || row.source_type === 'digital' || row[field + '_unknown']));
  if (fields.length) {
    const { METADATA_COLUMNS, METADATA_JOINS } = require('./photo-metadata-sql');
    const effective = await getAsync(`SELECT ${METADATA_COLUMNS} FROM photos p LEFT JOIN rolls r ON r.id=p.roll_id ${METADATA_JOINS} WHERE p.id=?`, [photoId]);
    for (const field of fields) {
      const idKey = field + '_equip_id';
      const textMatches = body[field] === undefined || (body[field] || null) === effective['effective_' + field];
      const idMatches = body[idKey] === undefined || (body[idKey] ?? null) === effective['effective_' + idKey];
      if (textMatches && idMatches) {
        delete patch[field];
        delete patch[idKey];
      }
    }
  }
  return require('./photo-metadata-update').photoMetadataPatch(patch, row, getAsync);
}

/**
 * Y.1 (P0-3): Opt-in pagination helper for list endpoints.
 *
 * Returns either:
 *   - When `req.query.page` is absent: { paginated: false, rows } — caller
 *     res.json(rows) for backward compatibility.
 *   - When `req.query.page` is present: { paginated: true, payload } where
 *     payload = { data, total, page, pageSize, hasMore }.
 *
 * The total count is computed by wrapping the base SQL in
 * `SELECT COUNT(*) FROM (<baseSql>)`. We strip the trailing ORDER BY clause
 * from the count subquery to avoid wasted work.
 *
 * @param {string} baseSql - SQL with WHERE/JOIN/ORDER BY but NO LIMIT
 * @param {Array} params - bound parameters for the WHERE clause
 * @param {object} query - req.query (express)
 * @param {number} [defaultPageSize=1000] - page size when pageSize omitted
 * @returns {Promise<{paginated: boolean, rows?: Array, payload?: object}>}
 */
async function paginateQuery(baseSql, params, query, defaultPageSize = 1000) {
  const pageRaw = parseInt(query.page, 10);
  if (!Number.isFinite(pageRaw) || pageRaw < 1) {
    // Backward compat: no pagination requested.
    const rows = await allAsync(baseSql, params);
    return { paginated: false, rows };
  }
  let pageSize = parseInt(query.pageSize, 10);
  if (!Number.isFinite(pageSize) || pageSize < 1) pageSize = defaultPageSize;
  // Hard cap to prevent abuse
  if (pageSize > 5000) pageSize = 5000;
  const offset = (pageRaw - 1) * pageSize;

  // v4-review: previously this stripped trailing ORDER BY via regex, but the
  // regex was fragile (matched first occurrence, not last, breaking on
  // subqueries containing ORDER BY). SQLite accepts `SELECT COUNT(*) FROM
  // (<sql with ORDER BY>)` — the ORDER BY is a no-op inside a COUNT subquery
  // (verified via direct SQLite test). So we just wrap the base SQL as-is.
  // This eliminates the regex entirely — no edge cases, no future landmines.
  const countSql = `SELECT COUNT(*) AS cnt FROM (${baseSql})`;
  const countRow = await getAsync(countSql, params);
  const total = countRow ? countRow.cnt : 0;

  const pageSql = `${baseSql} LIMIT ? OFFSET ?`;
  const data = await allAsync(pageSql, [...params, pageSize, offset]);

  return {
    paginated: true,
    payload: {
      data,
      total,
      page: pageRaw,
      pageSize,
      hasMore: offset + data.length < total,
    },
  };
}

const withTransaction = (fn) => db.withTransaction(fn);

module.exports = { runAsync, allAsync, getAsync, withTransaction, validatePhotoUpdate, paginateQuery };
