const express = require('express');
const { captureDateSql } = require('../utils/capture-time');
const { METADATA_JOINS, countMetadata } = require('../utils/photo-metadata-sql');
const { costLedger, currencyCode, displayedCurrency } = require('../services/film/cost-ledger');
const router = express.Router();
const { allAsync, getAsync } = require('../utils/db-helpers');

// GET /api/stats/summary
router.get('/summary', async (req, res, next) => {
  try {
    const { normalizeMode } = require('../../packages/shared/photographyMode');
    const mode = normalizeMode(req.query.mode);
    let photoCondition = '';
    if (mode === 'film') {
      photoCondition = "AND (p.source_type = 'film' OR p.source_type IS NULL)";
    } else if (mode === 'digital') {
      photoCondition = "AND p.source_type = 'digital'";
    }
    const sql = `
      SELECT 
        (SELECT COUNT(*) FROM rolls) as total_rolls,
        (SELECT COUNT(*) FROM photos p WHERE p.deleted_at IS NULL AND p.roll_id IN (SELECT id FROM rolls)${photoCondition}) as total_photos,
        (SELECT COUNT(*) FROM photos p WHERE p.source_type = 'digital' AND p.deleted_at IS NULL) as total_digital_photos,
        (SELECT COUNT(*) FROM film_items WHERE deleted_at IS NULL AND status = 'in_stock') as inventory_in_stock,
        (SELECT COUNT(*) FROM film_items WHERE deleted_at IS NULL) as inventory_total,
        (${costLedger} SELECT COALESCE(SUM(purchase + develop), 0) FROM costs WHERE ${displayedCurrency('currency')}) AS total_cost
    `;
    const row = await getAsync(sql);
    res.json(row);
  } catch (err) {
    next(err);
  }
});

// GET /api/stats/gear
// Statistics are based on PHOTO count (not roll count)
router.get('/gear', async (req, res, next) => {
  try {
    const { normalizeMode } = require('../../packages/shared/photographyMode');
    const mode = normalizeMode(req.query.mode);
    const sourceTypeCondition = mode === 'film'
      ? "(p.source_type = 'film' OR p.source_type IS NULL)"
      : mode === 'digital'
        ? "p.source_type = 'digital'"
        : '1=1';

    const where = `p.deleted_at IS NULL AND ${sourceTypeCondition}`;
    const sqlCameras = countMetadata('camera', where, 'name', 'LIMIT 10');
    const sqlLenses = countMetadata('lens', where, 'name', 'LIMIT 10');

    // Film statistics - count photos per film stock
    const sqlFilms = `
      SELECT f.name, COUNT(p.id) as count 
      FROM photos p
      LEFT JOIN rolls r ON p.roll_id = r.id
      JOIN films f ON r.filmId = f.id
      WHERE ${where}
      GROUP BY f.name
      ORDER BY count DESC, f.name ASC LIMIT 10
    `;

    const [cameras, lenses, films] = await Promise.all([
      allAsync(sqlCameras),
      allAsync(sqlLenses),
      // Digital photos have no roll → the INNER JOIN via r.filmId can never
      // match; skip the query instead of relying on it returning nothing.
      mode === 'digital' ? Promise.resolve([]) : allAsync(sqlFilms)
    ]);

    res.json({ cameras, lenses, films });
  } catch (err) {
    next(err);
  }
});

// GET /api/stats/activity
router.get('/activity', async (req, res, next) => {
  try {
    const sql = `
      SELECT strftime('%Y-%m', start_date) as month, COUNT(*) as count 
      FROM rolls 
      WHERE start_date IS NOT NULL 
      GROUP BY month 
      ORDER BY month ASC
    `;
    const rows = await allAsync(sql);
    res.json(rows);
  } catch (err) {
    next(err);
  }
});

// GET /api/stats/costs
router.get('/costs', async (req, res, next) => {
  try {
    const home = displayedCurrency('currency');
    const [summary, monthly, byFilm, byCurrency] = await Promise.all([
      getAsync(`${costLedger} SELECT COALESCE(SUM(purchase), 0) AS total_purchase,
        COALESCE(SUM(develop), 0) AS total_develop, 0 AS avg_purchase, 0 AS avg_develop,
        (SELECT COUNT(*) FROM rolls) AS roll_count FROM costs WHERE ${home}`),
      allAsync(`${costLedger} SELECT month, SUM(purchase) AS purchase, SUM(develop) AS develop
        FROM costs WHERE ${home} AND month IS NOT NULL GROUP BY month ORDER BY month`),
      allAsync(`${costLedger} SELECT f.name, COUNT(DISTINCT entity) AS rolls, SUM(purchase) AS purchase, SUM(develop) AS develop
        FROM costs JOIN films f ON f.id = costs.film_id WHERE ${home} GROUP BY f.name ORDER BY purchase DESC`),
      allAsync(`${costLedger} SELECT currency, SUM(purchase) AS purchase, SUM(develop) AS develop
        FROM costs GROUP BY currency ORDER BY currency`),
    ]);
    res.json({ summary, monthly, byFilm, byCurrency });
  } catch (err) {
    next(err);
  }
});

