const { createHash } = require('node:crypto');
const router = require('express').Router();
const operations = require('../services/album-operations');

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const validUuid = value => typeof value === 'string' && uuid.test(value);
const positiveId = value => Number.isSafeInteger(value) && value > 0;

router.use((req, res, next) => {
  if (!req.auth?.token) return res.status(401).json({ error: '请先登录图库。' });
  res.locals.operationOwner = createHash('sha256').update(req.auth.token).digest('hex');
  next();
});
router.get('/', async (req, res, next) => {
  try { res.json(await operations.recent(res.locals.operationOwner)); } catch (error) { next(error); }
});
router.post('/', async (req, res, next) => {
  const { operationId, libraryId, albumId, photoIds } = req.body || {};
  if (!validUuid(operationId) || !validUuid(libraryId) || !positiveId(albumId) || !Array.isArray(photoIds) ||
      !photoIds.length || !photoIds.every(positiveId) || new Set(photoIds).size !== photoIds.length) {
    return res.status(400).json({ error: '操作编号、选区或相册无效。' });
  }
  try { res.json(await operations.prepare(res.locals.operationOwner, { operationId, libraryId, albumId, photoIds })); }
  catch (error) { next(error); }
});
router.get('/:library/:id', async (req, res, next) => {
  try { res.json(await operations.readReceipt(res.locals.operationOwner, req.params.library, req.params.id)); }
  catch (error) { next(error); }
});
router.post('/:library/:id/:decision(confirm|cancel)', async (req, res, next) => {
  if (Object.keys(req.body || {}).length) return res.status(400).json({ error: '确认或取消只能引用已冻结的操作。' });
  try { res.json(await operations.decide(res.locals.operationOwner, req.params.library, req.params.id, req.params.decision === 'confirm')); }
  catch (error) { next(error); }
});

module.exports = router;
