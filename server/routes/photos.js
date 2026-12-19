const express = require('express');
const { photoForClient, METADATA_COLUMNS, METADATA_JOINS, camera, lens, photographer, countMetadata } = require('../utils/photo-metadata-sql');
const { captureDateSql, captureFractionSql } = require('../utils/capture-time');
const router = express.Router();
const fs = require('fs');
const fsPromises = require('fs').promises;

// Promise-based existence check (replaces fs.existsSync — idempotent under
// async, no event-loop blocking). Returns false on ENOENT, propagates other
// errors. Used on hot request paths in photos.js where blocking sync I/O
// would stall concurrent renders.
async function pathExists(p) {
  try { await fsPromises.access(p); return true; }
  catch (e) { if (e.code === 'ENOENT') return false; throw e; }
}
const path = require('path');
const sharp = require('sharp');
const { randomUUID } = require('node:crypto');
sharp.cache(false);
const { buildPipeline } = require('../services/filmlab-service');
const { runAsync, allAsync, getAsync, withTransaction, validatePhotoUpdate, paginateQuery } = require('../utils/db-helpers');
const { buildSourceTypeClause, isFilmPipelineSource } = require('../../packages/shared/photographyMode');
const { isPathConfined, safeUnlink } = require('../utils/path-security');
const { savePhotoTags, attachTagsToPhotos } = require('../services/tag-service');
const { uploadsDir } = require('../config/paths');
const { uploadDefault } = require('../config/multer');
const PreparedStmt = require('../utils/prepared-statements');
const { buildExifData, writeExifWithExiftool } = require('../services/exif-service');
const { getPhotoForExport, resolveDownloadSource } = require('../services/download-service');
const { storePositive } = require('../services/positive-storage');
const renderPool = require('../services/render-worker-pool');
const { sharpFrom16Bit, sharpFromSrgb8, readRenderPixels } = require('../services/render-16bit');

// Film Curve support
const { applyFilmCurve, FILM_CURVE_PROFILES } = require('../../packages/shared/filmLabCurve');

// 使用统一渲染核心
const { getEffectiveInverted } = require('../../packages/shared');

// 使用统一源路径解析器
const { getStrictSourcePath, SOURCE_TYPE } = require('../../packages/shared/sourcePathResolver');

// Helpers for tone and curves (mirror preview implementation)
function buildToneLUT({ exposure = 0, contrast = 0, highlights = 0, shadows = 0, whites = 0, blacks = 0 }) {
  const lut = new Uint8Array(256);
  const expFactor = Math.pow(2, (Number(exposure) || 0) / 50);
  const ctr = Number(contrast) || 0;
  const contrastFactor = (259 * (ctr + 255)) / (255 * (259 - ctr));
  const blackPoint = -(Number(blacks) || 0) * 0.002;
  const whitePoint = 1 - (Number(whites) || 0) * 0.002;
  const sFactor = (Number(shadows) || 0) * 0.005;
  const hFactor = (Number(highlights) || 0) * 0.005;
  for (let i = 0; i < 256; i++) {
    let val = i / 255;
    val *= expFactor;
    val = (val - 0.5) * contrastFactor + 0.5;
    if (whitePoint !== blackPoint) val = (val - blackPoint) / (whitePoint - blackPoint);
    if (sFactor !== 0) val += sFactor * Math.pow(1 - val, 2) * val * 4;
    if (hFactor !== 0) val += hFactor * Math.pow(val, 2) * (1 - val) * 4;
    lut[i] = Math.min(255, Math.max(0, Math.round(val * 255)));
  }
  return lut;
}

function createSpline(xs, ys) {
  const n = xs.length;
  const dys = [], dxs = [], ms = [];
  for (let i = 0; i < n - 1; i++) { dxs.push(xs[i + 1] - xs[i]); dys.push(ys[i + 1] - ys[i]); ms.push(dys[i] / dxs[i]); }
  const c1s = [ms[0]];
  for (let i = 0; i < n - 2; i++) {
    const m = ms[i], mNext = ms[i + 1];
    if (m * mNext <= 0) c1s.push(0);
    else {
      const dx = dxs[i], dxNext = dxs[i + 1];
      const common = dx + dxNext;
      c1s.push((3 * common) / ((common + dxNext) / m + (common + dx) / mNext));
    }
  }
  c1s.push(ms[ms.length - 1]);
  const c2s = [], c3s = [];
  for (let i = 0; i < n - 1; i++) {
    const c1 = c1s[i], m = ms[i], invDx = 1 / dxs[i];
    const common = c1 + c1s[i + 1] - 2 * m;
    c2s.push((m - c1 - common) * invDx);
    c3s.push(common * invDx * invDx);
  }
  return (x) => {
    let i = 0; while (i < n - 2 && x > xs[i + 1]) i++;
    const diff = x - xs[i];
    return ys[i] + c1s[i] * diff + c2s[i] * diff * diff + c3s[i] * diff * diff * diff;
  };
}

function buildCurveLUT(points) {
  const lut = new Uint8Array(256);
  const sorted = Array.isArray(points) ? [...points].sort((a, b) => a.x - b.x) : [{ x: 0, y: 0 }, { x: 255, y: 255 }];
  if (sorted.length < 2) { for (let i = 0; i < 256; i++) lut[i] = i; return lut; }
  const xs = sorted.map(p => p.x); const ys = sorted.map(p => p.y); const spline = createSpline(xs, ys);
  for (let i = 0; i < 256; i++) {
    if (i <= sorted[0].x) lut[i] = sorted[0].y;
    else if (i >= sorted[sorted.length - 1].x) lut[i] = sorted[sorted.length - 1].y;
    else lut[i] = Math.min(255, Math.max(0, Math.round(spline(i))));
  }
  return lut;
}