// GET /api/stats/ratings
router.get('/ratings', async (req, res, next) => {
  try {
    const { clause } = require('../../packages/shared/photographyMode').buildSourceTypeClause(req.query.mode);
    const modeFilter = clause ? `AND ${clause}` : '';
    const distribution = `
      SELECT rating, COUNT(*) as count
      FROM photos p
      WHERE p.deleted_at IS NULL AND rating IS NOT NULL AND rating > 0 ${modeFilter}
      GROUP BY rating
      ORDER BY rating ASC
    `;
    
    const avgByMonth = `
      SELECT 
        strftime('%Y-%m', taken_at) as month,
        AVG(rating) as avg_rating,
        COUNT(*) as count
      FROM photos p
      WHERE p.deleted_at IS NULL AND taken_at IS NOT NULL AND rating IS NOT NULL AND rating > 0 ${modeFilter}
      GROUP BY month
      ORDER BY month ASC
    `;
    
    const avgByCamera = `
      SELECT 
        camera,
        AVG(rating) as avg_rating,
        COUNT(*) as count
      FROM photos p
      WHERE p.deleted_at IS NULL AND camera IS NOT NULL AND camera != '' AND rating IS NOT NULL AND rating > 0 ${modeFilter}
      GROUP BY camera
      ORDER BY avg_rating DESC
      LIMIT 10
    `;

    const [distRows, monthRows, cameraRows] = await Promise.all([
      allAsync(distribution),
      allAsync(avgByMonth),
      allAsync(avgByCamera)
    ]);

    res.json({
      distribution: distRows,
      byMonth: monthRows,
      byCamera: cameraRows
    });
  } catch (err) {
    next(err);
  }
});

// GET /api/stats/locations
// Optional `mode` query param (film / digital / all): counts only photos of
// that source_type. Without it the response is identical to before.
router.get('/locations', async (req, res, next) => {
  try {
    const { buildSourceTypeClause } = require('../../packages/shared/photographyMode');
    const { clause } = buildSourceTypeClause(req.query.mode);
    const modeFilter = clause ? `AND ${clause}` : '';
    // Combine locations from both:
    // 1. photos linked to locations table (via location_id)
    // 2. photos with direct city/country fields
    const sql = `
      WITH combined_locations AS (
        -- Photos linked to locations table
        SELECT
          l.city_name as city_name,
          l.country_name as country_name,
          p.id as photo_id,
          p.roll_id as roll_id
        FROM photos p
        JOIN locations l ON p.location_id = l.id
        WHERE p.deleted_at IS NULL AND p.location_id IS NOT NULL AND l.city_name IS NOT NULL AND l.city_name != ''
        ${modeFilter}

        UNION ALL

        -- Photos with direct city field (not linked to locations table or different city)
        SELECT
          p.city as city_name,
          p.country as country_name,
          p.id as photo_id,
          p.roll_id as roll_id
        FROM photos p
        WHERE p.deleted_at IS NULL AND p.city IS NOT NULL AND p.city != ''
          ${modeFilter}
          AND (p.location_id IS NULL OR NOT EXISTS (
            SELECT 1 FROM locations l
            WHERE l.id = p.location_id AND l.city_name = p.city
          ))
      )
      SELECT 
        city_name,
        country_name,
        COUNT(DISTINCT photo_id) as photo_count,
        COUNT(DISTINCT roll_id) as roll_count
      FROM combined_locations
      WHERE city_name IS NOT NULL AND city_name != ''
      GROUP BY city_name
      ORDER BY photo_count DESC
      LIMIT 30
    `;
    
    const rows = await allAsync(sql);
    res.json(rows);
  } catch (err) {
    console.warn('Error fetching locations:', err.message);
    res.json([]);
  }
});

// GET /api/stats/temporal
router.get('/temporal', async (req, res, next) => {
  try {
    const { clause } = require('../../packages/shared/photographyMode').buildSourceTypeClause(req.query.mode);
    const modeFilter = clause ? `AND ${clause}` : '';
    const dayOfWeek = `
      SELECT 
        CAST(strftime('%w', taken_at) AS INTEGER) as day,
        COUNT(*) as count
      FROM photos p
      WHERE p.deleted_at IS NULL AND taken_at IS NOT NULL ${modeFilter}
      GROUP BY day
      ORDER BY day ASC
    `;
    
    const hourOfDay = `
      SELECT 
        CAST(strftime('%H', taken_at) AS INTEGER) as hour,
        COUNT(*) as count
      FROM photos p
      WHERE p.deleted_at IS NULL AND taken_at IS NOT NULL ${modeFilter}
      GROUP BY hour
      ORDER BY hour ASC
    `;

    const [dayRows, hourRows] = await Promise.all([
      allAsync(dayOfWeek),
      allAsync(hourOfDay)
    ]);

    res.json({
      byDay: dayRows,
      byHour: hourRows
    });
  } catch (err) {
    next(err);
  }
});

