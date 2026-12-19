const path = require('path');
const filesystem = require('fs');
const fs = filesystem.promises;
const { runAsync, getAsync, allAsync, withTransaction } = require('../utils/db-helpers');
const { uploadsDir } = require('../config/paths');
const { safeUnlink, isPathConfined } = require('../utils/path-security');
const { normalizeUploadReference } = require('../utils/upload-reference');

const columns = ['filename', 'full_rel_path', 'thumb_rel_path', 'original_rel_path', 'negative_rel_path', 'positive_rel_path', 'positive_thumb_rel_path', 'negative_thumb_rel_path'];
function canonical(value) {
  const urlLike = typeof value === 'string' && (/^[a-z][a-z0-9+.-]*:\/\//i.test(value) || /^\/uploads\//i.test(value));
  const rel = urlLike ? normalizeUploadReference(value) : value;
  if (rel == null) return rel;
  if (typeof rel !== 'string' || !rel) return undefined;
  const target = path.resolve(uploadsDir, rel);
  const relative = path.relative(uploadsDir, target);
  if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) return undefined;
  const normalized = path.relative(uploadsDir, target).replace(/\\/g, '/');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}
function candidates(value, legacyFilename = false) {
  const primary = canonical(value);
  const out = primary ? [primary] : [];
  if (typeof value === 'string' && /^uploads[\\/]/i.test(value)) {
    const legacy = canonical(value.replace(/^uploads[\\/]/i, ''));
    if (legacy && !out.includes(legacy)) out.push(legacy);
  } else if (typeof value === 'string' && /^\/uploads\//i.test(value)) {
    const literal = canonical(value.slice('/uploads/'.length));
    if (literal && !out.includes(literal)) out.push(literal);
  } else if (!primary && legacyFilename && typeof value === 'string' && /^\/[^/\\]/.test(value)) {
    const legacy = canonical(value.slice(1));
    if (legacy) out.push(legacy);
  }
  return out;
}
function statIdentity(stat) {
  return JSON.stringify([stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].map(String));
}
function isMissing(error) {
  return error.code === 'ENOENT' || error.code === 'ENOTDIR';
}
async function fileStat(target) {
  try { return await fs.lstat(target, { bigint: true }); }
  catch (error) { if (isMissing(error)) return null; throw error; }
}
async function identity(target) {
  const stat = await fileStat(target);
  return stat ? statIdentity(stat) : null;
}
let ensuring;
function ensureQueue() {
  if (!ensuring) ensuring = (async () => {
    await runAsync('CREATE TABLE IF NOT EXISTS photo_file_cleanup (path TEXT PRIMARY KEY, identity TEXT)');
    const fields = await allAsync('PRAGMA table_info(photo_file_cleanup)');
    if (!fields.some(f => f.name === 'identity')) await runAsync('ALTER TABLE photo_file_cleanup ADD COLUMN identity TEXT');
  })().catch(error => { ensuring = null; throw error; });
  return ensuring;
}
const protectedFolders = ['films', 'equipment', 'cameras', 'lenses', 'flashes', 'scanners', 'film-backs'];
function createEnqueueContext() {
  let roots;
  let uploadRoot;
  return {
    uploadRoot() { if (!uploadRoot) uploadRoot = fs.realpath(uploadsDir); return uploadRoot; },
    protectedRoots() {
      if (!roots) roots = Promise.all(protectedFolders.map(async folder => {
        try { return await fs.realpath(path.join(uploadsDir, folder)); }
        catch (error) { if (isMissing(error)) return null; throw error; }
      }));
      return roots;
    },
  };
}
// Check every candidate for existence before applying ownership restrictions:
// filtering one ambiguous candidate first could delete an unrelated neighbor.
async function enqueuePath(context, value, legacyFilename = false, allowedRoot = null, expected = null) {
  // A remote URL can protect a shared file as a reference, but its path alone
  // cannot establish that the local library owns the corresponding file.
  if (typeof value !== 'string' || /^(?:[a-z][a-z0-9+.-]*:)?\/\//i.test(value)) return;
  const existing = [];
  for (const target of candidates(value, legacyFilename)) {
    const absolute = path.resolve(uploadsDir, target);
    const stat = await fileStat(absolute);
    if (stat) existing.push({ target, absolute, stat });
  }
  if (existing.length !== 1) return;
  const { target, absolute, stat } = existing[0];
  if (!stat.isFile()) return;
  if (expected && (String(stat.dev) !== expected.dev || String(stat.ino) !== expected.ino)) return;
  // realpath failures other than disappearance must abort the transaction.
  let realTarget;
  try { realTarget = await fs.realpath(absolute); }
  catch (error) { if (isMissing(error)) return; throw error; }
  const within = (root, targetPath) => {
    const relative = path.relative(root, targetPath);
    return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
  };
  if (!within(await context.uploadRoot(), realTarget)) return;
  if (allowedRoot) {
    if (!within(allowedRoot, absolute)) return;
    let realAllowed;
    try { realAllowed = await fs.realpath(allowedRoot); }
    catch (error) { if (isMissing(error)) return; throw error; }
    if (!within(realAllowed, realTarget)) return;
  }
  if (protectedFolders.includes(target.split('/')[0].toLowerCase())) return;
  const roots = await context.protectedRoots();
  if (roots.some(root => root && within(root, realTarget))) return;
  await runAsync('INSERT OR REPLACE INTO photo_file_cleanup(path, identity) VALUES (?, ?)', [target, statIdentity(stat)]);
}

async function enqueueManagedPositives(rollId, photoId, files) {
  if (!Number.isSafeInteger(rollId) || rollId <= 0 || !Number.isSafeInteger(photoId) || photoId <= 0) throw new Error('Invalid positive owner');
  const pattern = new RegExp(`^rolls/${rollId}/positive/${photoId}-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}(?:-thumb\\.jpg|\\.(?:jpg|png|tif|partial))$`, 'i');
  if (!files.every(file => file && typeof file.path === 'string' && pattern.test(file.path))) throw new Error('Invalid managed positive path');
  await ensureQueue();
  await withTransaction(async () => {
    const context = createEnqueueContext();
    for (const file of files) await enqueuePath(context, file.path, false, null, file.expected || null);
  });
}

// Caller must call ensureQueue before entering its transaction and invoke this
// function inside that transaction, before deleting the roll and photo rows.
async function enqueueRollAssets(roll, photos) {
  const context = createEnqueueContext();
  const folder = String(roll?.folderName || roll?.id || '');
  const validFolder = folder && folder !== '.' && folder !== '..' && !/[/\\]/.test(folder);
  const rollRoot = validFolder ? path.join(uploadsDir, 'rolls', folder) : null;
  const ownsDirectory = rollRoot && (await fileStat(rollRoot))?.isDirectory();
  for (const photo of photos || []) {
    const explicit = columns.slice(1).map(column => photo[column]).filter(Boolean);
    for (const value of new Set(explicit)) await enqueuePath(context, value);
    if (!explicit.length && photo.filename) {
      await enqueuePath(context, photo.filename, true);
    } else if (ownsDirectory && photo.filename && /[/\\]/.test(photo.filename)) {
      // With explicit paths, filename can also describe the import source.
      // Only retire an additional legacy filename inside the recorded roll folder.
      await enqueuePath(context, photo.filename, true, rollRoot);
    }
  }
  if (!ownsDirectory) return;
  for (const value of new Set([roll.cover_photo, roll.coverPath].filter(Boolean))) {
    await enqueuePath(context, value, false, rollRoot);
  }
}
async function deletePhoto(id) {
  await ensureQueue();
  return withTransaction(async () => {
    const row = await getAsync('SELECT * FROM photos WHERE id = ?', [id]);
    if (!row) return 0;
    const context = createEnqueueContext();
    const paths = columns.slice(1).map(c => row[c]).filter(Boolean);
    const legacyFilename = paths.length === 0;
    if (legacyFilename && row.filename) paths.push(row.filename);
    for (const value of new Set(paths)) await enqueuePath(context, value, legacyFilename);
    await runAsync('DELETE FROM photo_tags WHERE photo_id = ?', [id]);
    await runAsync('DELETE FROM album_photos WHERE photo_id = ?', [id]);
    await runAsync('UPDATE albums SET cover_photo_id = NULL WHERE cover_photo_id = ?', [id]);
    const result = await runAsync('DELETE FROM photos WHERE id = ?', [id]);
    await runAsync('DELETE FROM tags WHERE id NOT IN (SELECT DISTINCT tag_id FROM photo_tags)');
    return result.changes;
  });
}
let draining = null;
async function drainCleanup() {
  if (draining) return draining;
  draining = (async () => {
    await ensureQueue();
    await withTransaction(async () => {
      const pending = await allAsync('SELECT path, identity FROM photo_file_cleanup');
      if (!pending.length) return;
      // Reserve SQLite's writer before checking owners or touching files. A
      // second NAS process may otherwise attach a path during this read transaction.
      await runAsync('UPDATE photo_file_cleanup SET identity = identity WHERE 0');
      const photos = await allAsync(`SELECT ${columns.join(', ')} FROM photos`);
      const rolls = await allAsync('SELECT cover_photo, coverPath FROM rolls');
      const films = await allAsync('SELECT thumbPath, thumbnail_url FROM films');
      const equipment = [];
      const tables = await allAsync("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('equip_cameras','equip_lenses','equip_flashes','equip_scanners','equip_film_backs')");
      for (const { name } of tables) {
        const fields = await allAsync(`PRAGMA table_info(${name})`);
        if (fields.some(field => field.name === 'image_path')) equipment.push(...await allAsync(`SELECT image_path FROM ${name}`));
      }
      const directories = new Map();
      let unresolvedReference = false;
      const key = value => process.platform === 'win32' ? value.toLowerCase() : value;
      const directory = dir => {
        if (!directories.has(dir)) directories.set(dir, (async () => {
          try {
            const [real, entries] = await Promise.all([fs.realpath(dir), fs.readdir(dir, { withFileTypes: true })]);
            return { real, entries: new Map(entries.map(entry => [key(entry.name), entry])) };
          } catch (error) {
            if (!isMissing(error)) unresolvedReference = true;
            return null;
          }
        })());
        return directories.get(dir);
      };
      const referenceKey = async rel => {
        const full = path.resolve(uploadsDir, rel);
        const dir = await directory(path.dirname(full));
        if (!dir) return key(full);
        const entry = dir.entries.get(key(path.basename(full)));
        if (entry?.isSymbolicLink()) {
          try { return key(await fs.realpath(full)); } catch (error) {
            if (!isMissing(error)) unresolvedReference = true;
            return key(full);
          }
        }
        return key(path.join(dir.real, path.basename(full)));
      };
      const refs = new Set();
      function addReference(value, legacyFilename = false) {
        if (!value) return;
        for (const rel of candidates(value, legacyFilename)) refs.add(rel);
        // A relative value can be either an on-disk name or an encoded URL.
        if (typeof value === 'string' && !/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
          const decoded = normalizeUploadReference(value);
          if (decoded) {
            const alternative = canonical(decoded);
            if (alternative) refs.add(alternative);
          }
        }
      }
      for (const photo of photos) {
        for (const column of columns) addReference(photo[column], column === 'filename');
      }
      for (const roll of rolls) {
        addReference(roll.cover_photo);
        addReference(roll.coverPath);
      }
      for (const film of films) {
        addReference(film.thumbPath);
        addReference(film.thumbnail_url);
      }
      for (const item of equipment) addReference(item.image_path);
      const references = new Set();
      const refList = [...refs];
      for (let i = 0; i < refList.length; i += 32) {
        for (const ref of await Promise.all(refList.slice(i, i + 32).map(referenceKey))) references.add(ref);
      }
      for (const entry of pending) {
        try {
          // A later deletion of the remaining owner will enqueue it again.
          const candidateKey = await referenceKey(entry.path);
          if (unresolvedReference) continue;
          if (references.has(candidateKey)) {
            await runAsync('DELETE FROM photo_file_cleanup WHERE path = ?', [entry.path]);
            continue;
          }
          const target = path.resolve(uploadsDir, entry.path);
          const current = await identity(target);
          if (current && !isPathConfined(uploadsDir, target)) continue;
          if (!entry.identity || !current || current !== entry.identity) {
            await runAsync('DELETE FROM photo_file_cleanup WHERE path = ? AND identity IS ?', [entry.path, entry.identity]);
            continue;
          }
          const result = await safeUnlink(uploadsDir, target, { label: 'PHOTO-CLEANUP' });
          if (result.deleted) await runAsync('DELETE FROM photo_file_cleanup WHERE path = ? AND identity = ?', [entry.path, entry.identity]);
        } catch (error) {
          console.warn('[PHOTO-CLEANUP] Could not process path:', error.message);
        }
      }
    });
  })().finally(() => { draining = null; });
  return draining;
}
function startCleanup() {
  const run = () => drainCleanup().catch(err => console.error('[PHOTO-CLEANUP]', err));
  run();
  const timer = setInterval(run, 60000);
  timer.unref();
  return timer;
}
module.exports = { ensureQueue, enqueueRollAssets, enqueueManagedPositives, deletePhoto, drainCleanup, startCleanup };