// Get all photos with optional filtering
router.get('/', async (req, res, next) => {
  const { camera: cameraFilter, lens: lensFilter, photographer: photographerFilter, location_id, film, year, month, ym, q, favorite, mode, album_id, session_id, include_deleted, sort, order } = req.query;

  const toArray = (v) => {
    if (v === undefined || v === null) return [];
    if (Array.isArray(v)) return v.filter(Boolean);
    if (typeof v === 'string' && v.includes(',')) return v.split(',').map(s=>s.trim()).filter(Boolean);
    return v === '' ? [] : [v];
  };

  const cameras = toArray(cameraFilter);
  const lenses = toArray(lensFilter);
  const photographers = toArray(photographerFilter);
  
  // Parse location IDs: regular numbers or "user::CityName" for user-entered cities
  const rawLocations = toArray(location_id);
  const numericLocationIds = [];
  const userCityNames = [];
  rawLocations.forEach(v => {
    const str = String(v);
    if (str.startsWith('user::')) {
      // User-entered city name
      userCityNames.push(str.substring(6)); // Extract city name after "user::"
    } else {
      // Regular location ID
      const id = str.split('::')[0];
      if (id && !isNaN(Number(id))) {
        numericLocationIds.push(Number(id));
      }
    }
  });
  
  const years = toArray(year);
  const months = toArray(month);
  const yms = toArray(ym);
  const films = toArray(film);

  try {
    // Check if locations table exists
    const locationsTableExists = await getAsync("SELECT name FROM sqlite_master WHERE type='table' AND name='locations'", []);

  let sql = `
    SELECT p.*, ${METADATA_COLUMNS}, r.title as roll_title, COALESCE(f.name, r.film_type) AS film_name,
      ${locationsTableExists ? 'l.city_name, l.country_name' : 'NULL AS city_name, NULL AS country_name'},
      meta_camera.name AS camera_equip_name, meta_camera.brand AS camera_equip_brand, meta_camera.mount AS camera_equip_mount,
      meta_camera.has_fixed_lens, meta_camera.fixed_lens_focal_length, meta_camera.fixed_lens_max_aperture,
      meta_lens.name AS lens_equip_name, meta_lens.brand AS lens_equip_brand,
      meta_lens.focal_length_min AS lens_equip_focal_min, meta_lens.focal_length_max AS lens_equip_focal_max,
      meta_lens.max_aperture AS lens_equip_max_aperture,
      flash.name AS flash_equip_name, flash.brand AS flash_equip_brand, flash.guide_number AS flash_equip_gn
    FROM photos p
    LEFT JOIN rolls r ON p.roll_id = r.id
    ${METADATA_JOINS}
    ${locationsTableExists ? 'LEFT JOIN locations l ON p.location_id = l.id' : ''}
    LEFT JOIN films f ON r.filmId = f.id
    LEFT JOIN equip_flashes flash ON p.flash_equip_id = flash.id
    WHERE 1=1`;
  const params = [];

  // Mode filter (source_type): film / digital / all
  if (mode && mode !== 'all') {
    const { clause, params: modeParams } = buildSourceTypeClause(mode);
    if (clause) {
      sql += ` AND ${clause}`;
      params.push(...modeParams);
    }
  }

  // Session filter (digital import batches)
  if (session_id) {
    const sid = parseInt(session_id, 10);
    if (Number.isNaN(sid)) return res.status(400).json({ error: 'Invalid session_id' });
    sql += ` AND p.session_id = ?`;
    params.push(sid);
  }

  // Album filter (M2M via album_photos)
  if (album_id === 'none' || album_id === 'uncategorized') {
    sql += ` AND NOT EXISTS (SELECT 1 FROM album_photos ap JOIN albums a ON a.id = ap.album_id AND a.deleted_at IS NULL WHERE ap.photo_id = p.id)`;
  } else if (album_id) {
    const aid = parseInt(album_id, 10);
    if (Number.isNaN(aid)) return res.status(400).json({ error: 'Invalid album_id' });
    sql += ` AND EXISTS (SELECT 1 FROM album_photos ap WHERE ap.album_id = ? AND ap.photo_id = p.id)`;
    params.push(aid);
  }

  // Soft-delete filter (default: exclude deleted)
  const deletedOnly = req.query.deleted === 'only';
  if (deletedOnly) {
    sql += ' AND p.deleted_at IS NOT NULL';
  } else if (include_deleted !== 'true') {
    sql += ` AND p.deleted_at IS NULL`;
  }

  // Full-text search (q parameter)
  if (q && typeof q === 'string' && q.trim()) {
    const columns = ['p.filename', 'p.original_filename', 'p.caption', 'p.notes', 'r.title',
      camera.value, lens.value, photographer.value, 'f.name', 'meta_camera.brand', 'meta_camera.model'];
    sql += ' AND (' + columns.map(column => `instr(lower(${column}), lower(?)) > 0`).join(' OR ') + ')';
    params.push(...columns.map(() => q.trim()));
  }

  for (const [values, expression] of [[cameras, camera.value], [lenses, lens.value], [photographers, photographer.value]]) {
    if (values.length) {
      sql += ` AND (${expression}) IN (${values.map(() => '?').join(', ')})`;
      params.push(...values);
    }
  }

  // Location filter: handle both location IDs and user-entered city names
  if (numericLocationIds.length || userCityNames.length) {
    const locationConditions = [];
    if (numericLocationIds.length) {
      const placeholders = numericLocationIds.map(()=>'?').join(',');
      locationConditions.push(`p.location_id IN (${placeholders})`);
      params.push(...numericLocationIds);
    }
    if (userCityNames.length) {
      // Match user-entered cities by the photos.city field
      const cityPlaceholders = userCityNames.map(()=>'?').join(',');
      locationConditions.push(`(p.location_id IS NULL AND p.city IN (${cityPlaceholders}))`);
      params.push(...userCityNames);
    }
    sql += ` AND (${locationConditions.join(' OR ')})`;
  }

  if (films.length) {
    const fs = films.map(() => `(
      r.filmId = ? OR f.name = ? OR r.film_type = ?
    )`).join(' OR ');
    sql += ` AND (${fs})`;
    films.forEach(fv => { params.push(fv, fv, fv); });
  }

  if (years.length || months.length || yms.length) {
    const parts = [];
    if (yms.length) {
      parts.push(`strftime('%Y-%m', ${captureDateSql('p')}) IN (${yms.map(()=>'?').join(',')})`); params.push(...yms);
    } else {
      if (years.length) { parts.push(`strftime('%Y', ${captureDateSql('p')}) IN (${years.map(()=>'?').join(',')})`); params.push(...years); }
      if (months.length) { parts.push(`strftime('%m', ${captureDateSql('p')}) IN (${months.map(()=>'?').join(',')})`); params.push(...months); }
    }
    if (parts.length) sql += ` AND (${parts.join(' AND ')})`;
  }

  // Favorites filter
  if (favorite === 'true' || favorite === '1') {
    sql += ` AND IFNULL(CAST(p.rating AS INTEGER), 0) <> 0`;
  }

  const SORT_COLUMNS = { date_taken: 'effective_date_taken', rating: 'p.rating', id: 'p.id' };
  const sortColumn = deletedOnly ? 'p.deleted_at' : SORT_COLUMNS[sort] || SORT_COLUMNS.date_taken;
  const sortOrder = String(order).toLowerCase() === 'asc' ? 'ASC' : 'DESC';
  if (sortColumn === 'effective_date_taken') {
    sql += ` ORDER BY effective_date_taken ${sortOrder} NULLS LAST, effective_time_taken ${sortOrder} NULLS LAST`;
    sql += mode === 'digital'
      ? `, ${captureFractionSql('p')} ${sortOrder}, p.id ${sortOrder}`
      : ', p.id DESC';
  } else {
    sql += ` ORDER BY ${sortColumn} ${sortOrder}, p.id DESC`;
  }

  // Y.1 (P0-3): opt-in pagination. When `?page=N` is provided, return
  // { data, total, page, pageSize, hasMore } and apply LIMIT/OFFSET.
  // Without `?page`, return the array directly (backward compat).
  const pageResult = await paginateQuery(sql, params, req.query);
  const rows = pageResult.rows || (pageResult.payload && pageResult.payload.data) || [];
  // Normalize paths: prefer positive_rel_path when present
  const normalized = (rows || []).map(r => {
    const fullPath = r.positive_rel_path || r.full_rel_path || null;
    const thumbPath = r.positive_thumb_rel_path || r.thumb_rel_path || null;
    return { ...photoForClient(r), full_rel_path: fullPath, thumb_rel_path: thumbPath };
  });
  const withTags = await attachTagsToPhotos(normalized);
  if (pageResult.paginated) {
    const identity = req.query.include_library_id === '1'
      ? { libraryId: await require('../services/album-operations').libraryId() } : {};
    res.json({ ...pageResult.payload, ...identity, data: withTags });
  } else {
    // X-Total-Count header lets clients opt-in without changing response shape
    res.setHeader('X-Total-Count', String(withTags.length));
    res.json(withTags);
  }
  } catch (err) {
    next(err);
  }
});