// GET /api/stats/themes
// Optional `mode` query param (film / digital / all): counts only photos of
// that source_type. Without it the response is identical to before.
router.get('/themes', async (req, res, next) => {
  try {
    const { buildSourceTypeClause } = require('../../packages/shared/photographyMode');
    const { clause } = buildSourceTypeClause(req.query.mode);
    const sql = `
      SELECT
        t.name,
        COUNT(p.id) as photo_count
      FROM tags t
      LEFT JOIN photo_tags pt ON t.id = pt.tag_id
      LEFT JOIN photos p ON p.id = pt.photo_id AND p.deleted_at IS NULL ${clause ? `AND ${clause}` : ''}
      GROUP BY t.id
      HAVING photo_count > 0
      ORDER BY photo_count DESC
      LIMIT 15
    `;

    const rows = await allAsync(sql);
    res.json(rows);
  } catch (err) {
    next(err);
  }
});

// GET /api/stats/inventory
router.get('/inventory', async (req, res, next) => {
  try {
    const sqlValue = `
      SELECT 
        COALESCE(SUM(CASE WHEN ${displayedCurrency(currencyCode('purchase_currency'))} THEN
          COALESCE(purchase_price, 0) + COALESCE(purchase_shipping_share, 0) END), 0) as total_value,
        COUNT(*) as total_count
      FROM film_items 
      WHERE status = 'in_stock' AND deleted_at IS NULL
    `;

    const sqlExpiring = `
      SELECT f.name as film_name, fi.* 
      FROM film_items fi
      LEFT JOIN films f ON fi.film_id = f.id
      WHERE fi.status = 'in_stock' 
        AND fi.deleted_at IS NULL 
        AND fi.expiry_date IS NOT NULL 
        AND fi.expiry_date < date('now', '+180 days')
      ORDER BY fi.expiry_date ASC
    `;

    const sqlChannel = `
      SELECT purchase_channel, COUNT(*) as count, COALESCE(SUM(CASE WHEN ${displayedCurrency(currencyCode('purchase_currency'))}
        THEN COALESCE(purchase_price, 0) + COALESCE(purchase_shipping_share, 0) END), 0) as total_spend
      FROM film_items
      WHERE deleted_at IS NULL
      GROUP BY purchase_channel
      ORDER BY total_spend DESC
    `;

    const [valueRow, expiringRows, channelRows, byCurrency] = await Promise.all([
      getAsync(sqlValue),
      allAsync(sqlExpiring),
      allAsync(sqlChannel),
      allAsync(`SELECT ${currencyCode('purchase_currency')} AS currency,
        SUM(COALESCE(purchase_price, 0) + COALESCE(purchase_shipping_share, 0)) AS total_value
        FROM film_items WHERE status = 'in_stock' AND deleted_at IS NULL GROUP BY currency ORDER BY currency`)
    ]);

    res.json({
      value: valueRow,
      expiring: expiringRows,
      channels: channelRows, byCurrency
    });
  } catch (err) {
    next(err);
  }
});

// ─── Digital-only statistics ───

router.get('/digital/cameras', async (req, res, next) => {
  try {
    const rows = await allAsync(countMetadata('camera', "p.source_type = 'digital' AND p.deleted_at IS NULL", 'camera_name', 'LIMIT 20'));
    res.json(rows);
  } catch (err) { next(err); }
});

router.get('/digital/focal-lengths', async (req, res, next) => {
  try {
    const rows = await allAsync(`
      SELECT
        CASE
          WHEN p.focal_length IS NULL THEN 'unknown'
          WHEN p.focal_length < 18 THEN '< 18mm'
          WHEN p.focal_length < 28 THEN '18-27mm'
          WHEN p.focal_length < 50 THEN '28-49mm'
          WHEN p.focal_length < 85 THEN '50-84mm'
          WHEN p.focal_length < 135 THEN '85-134mm'
          WHEN p.focal_length < 300 THEN '135-299mm'
          ELSE '>= 300mm'
        END as focal_range, COUNT(*) as count
      FROM photos p
      WHERE p.source_type = 'digital' AND p.deleted_at IS NULL
      GROUP BY focal_range
      ORDER BY count DESC
    `);
    res.json(rows);
  } catch (err) { next(err); }
});

router.get('/digital/monthly', async (req, res, next) => {
  try {
    const rows = await allAsync(`
      SELECT strftime('%Y-%m', ${captureDateSql('p')}) as month, COUNT(*) as count
      FROM photos p
      WHERE p.source_type = 'digital' AND p.deleted_at IS NULL AND ${captureDateSql('p')} IS NOT NULL
      GROUP BY month
      ORDER BY month ASC
    `);
    res.json(rows);
  } catch (err) { next(err); }
});

router.get('/digital/sensors', async (req, res, next) => {
  try {
    const rows = await allAsync(`
      SELECT meta_camera.sensor_format as format, COUNT(*) as count
      FROM photos p
      LEFT JOIN rolls r ON r.id = p.roll_id
      ${METADATA_JOINS}
      WHERE p.source_type = 'digital' AND p.deleted_at IS NULL AND meta_camera.sensor_format IS NOT NULL
      GROUP BY meta_camera.sensor_format
      ORDER BY count DESC
    `);
    res.json(rows);
  } catch (err) { next(err); }
});

module.exports = router;
