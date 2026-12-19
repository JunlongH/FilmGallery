const express = require('express');
const router = express.Router();
const { allAsync } = require('../utils/db-helpers');
const { asyncHandler } = require('../utils/async-handler');
const { filmRecordColumns, filmItemJoin } = require('../services/film/roll-film-record');

// simple search endpoint
router.get('/', asyncHandler(async (req, res) => {
  const q = `%${(req.query.q || '').trim()}%`;
  const rows = await allAsync(
    `SELECT rolls.*, ${filmRecordColumns('rolls')} FROM rolls ${filmItemJoin('rolls')}
      WHERE rolls.title LIKE ? OR rolls.camera LIKE ? OR rolls.photographer LIKE ? OR rolls.film_type LIKE ? ORDER BY rolls.start_date DESC`,
    [q, q, q, q]
  );
  res.json(rows);
}));

module.exports = router;