router.get('/facets', async (req, res, next) => {
  try {
    const { mode } = req.query;
    let where = 'p.deleted_at IS NULL';
    const params = [];
    if (mode && mode !== 'all') {
      const { clause, params: modeParams } = buildSourceTypeClause(mode);
      if (clause) {
        where += ` AND ${clause}`;
        params.push(...modeParams);
      }
    }

    const ymRows = await allAsync(
      `SELECT strftime('%Y', ${captureDateSql('p')}) AS year, strftime('%m', ${captureDateSql('p')}) AS month, COUNT(*) AS count
       FROM photos p
       WHERE ${where} AND ${captureDateSql('p')} IS NOT NULL
       GROUP BY year, month
       ORDER BY year DESC, month DESC`,
      params
    );

    const [cameraRows, lensRows, photographerRows] = await Promise.all([
      allAsync(countMetadata('camera', where), params),
      allAsync(countMetadata('lens', where), params),
      allAsync(countMetadata('photographer', where), params)
    ]);

    const yearsMap = new Map();
    for (const row of ymRows) {
      if (!row.year) continue;
      let bucket = yearsMap.get(row.year);
      if (!bucket) {
        bucket = { year: row.year, count: 0, months: [] };
        yearsMap.set(row.year, bucket);
      }
      bucket.count += row.count;
      if (row.month) bucket.months.push({ month: row.month, count: row.count });
    }

    res.json({
      years: [...yearsMap.values()],
      cameras: cameraRows,
      lenses: lensRows,
      photographers: photographerRows,
    });
  } catch (err) {
    next(err);
  }
});

// Get random photos for hero section
// Supports optional `mode` query param (film / digital / all) to filter by
// source_type, mirroring the main GET / list endpoint behavior.
router.get('/random', async (req, res, next) => {
  const limit = parseInt(req.query.limit) || 10;
  const mode = req.query.mode || 'all';

  // Build source_type clause (same helper used by GET /)
  let modeClause = '';
  const params = [];
  if (mode && mode !== 'all') {
    const { clause, params: modeParams } = buildSourceTypeClause(mode);
    if (clause) {
      modeClause = `AND ${clause}`;
      params.push(...modeParams);
    }
  }

  const sql = `
    SELECT p.*, 
           r.title as roll_title,
           ${METADATA_COLUMNS},
           ${captureDateSql('p')} as date,
           f.name AS film_name,
           r.iso AS roll_iso,
           f.iso AS film_iso,
           ${camera.value} AS camera_name, ${lens.value} AS lens_name,
           COALESCE(loc.city_name, p.city) as city,
           (SELECT GROUP_CONCAT(a.title, ', ') FROM album_photos ap JOIN albums a ON a.id = ap.album_id AND a.deleted_at IS NULL WHERE ap.photo_id = p.id) AS album_names
    FROM photos p
    LEFT JOIN rolls r ON p.roll_id = r.id
    ${METADATA_JOINS}
    LEFT JOIN films f ON f.id = r.filmId
    LEFT JOIN locations loc ON loc.id = p.location_id
    WHERE (p.full_rel_path IS NOT NULL OR p.positive_rel_path IS NOT NULL)
      AND p.deleted_at IS NULL
      ${modeClause}
    ORDER BY RANDOM() 
    LIMIT ?
  `;
  params.push(limit);
  try {
    const rows = await allAsync(sql, params);
    res.json(rows.map(photoForClient));
  } catch (err) {
    next(err);
  }
});

// Get single photo by ID
router.get('/single/:id', async (req, res, next) => {
  const { id } = req.params;
  console.log('[GET] /api/photos/single/' + id);
  try {
    // Mirror the list endpoint's locations guard: the table is added by a
    // migration, so older DBs (and tests) may not have it. Always surface
    // city_name / country_name keys so the desktop sidebar doesn't flicker
    // blank after a reload.
    const locationsTableExists = await getAsync(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='locations'", []
    );
    const sql = `SELECT p.*, ${METADATA_COLUMNS}, COALESCE(f.name, r.film_type) AS film_name, r.title AS roll_title,
                ${locationsTableExists ? 'l.city_name, l.country_name' : 'NULL AS city_name, NULL AS country_name'}
         FROM photos p
         LEFT JOIN rolls r ON r.id = p.roll_id
         ${METADATA_JOINS}
         LEFT JOIN films f ON f.id = r.filmId
         ${locationsTableExists ? 'LEFT JOIN locations l ON p.location_id = l.id' : ''}
         WHERE p.id = ? AND p.deleted_at IS NULL`;
    const photo = await getAsync(sql, [id]);
    if (!photo) {
      return res.status(404).json({ error: 'Photo not found' });
    }
    const withTags = await attachTagsToPhotos([photoForClient(photo)]);
    res.json(withTags[0]);
  } catch (err) {
    next(err);
  }
});

// Get liked photos
// Supports optional `mode` query param (film / digital / all) to filter by
// source_type, mirroring the main GET / list endpoint behavior.
router.get('/favorites', async (req, res, next) => {
  console.log('[GET] /api/photos/favorites');
  const { mode } = req.query;
  let sql = `
    SELECT p.*, ${METADATA_COLUMNS}, COALESCE(f.name, r.film_type) AS film_name, r.title AS roll_title
    FROM photos p
    LEFT JOIN rolls r ON r.id = p.roll_id
    ${METADATA_JOINS}
    LEFT JOIN films f ON f.id = r.filmId
    WHERE IFNULL(CAST(p.rating AS INTEGER), 0) <> 0
      AND p.deleted_at IS NULL
  `;
  const params = [];
  if (mode && mode !== 'all') {
    const { clause, params: modeParams } = buildSourceTypeClause(mode);
    if (clause) {
      sql += ` AND ${clause}`;
      params.push(...modeParams);
    }
  }
  sql += ` ORDER BY p.id DESC`;
  try {
    const pageResult = await paginateQuery(sql, params, req.query);
    const rows = pageResult.rows || (pageResult.payload && pageResult.payload.data) || [];
    console.log(`[GET] Favorites found: ${rows.length}`);
    const withTags = await attachTagsToPhotos(rows.map(photoForClient));
    if (pageResult.paginated) {
      res.json({ ...pageResult.payload, data: withTags });
    } else {
      res.setHeader('X-Total-Count', String(withTags.length));
      res.json(withTags);
    }
  } catch (err) {
    next(err);
  }
});

