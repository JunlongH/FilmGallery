const express = require('express');
const router = express.Router();
const { allAsync } = require('../utils/db-helpers');
const { captureDateSql } = require('../utils/capture-time');
const { camera, lens, photographer, fixedLens, METADATA_JOINS } = require('../utils/photo-metadata-sql');

router.get('/options', async (req, res, next) => {
  const usedValues = field => `SELECT ${field.value} AS value FROM photos p
    LEFT JOIN rolls r ON r.id = p.roll_id ${METADATA_JOINS} WHERE p.deleted_at IS NULL`;
  const choices = async (queries, order = 'ASC') => {
    const rows = await allAsync(`SELECT DISTINCT TRIM(value) AS label FROM (${queries.join(' UNION ALL ')})
      WHERE TRIM(value) NOT IN ('', '-', '--', '—') ORDER BY label ${order}`);
    return rows.map(row => row.label);
  };

  try {
    const [cameras, lenses, photographers, years] = await Promise.all([
      choices([usedValues(camera), 'SELECT camera AS value FROM rolls', 'SELECT name AS value FROM equip_cameras WHERE deleted_at IS NULL']),
      choices([usedValues(lens), 'SELECT lens AS value FROM rolls', 'SELECT name AS value FROM equip_lenses WHERE deleted_at IS NULL',
        `SELECT ${fixedLens} AS value FROM equip_cameras meta_camera WHERE has_fixed_lens = 1 AND deleted_at IS NULL`]),
      choices([usedValues(photographer), 'SELECT photographer AS value FROM rolls']),
      choices(["SELECT strftime('%Y', start_date) AS value FROM rolls",
        `SELECT strftime('%Y', ${captureDateSql('p')}) AS value FROM photos p WHERE p.deleted_at IS NULL`], 'DESC')
    ]);
    res.json({ cameras, lenses, photographers, years });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
