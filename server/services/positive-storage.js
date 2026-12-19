const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { pipeline } = require('node:stream/promises');
const sharp = require('sharp');
const { uploadsDir } = require('../config/paths');
const { runAsync, withTransaction } = require('../utils/db-helpers');
const { isManagedPositivePath } = require('../utils/upload-reference');
const { ensureQueue, enqueueManagedPositives } = require('./photo-file-cleanup');
const { isPathConfined, safeUnlink } = require('../utils/path-security');

async function syncPath(file, mode = 'r+') {
  const handle = await fs.promises.open(file, mode);
  try { await handle.sync(); } finally { await handle.close(); }
}

function positiveBase(rollId, photoId, allocationId) {
  if (!Number.isSafeInteger(rollId) || !Number.isSafeInteger(photoId) ||
      !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(allocationId)) throw new Error('Invalid positive allocation');
  return path.posix.join('rolls', String(rollId), 'positive', photoId + '-' + allocationId);
}

async function discardIncompletePositive(rollId, photoId, allocationId) {
  const base = positiveBase(rollId, photoId, allocationId);
  const marker = path.join(uploadsDir, base + '.owner');
  let owned;
  try { owned = JSON.parse(await fs.promises.readFile(marker, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT' || error instanceof SyntaxError) return; throw error; }
  if (!Array.isArray(owned) || owned.some(item => !item || !['.partial', '-thumb.jpg', '.jpg', '.png', '.tif'].includes(item.suffix) || typeof item.dev !== 'string' || typeof item.ino !== 'string')) return;
  await enqueueManagedPositives(rollId, photoId, owned.map(item => ({ path: base + item.suffix, expected: { dev: item.dev, ino: item.ino } })));
  await fs.promises.unlink(marker).catch(error => { if (error.code !== 'ENOENT') throw error; });
}

async function storePositive(photo, input, { source, signal, updateFull = false, allocationId = randomUUID(), onCommit } = {}) {
  const folder = path.posix.join('rolls', String(photo.roll_id), 'positive');
  const directory = path.join(uploadsDir, folder);
  if (!Number.isSafeInteger(photo.id) || !Number.isSafeInteger(photo.roll_id) || !isPathConfined(uploadsDir, directory)) {
    throw new Error('Invalid positive destination');
  }
  await fs.promises.mkdir(directory, { recursive: true });
  const base = positiveBase(photo.roll_id, photo.id, allocationId);
  const staging = path.join(uploadsDir, base + '.partial');
  const thumb = base + '-thumb.jpg';
  const marker = path.join(uploadsDir, base + '.owner');
  const previous = [photo.positive_rel_path, photo.positive_thumb_rel_path]
    .filter(file => file && path.posix.dirname(file) === folder && isManagedPositivePath(file, photo.id));
  const owned = [];
  async function reserve(rel) {
    const handle = await fs.promises.open(path.join(uploadsDir, rel), 'wx');
    try {
      const stat = await handle.stat({ bigint: true });
      owned.push({ suffix: rel.slice(base.length), dev: String(stat.dev), ino: String(stat.ino) });
    } finally { await handle.close(); }
  }
  let positive;
  let committed = false;
  let markerCreated = false;
  try {
    await reserve(base + '.partial');
    const stream = typeof input === 'string' ? fs.createReadStream(input) : input;
    await pipeline(stream, fs.createWriteStream(staging, { flags: 'r+' }), { signal });
    const metadata = await sharp(staging).metadata();
    const ext = { jpeg: 'jpg', png: 'png', tiff: 'tif' }[metadata.format];
    if (!ext) throw Object.assign(new Error('Expected a JPEG, PNG or TIFF positive'), { status: 400 });
    positive = base + '.' + ext;
    await reserve(thumb);
    await reserve(positive);
    await fs.promises.writeFile(marker, JSON.stringify(owned), { flag: 'wx' });
    markerCreated = true;
    await syncPath(marker);
    await sharp(staging).rotate().resize({ width: 240, height: 240, fit: 'inside' }).jpeg({ quality: 55 })
      .toFile(path.join(uploadsDir, thumb));
    await fs.promises.copyFile(staging, path.join(uploadsDir, positive));
    await syncPath(path.join(uploadsDir, positive));
    await syncPath(path.join(uploadsDir, thumb));
    if (process.platform !== 'win32') await syncPath(directory, 'r');
    signal?.throwIfAborted();
    if (previous.length) await ensureQueue();
    await withTransaction(async () => {
      const update = await runAsync(`UPDATE photos SET
        full_rel_path = CASE WHEN ? OR full_rel_path IS NULL OR full_rel_path = positive_rel_path THEN ? ELSE full_rel_path END,
        positive_rel_path = ?, positive_thumb_rel_path = ?, positive_source = COALESCE(?, positive_source),
        updated_at = CURRENT_TIMESTAMP
        WHERE id = ? AND roll_id = ? AND deleted_at IS NULL AND positive_rel_path IS ?`,
      [Number(updateFull), positive, positive, thumb, source || null, photo.id, photo.roll_id, photo.positive_rel_path]);
      if (update.changes !== 1) throw Object.assign(new Error('Photo changed during import. Refresh and retry.'), { status: 409 });
      if (onCommit) await onCommit(positive);
      if (previous.length) await enqueueManagedPositives(photo.roll_id, photo.id, previous.map(file => ({ path: file })));
    });
    committed = true;
  } finally {
    if (committed) {
      const item = owned.find(entry => entry.suffix === '.partial');
      try {
        const stat = await fs.promises.lstat(staging, { bigint: true });
        if (item && stat.isFile() && String(stat.dev) === item.dev && String(stat.ino) === item.ino) {
          await safeUnlink(uploadsDir, base + '.partial', { silent: true });
        }
      } catch (error) { if (error.code !== 'ENOENT') console.warn('[positive-storage] Deferred staging cleanup:', error.message); }
      if (markerCreated) await fs.promises.unlink(marker).catch(() => {});
    } else if (markerCreated) await discardIncompletePositive(photo.roll_id, photo.id, allocationId);
    else if (owned.length) await enqueueManagedPositives(photo.roll_id, photo.id,
      owned.map(item => ({ path: base + item.suffix, expected: { dev: item.dev, ino: item.ino } })));
  }
  return { positive_rel_path: positive, positive_abs_path: path.join(uploadsDir, positive), positive_thumb_rel_path: thumb };
}

module.exports = { storePositive, discardIncompletePositive };