// Get negative source photos (original scanned negatives)
router.get('/negatives', async (req, res, next) => {
  console.log('[GET] /api/photos/negatives');
  const sql = `
    SELECT p.*, ${METADATA_COLUMNS}, COALESCE(f.name, r.film_type) AS film_name, r.title AS roll_title
    FROM photos p
    JOIN rolls r ON r.id = p.roll_id
    ${METADATA_JOINS}
    LEFT JOIN films f ON f.id = r.filmId
    WHERE p.deleted_at IS NULL AND IFNULL(CAST(p.is_negative_source AS INTEGER), 0) = 1
      AND (p.source_type = 'film' OR p.source_type IS NULL)
    ORDER BY p.id DESC
  `;
  try {
    const pageResult = await paginateQuery(sql, [], req.query);
    const rows = pageResult.rows || (pageResult.payload && pageResult.payload.data) || [];
    const withTags = await attachTagsToPhotos(rows.map(photoForClient));
    if (pageResult.paginated) {
      res.json({ ...pageResult.payload, data: withTags });
    } else {
      res.setHeader('X-Total-Count', String(withTags.length));
      res.json(withTags);
    }
  } catch (err) {
    next(err);
  }
});

// update photo (adds tags support)
router.put('/:id', async (req, res, next) => {
  const id = req.params.id;
  const { frame_number, caption, rating, tags, location_id, detail_location, location_name, country, city, aperture, shutter_speed, iso, focal_length, flash_equip_id, scanner_equip_id, scan_resolution, scan_software, scan_lab, scan_date, scan_cost, scan_notes } = req.body;
  // Y.3 (P0-5): redact PII from logs. Full req.body may contain GPS coords
  // (latitude/longitude/altitude), location names, and photographer identity.
  // Log only the id + which fields are being updated (key presence, not values).
  const updatedKeys = Object.keys(req.body || {}).filter(k => k !== 'tags');
  console.log(`[PUT] Update photo ${id} fields=[${updatedKeys.join(',')}]`);

  const updates = [];
  const params = [];
  if (frame_number !== undefined) { updates.push('frame_number=?'); params.push(frame_number); }
  if (caption !== undefined) { updates.push('caption=?'); params.push(caption); }
  if (rating !== undefined) { updates.push('rating=?'); params.push(parseInt(rating)); }
  if (location_id !== undefined) { updates.push('location_id=?'); params.push(location_id); }
  if (detail_location !== undefined) { updates.push('detail_location=?'); params.push(detail_location); }
  if (location_name !== undefined) { updates.push('location_name=?'); params.push(location_name); }
  if (country !== undefined) { updates.push('country=?'); params.push(country); }
  if (city !== undefined) { updates.push('city=?'); params.push(city); }
  if (aperture !== undefined) { updates.push('aperture=?'); params.push(aperture !== null && aperture !== '' ? parseFloat(aperture) : null); }
  if (shutter_speed !== undefined) { updates.push('shutter_speed=?'); params.push(shutter_speed || null); }
  if (iso !== undefined) { updates.push('iso=?'); params.push(iso !== null && iso !== '' ? parseInt(iso) : null); }
  if (focal_length !== undefined) { updates.push('focal_length=?'); params.push(focal_length !== null && focal_length !== '' ? parseFloat(focal_length) : null); }
  // Equipment IDs
  if (flash_equip_id !== undefined) { updates.push('flash_equip_id=?'); params.push(flash_equip_id); }
  // Scanner/Scan info
  if (scanner_equip_id !== undefined) { updates.push('scanner_equip_id=?'); params.push(scanner_equip_id); }
  if (scan_resolution !== undefined) { updates.push('scan_resolution=?'); params.push(scan_resolution !== null && scan_resolution !== '' ? parseInt(scan_resolution) : null); }
  if (scan_software !== undefined) { updates.push('scan_software=?'); params.push(scan_software || null); }
  if (scan_lab !== undefined) { updates.push('scan_lab=?'); params.push(scan_lab || null); }
  if (scan_date !== undefined) { updates.push('scan_date=?'); params.push(scan_date || null); }
  if (scan_cost !== undefined) { updates.push('scan_cost=?'); params.push(scan_cost !== null && scan_cost !== '' ? parseFloat(scan_cost) : null); }
  if (scan_notes !== undefined) { updates.push('scan_notes=?'); params.push(scan_notes || null); }

  for (const key of ['notes', 'copyright']) {
    if (req.body[key] !== undefined) {
      if (req.body[key] !== null && typeof req.body[key] !== 'string') return res.status(400).json({ error: 'Invalid ' + key });
      updates.push(key + '=?');
      params.push(req.body[key] || null);
    }
  }
  if (req.body.flash_state !== undefined) {
    const state = req.body.flash_state;
    if (state !== null && (!Number.isInteger(state) || state < 0 || state > 65535)) return res.status(400).json({ error: 'Invalid flash_state' });
    updates.push('flash_state=?');
    params.push(state);
  }

  try {
    if (tags != null && !Array.isArray(tags)) return res.status(400).json({ error: 'tags must be an array' });
    const result = await withTransaction(async () => {
      const metadata = await validatePhotoUpdate(id, req.body);
      for (const [key, value] of Object.entries(metadata)) {
        updates.push(key + '=?');
        params.push(value);
      }
      let updated = 0;
      if (updates.length) {
        params.push(id);
        const sql = `UPDATE photos SET ${updates.join(', ')} WHERE id=?`;
        const result = await runAsync(sql, params);
        updated = result && typeof result.changes === 'number' ? result.changes : 0;
      }

      let appliedTags;
      if (tags !== undefined) {
        appliedTags = await savePhotoTags(id, tags || []);
      }

      // Add gear values to roll_gear with intelligent deduplication
      const { camera, lens, photographer } = metadata;
      if (camera || lens || photographer) {
        const { addOrUpdateGear } = require('../services/gear-service');
        const photo = await getAsync('SELECT roll_id FROM photos WHERE id = ?', [id]);
        if (photo && photo.roll_id) {
          if (camera) await addOrUpdateGear(photo.roll_id, 'camera', camera);
          if (lens) await addOrUpdateGear(photo.roll_id, 'lens', lens);
          if (photographer) await addOrUpdateGear(photo.roll_id, 'photographer', photographer);
        }
      }
      return { ok: true, updated, tags: appliedTags };
    });
    res.json(result);
  } catch (err) {
    console.error('[PUT] Update photo error', err.message);
    console.error('[PUT] Stack trace:', err.stack);
    next(err);
  }
});

async function saveUploadedPositive(req, res, next) {
  const id = req.params.id;
  if (!req.file) return res.status(400).json({ error: 'image file required' });
  try {
    const photo = await getAsync('SELECT * FROM photos WHERE id = ? AND deleted_at IS NULL', [id]);
    if (!photo) return res.status(404).json({ error: 'Photo not found' });
    if (!isFilmPipelineSource(photo.source_type)) {
      return res.status(409).json({ error: 'source_type_mismatch', sourceType: photo.source_type, photoId: id });
    }
    const updateFull = req.method === 'PUT';
    const stored = await storePositive(photo, req.file.path, {
      updateFull: updateFull && !!(photo.original_rel_path || photo.negative_rel_path),
    });
    if (updateFull) return res.json({ ok: true, newPath: stored.positive_rel_path, thumbPath: stored.positive_thumb_rel_path });
    const updated = await PreparedStmt.getAsync('photos.getById', [id]);
    res.json({ ok: true, photo: updated, ...stored });
  } catch (error) {
    next(error);
  } finally {
    await fsPromises.unlink(req.file.path).catch(() => {});
  }
}

