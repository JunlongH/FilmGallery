/**
 * Digital Develop Route — light color grading for digital photos.
 *
 * POST /api/digital-develop/preview      — render preview JPEG
 * POST /api/digital-develop/save         — persist develop params + overwrite positive/thumb
 * POST /api/digital-develop/export       — render export-quality JPEG for download
 * GET  /api/digital-develop/:photoId/params — read saved develop params
 *
 * @module server/routes/digital-develop
 */

const express = require('express');
const fs = require('node:fs/promises');
const multer = require('multer');
const sharp = require('sharp');
const { localTmpDir } = require('../config/paths');
const router = express.Router();
const digitalDevelopService = require('../services/digital-develop-service');

// Render failures (missing source, decode/encode errors) are
// user-actionable — surface the real message instead of the masked 5xx.
function exposeRenderError(err, next) {
  if (err && typeof err === 'object' && !err.status) {
    err.status = 422;
  }
  next(err);
}

// POST /preview — body: { photo_id, params_json }
router.post('/preview', async (req, res, next) => {
  try {
    const { photo_id, params_json } = req.body;
    if (!photo_id) return res.status(400).json({ error: 'photo_id required' });
    const jpegBuf = await digitalDevelopService.renderPreview(photo_id, params_json);
    res.type('image/jpeg').send(jpegBuf);
  } catch (err) {
    exposeRenderError(err, next);
  }
});

// POST /save — body: { photo_id, params_json }
router.post('/save', async (req, res, next) => {
  try {
    const { photo_id, params_json } = req.body;
    if (!photo_id) return res.status(400).json({ error: 'photo_id required' });
    const result = req.body.expected
      ? await digitalDevelopService.save(photo_id, params_json, req.body.expected)
      : await digitalDevelopService.save(photo_id, params_json);
    res.json({ ok: true, ...result });
  } catch (err) {
    exposeRenderError(err, next);
  }
});

// Client-rendered results are already JPEGs. Spool the upload outside the
// gallery and validate its header without decoding a full image on the NAS.
const renderedUpload = multer({ dest: localTmpDir, limits: {
  files: 2, fields: 4, parts: 7, fileSize: 128 * 1024 * 1024, fieldSize: 32 * 1024 * 1024,
} });

async function jpegInfo(file) {
  if (!file || file.size < 4) throw new Error('Missing rendered JPEG');
  const handle = await fs.open(file.path, 'r');
  try {
    const end = Buffer.alloc(2);
    await handle.read(end, 0, 2, file.size - 2);
    if (end.readUInt16BE() !== 0xffd9) throw new Error('Incomplete rendered JPEG');
  } finally { await handle.close(); }
  const info = await sharp(file.path).metadata();
  if (info.format !== 'jpeg' || !info.width || !info.height) throw new Error('Expected a JPEG image');
  return info;
}

router.post('/ingest', renderedUpload.fields([{ name: 'positive', maxCount: 1 }, { name: 'thumb', maxCount: 1 }]), async (req, res, next) => {
  try {
    const { photo_id, params_json, revision, sourceKey } = req.body;
    if (!/^[1-9]\d*$/.test(photo_id) || !/^[a-f0-9]{64}$/.test(revision) || !/^[a-f0-9]{64}$/.test(sourceKey)) {
      return res.status(400).json({ error: 'Digital photo and editing context required' });
    }
    const positive = req.files?.positive?.[0];
    const thumb = req.files?.thumb?.[0];
    const [info, small] = await Promise.all([jpegInfo(positive), jpegInfo(thumb)]);
    const expectedWidth = Math.min(400, info.width);
    if (small.width !== expectedWidth || Math.abs(small.height - Math.round(info.height * expectedWidth / info.width)) > 1) {
      throw new Error('Thumbnail dimensions do not match the rendered JPEG');
    }
    if (typeof params_json !== 'string') throw new Error('Development parameters required');
    const result = await digitalDevelopService.save(photo_id, params_json, { revision, sourceKey },
      { positive: positive.path, thumb: thumb.path });
    res.json({ ok: true, ...result });
  } catch (err) {
    exposeRenderError(err, next);
  } finally {
    await Promise.all(Object.values(req.files || {}).flat().map(file => fs.unlink(file.path).catch(() => {})));
  }
});

// Desktop retains the rendered photo. Only EXIF/XMP/IPTC marker bytes travel
// from the NAS, using the same catalog fields and ExifTool as standalone export.
router.get('/:photoId/export-metadata', async (req, res, next) => {
  try {
    const id = Number(req.params.photoId);
    const context = await digitalDevelopService.getEditingContext(id);
    if (context.sourceKey !== req.query.sourceKey) return res.status(409).json({ error: 'Digital original changed. Reopen the photo.' });
    const metadata = await digitalDevelopService.exportMetadataSegments(id);
    res.set('Cache-Control', 'no-store').type('application/octet-stream').send(metadata);
  } catch (err) { exposeRenderError(err, next); }
});

// POST /export — body: { photo_id, params_json }
router.post('/export', async (req, res, next) => {
  try {
    const { photo_id, params_json } = req.body;
    if (!photo_id) return res.status(400).json({ error: 'photo_id required' });
    const { buffer } = await digitalDevelopService.renderExport(photo_id, params_json);
    const outBuffer = await digitalDevelopService.attachExifToJpegBuffer(buffer, photo_id);
    res.type('image/jpeg');
    res.setHeader('Content-Disposition', `attachment; filename="photo_${photo_id}_export.jpg"`);
    res.send(outBuffer);
  } catch (err) {
    exposeRenderError(err, next);
  }
});

// GET /:photoId/params — read saved develop_params_json
router.get('/:photoId/params', async (req, res, next) => {
  try {
    if (req.query.context === '1') {
      return res.json(await digitalDevelopService.getEditingContext(Number(req.params.photoId)));
    }
    const params = await digitalDevelopService.getParams(Number(req.params.photoId));
    res.json({ params });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
