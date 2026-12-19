const express = require('express');
const fs = require('fs');
const path = require('path');
const { uploadsDir } = require('../config/paths');
const { getAsync } = require('../utils/db-helpers');
const { isPathConfined } = require('../utils/path-security');
const sharp = require('sharp');
const { buildPipeline, getImageInput } = require('../services/filmlab-service');
const { readRenderPixels, sharpFromSrgb8, sharpFrom16Bit } = require('../services/render-16bit');
const renderPool = require('../services/render-worker-pool');
const { storePositive } = require('../services/positive-storage');
const { PREVIEW_MAX_WIDTH_SERVER, getEffectiveInverted } = require('../../packages/shared');
const { getStrictSourcePath } = require('../../packages/shared/sourcePathResolver');
const { isFilmPipelineSource } = require('../../packages/shared/photographyMode');

const router = express.Router();

function renderPhoto({ publish, negativePreview = false }) {
  return async (req, res, next) => {
    const { photoId, params = {}, sourceType = 'original', maxWidth } = negativePreview
      ? { photoId: req.params.id, sourceType: 'negative' }
      : req.body || {};
    if (!photoId) return res.status(400).json({ error: 'photoId required' });
    try {
      const photo = await getAsync('SELECT * FROM photos WHERE id = ? AND deleted_at IS NULL', [photoId]);
      if (!photo) return res.status(404).json({ error: 'photo not found' });
      if (!isFilmPipelineSource(photo.source_type)) {
        return res.status(409).json({ error: 'source_type_mismatch', sourceType: photo.source_type, photoId,
          message: 'This endpoint only accepts film photos; use /api/digital-develop/* for digital photos.' });
      }
      const source = getStrictSourcePath(photo, sourceType, { allowFallbackWithinType: !negativePreview, allowCrossTypeFallback: false });
      if (!source.path) return res.status(400).json({ error: 'source_type_unavailable', message: source.warning, sourceType, photoId });
      const file = path.join(uploadsDir, source.path);
      if (!isPathConfined(uploadsDir, file) || !fs.existsSync(file)) {
        return res.status(404).json({ error: 'source missing on disk' });
      }
      if (negativePreview) {
        const { input } = await getImageInput(file);
        const jpeg = await sharp(input).autoOrient()
          .resize({ width: 3072, height: 3072, fit: 'inside', withoutEnlargement: true })
          .jpeg({ quality: 90 }).toBuffer();
        return res.set('Cache-Control', 'private, no-store').type('image/jpeg').send(jpeg);
      }
      const previewWidth = maxWidth > 0 && Number.isFinite(maxWidth) ? Math.round(maxWidth) : PREVIEW_MAX_WIDTH_SERVER;
      const recipe = { ...params, inverted: getEffectiveInverted(sourceType, params?.inverted) };
      const pipeline = await buildPipeline(file, recipe, {
        maxWidth: publish ? null : Math.max(1, previewWidth),
        cropRect: recipe.cropRect, toneAndCurvesInJs: true, skipColorOps: true, ignoreIcc: true,
      });
      // The editor applies its recipe to this proxy after decoding. Running
      // even the default tone pipeline here would process the highlights twice.
      if (!publish && !Object.keys(params || {}).length) {
        const { data, info, is16bit } = await readRenderPixels(pipeline);
        const output = is16bit ? sharpFrom16Bit(data, info) : sharpFromSrgb8(data, info);
        const jpeg = await output.jpeg({ quality: 85 }).toBuffer();
        return res.set('Cache-Control', 'no-store').type('image/jpeg').send(jpeg);
      }
      const { data, info, is16bit } = await readRenderPixels(pipeline);
      const { width, height, channels } = info;
      const { jpeg8 } = await renderPool.processImage(data, {
        width, height, channels, is16bit, wantTiff16: false, params: recipe,
      });
      const output = sharpFromSrgb8(jpeg8, { width, height, channels: 3 }).jpeg({ quality: publish ? 95 : 85 });
      if (!publish) {
        const jpeg = await output.toBuffer();
        return res.set('Cache-Control', 'no-store').type('image/jpeg').send(jpeg);
      }
      // Legacy photos can have their only scan in full_rel_path.
      const stored = await storePositive(photo, output, { updateFull: !!(photo.negative_rel_path || photo.original_rel_path) });
      res.json({ ok: true, stored: true, path: stored.positive_rel_path });
    } catch (error) {
      next(error);
    }
  };
}

router.post('/preview', renderPhoto({ publish: false }));
router.get('/negative-preview/:id', renderPhoto({ publish: false, negativePreview: true }));
router.post(['/render', '/export'], renderPhoto({ publish: true }));

module.exports = router;