router.put('/:id/update-positive', uploadDefault.single('image'), saveUploadedPositive);
router.post('/:id/ingest-positive', uploadDefault.single('image'), saveUploadedPositive);

// High-quality export from original scan applying Film Lab parameters
// POST /api/photos/:id/export-positive
// Body: { params: { inverted, inversionMode, exposure, contrast, temp, tint, red, green, blue, rotation, orientation } }
// NOTE: Initial implementation: applies inversion, WB gains, exposure, contrast, rotation. (Curves, tone sliders, LUTs deferred)
router.post('/:id/export-positive', async (req, res, next) => {
  console.log('[POST] /api/photos/:id/export-positive', req.params.id);
  const id = req.params.id;
  const body = req.body || {};
  const p = (body.params) || {};
  const format = (body.format || 'jpeg').toLowerCase(); // 'jpeg' | 'tiff16' | 'both'
  
  // 获取源类型，决定从哪个源文件开始处理
  const sourceType = p.sourceType || 'original'; // 'original' | 'negative' | 'positive'
  
  // Extract params with defaults
  const inverted = !!p.inverted;
  const inversionMode = p.inversionMode === 'log' ? 'log' : 'linear';
  const exposure = Number.isFinite(p.exposure) ? p.exposure : 0; // -100..100
  const contrast = Number.isFinite(p.contrast) ? p.contrast : 0; // -100..100
  const temp = Number.isFinite(p.temp) ? p.temp : 0; // -100..100
  const tint = Number.isFinite(p.tint) ? p.tint : 0; // -100..100
  const redGain = Number.isFinite(p.red) ? p.red : 1.0;
  const greenGain = Number.isFinite(p.green) ? p.green : 1.0;
  const blueGain = Number.isFinite(p.blue) ? p.blue : 1.0;
  // 片基校正增益 (Pre-Inversion, independent of scene WB)
  const baseRed = Number.isFinite(p.baseRed) ? p.baseRed : 1.0;
  const baseGreen = Number.isFinite(p.baseGreen) ? p.baseGreen : 1.0;
  const baseBlue = Number.isFinite(p.baseBlue) ? p.baseBlue : 1.0;
  // 片基校正模式和密度值 (对数域校正)
  const baseMode = p.baseMode === 'log' ? 'log' : 'linear';
  const baseDensityR = Number.isFinite(p.baseDensityR) ? p.baseDensityR : 0.0;
  const baseDensityG = Number.isFinite(p.baseDensityG) ? p.baseDensityG : 0.0;
  const baseDensityB = Number.isFinite(p.baseDensityB) ? p.baseDensityB : 0.0;
  // 密度色阶 (Density Levels) - 对数域自动色阶
  const densityLevelsEnabled = !!p.densityLevelsEnabled;
  const densityLevels = p.densityLevels && typeof p.densityLevels === 'object' ? {
    red: { min: Number.isFinite(p.densityLevels.red?.min) ? p.densityLevels.red.min : 0.0, max: Number.isFinite(p.densityLevels.red?.max) ? p.densityLevels.red.max : 3.0 },
    green: { min: Number.isFinite(p.densityLevels.green?.min) ? p.densityLevels.green.min : 0.0, max: Number.isFinite(p.densityLevels.green?.max) ? p.densityLevels.green.max : 3.0 },
    blue: { min: Number.isFinite(p.densityLevels.blue?.min) ? p.densityLevels.blue.min : 0.0, max: Number.isFinite(p.densityLevels.blue?.max) ? p.densityLevels.blue.max : 3.0 }
  } : null;
  const rotation = Number.isFinite(p.rotation) ? p.rotation : 0; // arbitrary degrees
  const orientation = Number.isFinite(p.orientation) ? p.orientation : 0; // multiples of 90 from UI
  
  // Film Curve params
  const filmCurveEnabled = !!p.filmCurveEnabled;
  const filmCurveProfile = p.filmCurveProfile || 'default';

  try {
    // Fetch photo row to get original path & roll info
    const row = await getAsync('SELECT id, roll_id, source_type, frame_number, original_rel_path, negative_rel_path, positive_rel_path, full_rel_path, positive_thumb_rel_path FROM photos WHERE id = ? AND deleted_at IS NULL', [id]);
    if (!row) return res.status(404).json({ error: 'Photo not found' });
    if (!isFilmPipelineSource(row.source_type)) {
      return res.status(409).json({
        error: 'source_type_mismatch',
        message: 'This endpoint only accepts film photos; use /api/digital-develop/* for digital photos.',
        sourceType: row.source_type,
        photoId: id
      });
    }
    
    // 【重要】使用严格源路径选择，不允许跨类型回退
    const sourceResult = getStrictSourcePath(row, sourceType, {
      allowFallbackWithinType: true,
      allowCrossTypeFallback: false  // 绝不允许正片模式回退到负片
    });
    
    if (!sourceResult.path) {
      return res.status(400).json({ 
        error: 'source_type_unavailable',
        message: sourceResult.warning || `No ${sourceType} file available for this photo`,
        sourceType,
        photoId: id
      });
    }
    
    const relSource = sourceResult.path;
    
    // 记录警告（如有）
    if (sourceResult.warning) {
      console.log(`[EXPORT-POSITIVE] Photo ${id}: ${sourceResult.warning}`);
    }
    
    console.log(`[EXPORT-POSITIVE] Using sourceType: ${sourceType}, actualType: ${sourceResult.actualType}, source: ${relSource}`);
    const sourceAbs = path.join(uploadsDir, relSource);
    if (!isPathConfined(uploadsDir, sourceAbs)) return res.status(400).json({ error: 'Invalid library path' });
    if (!(await pathExists(sourceAbs))) {
      return res.status(404).json({ error: 'Source file missing on disk: ' + relSource });
    }

    // Build base pipeline (rotate/resize/crop only - skip color ops for RenderCore parity)
    let imgBase = await buildPipeline(sourceAbs, {
      inverted, inversionMode, exposure, contrast, temp, tint,
      red: redGain, green: greenGain, blue: blueGain, rotation, orientation,
      filmCurveEnabled
    }, { maxWidth: null, cropRect: (p && p.cropRect) || null, toneAndCurvesInJs: true, skipColorOps: true, ignoreIcc: true });

    // 处理 LUT 数据（从客户端传来的是数组，需要转为 Float32Array）
    const deserializeLut = (lutData) => {
      if (!lutData || !lutData.data) return null;
      return {
        size: lutData.size,
        data: lutData.data instanceof Float32Array ? lutData.data : new Float32Array(lutData.data),
        intensity: lutData.intensity ?? 1.0
      };
    };
    
    const lut1Data = deserializeLut(p.lut1);
    const lut2Data = deserializeLut(p.lut2);
    
    // 使用 getEffectiveInverted 计算有效反转状态，正片模式不需要反转
    const effectiveInverted = getEffectiveInverted(sourceType, inverted);

    // ── 全浮点管线：充分利用源数据色深和动态范围 ──
    // Explicitly retain ushort samples for high-bit-depth sources.
    const { data, info, is16bit } = await readRenderPixels(imgBase);
    const width = info.width; const height = info.height; const channels = info.channels;

    if (is16bit) {
      console.log(`[EXPORT-POSITIVE] High bit-depth source detected (${data.length} bytes, 16-bit), using float pipeline`);
    }

    // Offload the per-pixel Float pipeline to the worker pool (2C.3). Both
    // 'tiff16' and 'both' wantTiff16; 'jpeg' is JPEG-only. The thumbnail
    // JPEG is derived from the canonical positive below, so we always
    // produce jpeg8.
    const wantTiff16 = format !== 'jpeg';
    const { jpeg8, tiff16 } = await renderPool.processImage(data, {
      width, height, channels, is16bit, wantTiff16,
      params: {
        exposure, contrast,
        highlights: Number.isFinite(p.highlights) ? p.highlights : 0,
        shadows: Number.isFinite(p.shadows) ? p.shadows : 0,
        whites: Number.isFinite(p.whites) ? p.whites : 0,
        blacks: Number.isFinite(p.blacks) ? p.blacks : 0,
        curves: p.curves,
        red: redGain, green: greenGain, blue: blueGain,
        baseRed, baseGreen, baseBlue,
        baseMode, baseDensityR, baseDensityG, baseDensityB,
        densityLevelsEnabled, densityLevels,
        temp, tint,
        lut1: lut1Data,
        lut2: lut2Data,
        lut1Intensity: p.lut1Intensity ?? lut1Data?.intensity ?? 1.0,
        lut2Intensity: p.lut2Intensity ?? lut2Data?.intensity ?? 1.0,
        inverted: effectiveInverted, inversionMode,
        filmCurveEnabled, filmCurveProfile,
        hslParams: p.hslParams || null,
        splitToning: p.splitToning || null,
        saturation: Number.isFinite(p.saturation) ? p.saturation : 0,
      },
    });

    const jpeg = sharpFromSrgb8(jpeg8, { width, height, channels: 3 }).jpeg({ quality: 95 });
    let tiffRelPath = null;
    try {
      if (tiff16) {
        const folder = path.posix.join('rolls', String(row.roll_id), 'full');
        if (!isPathConfined(uploadsDir, folder)) throw new Error('Invalid TIFF destination');
        await fsPromises.mkdir(path.join(uploadsDir, folder), { recursive: true });
        tiffRelPath = path.posix.join(folder, row.id + '_exp_' + randomUUID() + '.tiff');
        await sharpFrom16Bit(tiff16, { width, height, channels: 3 })
          .tiff({ compression: 'lzw' })
          .toFile(path.join(uploadsDir, tiffRelPath));
      }
      await storePositive(row, jpeg);
    } catch (error) {
      if (tiffRelPath) await safeUnlink(uploadsDir, tiffRelPath);
      throw error;
    }
    const updatedPhoto = await PreparedStmt.getAsync('photos.getById', [id]);
    res.json({ ok: true, photo: updatedPhoto, tiff_rel_path: tiffRelPath });
  } catch (err) {
    console.error('[EXPORT-POSITIVE] Error:', err);
    next(err);
  }
});

// Ad-hoc render (no DB mutation) of processed positive image
// POST /api/photos/:id/render-positive
// Body: { params: {...}, format: 'jpeg' | 'tiff16' }
// Uses RenderCore for consistent processing including Film Curve gamma
router.post('/:id/render-positive', async (req, res, next) => {
  const id = req.params.id;
  const body = req.body || {};
  const p = body.params || {};
  const format = String(body.format ?? 'jpeg').toLowerCase();
  if (!['jpeg','tiff16'].includes(format)) {
    return res.status(400).json({ error: 'Unsupported format for render-positive' });
  }
  const sourceType = body.sourceType ?? p.sourceType ?? 'original';
  if (!Object.values(SOURCE_TYPE).includes(sourceType)) return res.status(400).json({ error: 'Invalid source type' });
  const inverted = getEffectiveInverted(sourceType, p.inverted);
  const inversionMode = p.inversionMode === 'log' ? 'log' : 'linear';
  const exposure = Number.isFinite(p.exposure) ? p.exposure : 0;
  const contrast = Number.isFinite(p.contrast) ? p.contrast : 0;
  const temp = Number.isFinite(p.temp) ? p.temp : 0;
  const tint = Number.isFinite(p.tint) ? p.tint : 0;
  const redGain = Number.isFinite(p.red) ? p.red : 1.0;
  const greenGain = Number.isFinite(p.green) ? p.green : 1.0;
  const blueGain = Number.isFinite(p.blue) ? p.blue : 1.0;
  const rotation = Number.isFinite(p.rotation) ? p.rotation : 0;
  const orientation = Number.isFinite(p.orientation) ? p.orientation : 0;
  const filmCurveEnabled = !!p.filmCurveEnabled;
  const filmCurveProfile = p.filmCurveProfile || 'default';
  // 片基校正增益 (Pre-Inversion)
  const baseRed = Number.isFinite(p.baseRed) ? p.baseRed : 1.0;
  const baseGreen = Number.isFinite(p.baseGreen) ? p.baseGreen : 1.0;
  const baseBlue = Number.isFinite(p.baseBlue) ? p.baseBlue : 1.0;
  // 片基校正模式和密度值 (对数域校正)
  const baseMode = p.baseMode === 'log' ? 'log' : 'linear';
  const baseDensityR = Number.isFinite(p.baseDensityR) ? p.baseDensityR : 0.0;
  const baseDensityG = Number.isFinite(p.baseDensityG) ? p.baseDensityG : 0.0;
  const baseDensityB = Number.isFinite(p.baseDensityB) ? p.baseDensityB : 0.0;
  // 密度色阶 (Density Levels) - 对数域自动色阶
  const densityLevelsEnabled = !!p.densityLevelsEnabled;
  const densityLevels = p.densityLevels && typeof p.densityLevels === 'object' ? {
    red: { min: Number.isFinite(p.densityLevels.red?.min) ? p.densityLevels.red.min : 0.0, max: Number.isFinite(p.densityLevels.red?.max) ? p.densityLevels.red.max : 3.0 },
    green: { min: Number.isFinite(p.densityLevels.green?.min) ? p.densityLevels.green.min : 0.0, max: Number.isFinite(p.densityLevels.green?.max) ? p.densityLevels.green.max : 3.0 },
    blue: { min: Number.isFinite(p.densityLevels.blue?.min) ? p.densityLevels.blue.min : 0.0, max: Number.isFinite(p.densityLevels.blue?.max) ? p.densityLevels.blue.max : 3.0 }
  } : null;

  try {
    const row = await getAsync('SELECT id, roll_id, source_type, original_rel_path, positive_rel_path, full_rel_path, negative_rel_path FROM photos WHERE id = ? AND deleted_at IS NULL', [id]);
    if (!row) return res.status(404).json({ error: 'Photo not found' });
    if (!isFilmPipelineSource(row.source_type)) {
      return res.status(409).json({
        error: 'source_type_mismatch',
        message: 'This endpoint only accepts film photos; use /api/digital-develop/* for digital photos.',
        sourceType: row.source_type,
        photoId: id
      });
    }
    
    // 【重要】使用严格源路径选择，不允许跨类型回退
    const sourceResult = getStrictSourcePath(row, sourceType, {
      allowFallbackWithinType: true,
      allowCrossTypeFallback: false
    });
    
    if (!sourceResult.path) {
      return res.status(400).json({ 
        error: 'source_type_unavailable',
        message: sourceResult.warning || `No ${sourceType} file available`,
        sourceType,
        photoId: id
      });
    }
    
    const relSource = sourceResult.path;
    console.log(`[RENDER-POSITIVE] Photo ${id}: sourceType=${sourceType}, actual=${sourceResult.actualType}, filmCurveEnabled=${filmCurveEnabled}`);
    
    const sourceAbs = path.join(uploadsDir, relSource);
    if (!isPathConfined(uploadsDir, sourceAbs)) return res.status(400).json({ error: 'Invalid library path' });
    if (!(await pathExists(sourceAbs))) return res.status(404).json({ error: 'Source file missing on disk' });

    // 使用 RenderCore 统一渲染（与 export-positive 保持一致）
    // RenderCore 实例化下沉到 render-worker-pool（2C.3）；此处只组装参数。
    const renderParams = {
      ...p,
      exposure, contrast,
      highlights: Number.isFinite(p.highlights) ? p.highlights : 0,
      shadows: Number.isFinite(p.shadows) ? p.shadows : 0,
      whites: Number.isFinite(p.whites) ? p.whites : 0,
      blacks: Number.isFinite(p.blacks) ? p.blacks : 0,
      curves: p.curves,
      red: redGain, green: greenGain, blue: blueGain,
      // 片基校正增益 (Pre-Inversion)
      baseRed, baseGreen, baseBlue,
      baseMode, baseDensityR, baseDensityG, baseDensityB,
      // 密度色阶 (Density Levels)
      densityLevelsEnabled, densityLevels,
      temp, tint,
      inverted, inversionMode,
      filmCurveEnabled, filmCurveProfile,
      hslParams: p.hslParams || null,
      splitToning: p.splitToning || null,
      saturation: Number.isFinite(p.saturation) ? p.saturation : 0,
    };

    // Build base image with Sharp (geometry only, color ops deferred to RenderCore)
    const imgBase = await buildPipeline(sourceAbs, {
      inverted, inversionMode, exposure, contrast, temp, tint,
      red: redGain, green: greenGain, blue: blueGain, rotation, orientation,
      filmCurveEnabled
    }, { maxWidth: null, cropRect: (p && p.cropRect) || null, toneAndCurvesInJs: true, skipColorOps: true, ignoreIcc: true });

    // ── 全浮点管线：充分利用源数据色深和动态范围 ──
    const { data, info, is16bit } = await readRenderPixels(imgBase);
    const width = info.width; const height = info.height; const channels = info.channels;

    if (is16bit) {
      console.log(`[RENDER-POSITIVE] High bit-depth source detected, using float pipeline`);
    }

    // Offload the per-pixel Float pipeline to the worker pool (2C.3). The
    // response is the rendered buffer; sharp encode stays on the main thread.
    const wantTiff16 = format === 'tiff16';
    const { jpeg8, tiff16 } = await renderPool.processImage(data, {
      width, height, channels, is16bit, wantTiff16, params: renderParams,
    });

    if (tiff16) {
      const buf = await sharpFrom16Bit(tiff16, { width, height, channels: 3 })
        .tiff({ compression: 'lzw' })
        .toBuffer();
      res.setHeader('Content-Type', 'image/tiff');
      res.setHeader('Content-Disposition', 'attachment; filename="render_positive_' + id + '_' + Date.now() + '.tiff"');
      return res.send(buf);
    }

    const jpegBuf = await sharpFromSrgb8(jpeg8, { width, height, channels: 3 }).jpeg({ quality: 95 }).toBuffer();
    res.setHeader('Content-Type', 'image/jpeg');
    res.setHeader('Content-Disposition', 'attachment; filename="render_positive_' + id + '_' + Date.now() + '.jpg"');
    return res.send(jpegBuf);
  } catch (err) {
    console.error('[RENDER-POSITIVE] Error:', err);
    next(err);
  }
});

// delete photo — soft by default (sets deleted_at, files kept);
// ?hard=true performs the legacy hard delete (files + DB row removed)
router.delete('/:id', async (req, res, next) => {
  const id = req.params.id;
  const hard = req.query.hard === 'true';
  try {
    if (!hard) {
      const row = await getAsync('SELECT id, deleted_at FROM photos WHERE id = ?', [id]);
      if (!row || row.deleted_at) {
        return res.status(404).json({ error: 'Photo not found' });
      }
      const result = await runAsync('UPDATE photos SET deleted_at = CURRENT_TIMESTAMP WHERE id = ? AND deleted_at IS NULL', [id]);
      if (!result?.changes) {
        return res.status(404).json({ error: 'Photo not found' });
      }
      return res.json({ deleted: result.changes, soft: true });
    }

    const cleanup = require('../services/photo-file-cleanup');
    const deleted = await cleanup.deletePhoto(id);
    await cleanup.drainCleanup().catch(err => console.error('[PHOTO-CLEANUP]', err));
    res.json({ deleted });
  } catch (err) {
    next(err);
  }
});

// restore a soft-deleted photo (clears deleted_at)
router.post('/restore-batch', async (req, res, next) => {
  const input = req.body?.photo_ids;
  if (!Array.isArray(input) || !input.length || !input.every(id =>
    (typeof id === 'number' || (typeof id === 'string' && /^\d+$/.test(id))) &&
    Number.isSafeInteger(Number(id)) && Number(id) > 0)) {
    return res.status(400).json({ error: 'photo_ids must contain positive integer IDs' });
  }
  const ids = [...new Set(input.map(Number))];
  try {
    const receipt = await withTransaction(async () => {
      const result = { ok: true, restored_ids: [], already_active_ids: [], unavailable_ids: [] };
      for (let i = 0; i < ids.length; i += 500) {
        const batch = ids.slice(i, i + 500);
        const placeholders = batch.map(() => '?').join(',');
        const rows = await allAsync(`SELECT id, deleted_at FROM photos WHERE id IN (${placeholders})`, batch);
        const found = new Map(rows.map(row => [row.id, row.deleted_at]));
        for (const id of batch) {
          if (!found.has(id)) result.unavailable_ids.push(id);
          else if (found.get(id) === null) result.already_active_ids.push(id);
          else result.restored_ids.push(id);
        }
        await runAsync(`UPDATE photos SET deleted_at = NULL WHERE deleted_at IS NOT NULL AND id IN (${placeholders})`, batch);
      }
      return result;
    });
    res.json(receipt);
  } catch (err) { next(err); }
});

router.post('/:id/restore', async (req, res, next) => {
  const id = req.params.id;
  try {
    const row = await getAsync('SELECT id, deleted_at FROM photos WHERE id = ?', [id]);
    if (!row || !row.deleted_at) {
      return res.status(404).json({ error: 'Photo not found' });
    }
    const result = await runAsync('UPDATE photos SET deleted_at = NULL WHERE id = ? AND deleted_at IS NOT NULL', [id]);
    if (!result.changes) return res.status(404).json({ error: 'Photo not found' });
    res.json({ restored: true, id: Number(id) });
  } catch (err) {
    next(err);
  }
});

// POST /api/photos/:id/download-with-exif
// Returns JPEG with embedded EXIF metadata (camera, lens, ISO, aperture, shutter, GPS, tags, etc.)
router.post('/:id/download-with-exif', async (req, res, next) => {
  const id = req.params.id;
  console.log('[DOWNLOAD-WITH-EXIF] Request received for photo ID:', id);
  
  const os = require('os');

  try {
    const photo = await getPhotoForExport(id);
    if (!photo) return res.status(404).json({ error: 'Photo not found' });
    const source = resolveDownloadSource(photo, 'positive');
    if (!source) {
      if (!photo.positive_rel_path && !photo.full_rel_path) return res.status(400).json({ error: 'No image available for download' });
      return res.status(404).json({ error: 'Image file not found on disk' });
    }
    const { filePath: sourceAbs, filename, mimeType, assetType } = source;
    res.setHeader('X-FilmGallery-Asset', assetType);
    if (mimeType !== 'image/jpeg') {
      return res.download(sourceAbs, filename, { headers: { 'Content-Type': mimeType } });
    }
    const tagRows = await allAsync('SELECT t.name FROM photo_tags pt JOIN tags t ON t.id = pt.tag_id WHERE pt.photo_id = ?', [id]);
    const tags = tagRows.map(t => t.name);
    const exifData = buildExifData(photo);
    console.log(`[DOWNLOAD-WITH-EXIF] EXIF keys to write: [${Object.keys(exifData).join(',')}]`);
    const tempPath = path.join(os.tmpdir(), `filmgallery_exif_${randomUUID()}.jpg`);
    try {
      await fsPromises.copyFile(sourceAbs, tempPath, fs.constants.COPYFILE_EXCL);
      await writeExifWithExiftool(tempPath, exifData, { keywords: tags });
    } catch (error) {
      await fsPromises.unlink(tempPath).catch(() => {});
      console.warn('[DOWNLOAD-WITH-EXIF] Metadata write failed for photo', id);
      return res.download(sourceAbs, filename, { headers: { 'Content-Type': mimeType } });
    }

    // Send file with embedded EXIF
    console.log('[DOWNLOAD-WITH-EXIF] Sending file with EXIF:', filename);
    res.download(tempPath, filename, (err) => {
      // Clean up temp file after download completes (sync here — callback
      // isn't async and unlink is fast on a temp file).
      try {
        fs.unlinkSync(tempPath);
      } catch (cleanupErr) {
        console.warn('[DOWNLOAD-WITH-EXIF] Failed to cleanup temp file:', cleanupErr.message);
      }
      if (err && !res.headersSent) {
        console.error('[DOWNLOAD-WITH-EXIF] Download error:', err);
      }
    });
    
  } catch (err) {
    console.error('[DOWNLOAD-WITH-EXIF] Error:', err);
    next(err);
  }
});

// ============================================
// GET /api/photos/geo - Photos with GPS data
// ============================================
/**
 * Fetch photos that have geographic coordinates (latitude/longitude).
 * Supports filtering by bounds, roll_id, and date range.
 * 
 * Query params:
 *   - bounds: "sw_lat,sw_lng,ne_lat,ne_lng" - filter to map viewport
 *   - roll_id: number - filter by specific roll
 *   - date_start: "YYYY-MM-DD" - filter by start date
 *   - date_end: "YYYY-MM-DD" - filter by end date
 *   - limit: number - max photos to return (default: 2000)
 *   - mode: "film" | "digital" | "all" - filter by source_type
 */
router.get('/geo', async (req, res, next) => {
  try {
    const { bounds, roll_id, date_start, date_end, limit = 2000, mode } = req.query;
    
    let sql = `
      SELECT 
        p.id,
        p.roll_id,
        p.filename,
        p.latitude,
        p.longitude,
        p.thumb_rel_path,
        p.positive_thumb_rel_path,
        p.negative_thumb_rel_path,
        p.full_rel_path,
        p.positive_rel_path,
        p.negative_rel_path,
        p.date_taken,
        p.taken_at,
        p.detail_location,
        p.city,
        p.country,
        p.camera,
        p.lens, p.photographer, p.camera_equip_id, p.lens_equip_id,
        ${METADATA_COLUMNS},
        r.title AS roll_name
      FROM photos p
      LEFT JOIN rolls r ON r.id = p.roll_id
      ${METADATA_JOINS}
      WHERE p.latitude IS NOT NULL
        AND p.longitude IS NOT NULL
        AND p.deleted_at IS NULL
    `;
    
    const params = [];

    // Mode filter (source_type): film / digital / all
    let modeClause = '';
    if (mode && mode !== 'all') {
      const { clause, params: modeParams } = buildSourceTypeClause(mode);
      if (clause) {
        modeClause = clause;
        sql += ` AND ${clause}`;
        params.push(...modeParams);
      }
    }

    // Filter by roll ID
    if (roll_id) {
      sql += ` AND p.roll_id = ?`;
      params.push(Number(roll_id));
    }
    
    // Filter by date range
    if (date_start) {
      sql += ` AND ${captureDateSql('p')} >= ?`;
      params.push(date_start);
    }
    
    if (date_end) {
      sql += ` AND ${captureDateSql('p')} <= ?`;
      params.push(date_end);
    }
    
    // Filter by map bounds (sw_lat, sw_lng, ne_lat, ne_lng)
    if (bounds) {
      const [sw_lat, sw_lng, ne_lat, ne_lng] = bounds.split(',').map(Number);
      if (!isNaN(sw_lat) && !isNaN(sw_lng) && !isNaN(ne_lat) && !isNaN(ne_lng)) {
        sql += ` AND p.latitude BETWEEN ? AND ? AND p.longitude BETWEEN ? AND ?`;
        params.push(sw_lat, ne_lat, sw_lng, ne_lng);
      }
    }
    
    // Order by date (newest first) for consistent results
    sql += ` ORDER BY effective_date_taken DESC, effective_time_taken DESC, p.id DESC`;
    
    // Apply limit
    sql += ` LIMIT ?`;
    params.push(Number(limit));
    
    const photos = await allAsync(sql, params);
    
    // Get total count of geo-tagged photos (without limit, same mode filter)
    let countSql = `
      SELECT COUNT(*) as total
      FROM photos p
      WHERE p.latitude IS NOT NULL
        AND p.longitude IS NOT NULL
        AND p.deleted_at IS NULL
    `;
    if (modeClause) countSql += ` AND ${modeClause}`;
    const countResult = await getAsync(countSql);
    
    res.json({
      photos: (photos || []).map(photoForClient),
      total: countResult?.total || 0,
      returned: photos?.length || 0,
    });
    
  } catch (err) {
    console.error('[GET /api/photos/geo] Error:', err);
    next(err);
  }
});

module.exports = router;
