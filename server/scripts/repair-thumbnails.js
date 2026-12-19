'use strict';

const { constants, promises: fs } = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { randomUUID } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const sqlite3 = require('sqlite3');
const sharp = require('sharp');

const thumbnails = ['thumb_rel_path', 'positive_thumb_rel_path', 'negative_thumb_rel_path'];
const images = ['original_rel_path', 'full_rel_path', 'positive_rel_path', 'negative_rel_path'];

function relativeAsset(value) {
  if (typeof value !== 'string' || !value || value.includes('\0')) return null;
  const relative = value.replace(/\\/g, '/').replace(/^\/uploads\//, '');
  const parts = relative.split('/');
  if (parts.some(part => !part || part === '.' || part === '..' || part.includes(':'))) return null;
  if (process.platform === 'win32' && parts.some(part =>
    /[. ]$|^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(part))) return null;
  return relative;
}

async function statIfPresent(file) {
  try { return await fs.lstat(file); }
  catch (error) { if (error.code !== 'ENOENT') throw error; return null; }
}

async function checkDirectory(directory, create = false) {
  const { root } = path.parse(directory);
  let current = root;
  for (const part of path.relative(root, directory).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    let stat = await statIfPresent(current);
    if (!stat && create) {
      try { await fs.mkdir(current); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
      stat = await fs.lstat(current);
    }
    if (!stat) return false;
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Unsafe directory: ' + current);
  }
  return true;
}

async function readIndex(library) {
  const filename = path.join(library, 'film.db');
  if (!(await fs.lstat(filename)).isFile()) throw new Error('Expected a regular film.db');
  for (const suffix of ['-wal', '-journal']) {
    const stat = await statIfPresent(filename + suffix);
    if (stat && (!stat.isFile() || stat.size)) throw new Error('Use a stopped, checkpointed library');
  }
  const uri = pathToFileURL(filename);
  uri.search = '?mode=ro&immutable=1';
  const db = await new Promise((resolve, reject) => {
    const handle = new sqlite3.Database(uri.href, sqlite3.OPEN_URI | sqlite3.OPEN_READONLY,
      error => error ? reject(error) : resolve(handle));
  });
  const query = sql => new Promise((resolve, reject) => db.all(sql, (err, rows) => err ? reject(err) : resolve(rows)));
  try {
    const columns = new Set((await query('PRAGMA table_info(photos)')).map(column => column.name));
    if (!columns.has('id') || !thumbnails.some(field => columns.has(field))) throw new Error('Missing photo schema');
    const fields = ['id', 'source_type', 'is_negative_source', ...images, ...thumbnails].filter(f => columns.has(f));
    const rows = await query('SELECT ' + fields.join(', ') + ' FROM photos');
    const photos = new Map();
    const references = new Map();
    for (const row of rows) {
      photos.set(row.id, row);
      for (const field of [...images, ...thumbnails]) {
        row[field] = relativeAsset(row[field]);
        if (!row[field]) continue;
        const key = pathKey(row[field]);
        if (!references.has(key)) references.set(key, []);
        references.get(key).push({ id: row.id, field });
      }
    }
    return { photos, references };
  } finally {
    await new Promise((resolve, reject) => db.close(error => error ? reject(error) : resolve()));
  }
}

function pathKey(relative) {
  return process.platform === 'win32' ? relative.toLowerCase() : relative;
}

function allowedSources(row, field, target) {
  if (field === 'positive_thumb_rel_path' || row.source_type === 'digital' && field === 'thumb_rel_path') return ['positive_rel_path'];
  if (field === 'negative_thumb_rel_path') return ['negative_rel_path'];
  const marked = /^rolls\/([^/]+)\/thumb\/\1_[^/]+_(pos|neg)-thumb\.jpe?g$/i.exec(target);
  if (marked) return marked[2].toLowerCase() === 'pos' ?
    ['positive_thumb_rel_path', 'positive_rel_path'] : ['negative_thumb_rel_path', 'negative_rel_path'];
  if (row.positive_thumb_rel_path === target) return ['positive_rel_path'];
  if (row.negative_thumb_rel_path === target || Number(row.is_negative_source) === 1) return ['negative_thumb_rel_path', 'negative_rel_path'];
  if (row.negative_rel_path && ![0, '0'].includes(row.is_negative_source)) {
    return row.positive_rel_path || row.full_rel_path ? [] : ['negative_rel_path'];
  }
  return ['full_rel_path', 'positive_rel_path'];
}

async function render(sourcePath, sourceField, digital) {
  if (!await checkDirectory(path.dirname(sourcePath)) || !(await fs.lstat(sourcePath)).isFile()) throw new Error('Unsafe source');
  const handle = await fs.open(sourcePath, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0));
  try {
    if (!(await handle.stat()).isFile()) throw new Error('Expected a regular source');
    // Keep large scans file-backed on the NAS. The open descriptor pins the selected inode.
    const input = process.platform === 'linux' ? '/proc/self/fd/' + handle.fd : await handle.readFile();
    if (thumbnails.includes(sourceField)) {
      const buffer = Buffer.isBuffer(input) ? input : await handle.readFile();
      const jpeg = sharp(buffer, { failOn: 'warning' });
      if ((await jpeg.metadata()).format !== 'jpeg') throw new Error('Expected a JPEG thumbnail');
      await jpeg.stats();
      return buffer;
    }
    const size = digital ? { width: 400, withoutEnlargement: true } : { width: 240, height: 240 };
    const quality = digital ? 80 : sourceField === 'positive_rel_path' ? 55 : 40;
    return await sharp(input).rotate().resize({ ...size, fit: 'inside' }).jpeg({ quality }).toBuffer();
  } finally { await handle.close(); }
}

async function publish(target, data) {
  const directory = path.dirname(target);
  await checkDirectory(directory, true);
  const temporary = path.join(directory, '.filmgallery-thumb-' + randomUUID());
  const handle = await fs.open(temporary, 'wx');
  try {
    try { await handle.writeFile(data); await handle.sync(); }
    finally { await handle.close(); }
    await fs.link(temporary, target);
  } finally { await fs.unlink(temporary); }
}

async function repairIssue(issue, index, uploads, apply) {
  const row = index.photos.get(issue.photo_id);
  const source = issue.source;
  if (!source) throw new Error('No unambiguous repair source');
  if (!row || !row[issue.field] || row[issue.field] !== issue.path || !/\.jpe?g$/i.test(issue.path) ||
      !allowedSources(row, issue.field, issue.path).includes(source.field) ||
      !row[source.field] || row[source.field] !== source.path || pathKey(source.path) === pathKey(issue.path)) {
    throw new Error('Report does not match the current thumbnail and its source');
  }
  const owners = index.references.get(pathKey(issue.path));
  if (owners.some(ref => images.includes(ref.field) || ref.id !== row.id ||
      !allowedSources(row, ref.field, issue.path).some(field => row[field] === source.path))) {
    throw new Error('Thumbnail destination has conflicting references');
  }
  const target = path.join(uploads, issue.path);
  if (await checkDirectory(path.dirname(target))) {
    const stat = await statIfPresent(target);
    if (stat) {
      if (!stat.isFile() || !stat.size) throw new Error('Destination exists and requires inspection');
      return 'already_present';
    }
  }
  const bytes = await render(path.join(uploads, source.path), source.field, row.source_type === 'digital');
  if (!apply) return 'ready';
  await publish(target, bytes);
  return 'created';
}

async function repair(library, report, apply = false) {
  const uploads = path.join(path.resolve(library), 'uploads');
  if (!await checkDirectory(uploads)) throw new Error('Missing uploads directory');
  if (!Array.isArray(report?.issues)) throw new Error('Expected checker JSON with an issues array');
  const index = await readIndex(path.dirname(uploads));
  const results = [];
  for (const issue of report.issues) {
    if (issue?.status !== 'missing' || !thumbnails.includes(issue.field)) continue;
    const result = { photo_id: issue.photo_id, field: issue.field, path: issue.path };
    try { result.status = await repairIssue(issue, index, uploads, apply); }
    catch (error) { result.status = 'refused'; result.reason = error.message; }
    results.push(result);
  }
  return { ok: !results.some(r => r.status === 'refused'), apply, results };
}

async function withOfflineLock(library, action) {
  if (process.platform !== 'linux') throw new Error('Run --apply in the NAS Linux image');
  if (!await checkDirectory(path.join(library, 'uploads'))) throw new Error('Missing uploads directory');
  const file = path.join(library, '.filmgallery.lock');
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o644);
  try {
    if (!(await handle.stat()).isFile()) throw new Error('Expected a regular lock file');
    const lock = spawnSync('flock', ['--exclusive', '--nonblock', '3'], { stdio: ['ignore', 'ignore', 'pipe', handle.fd] });
    if (lock.error) throw lock.error;
    if (lock.status !== 0) throw new Error('Library is in use or cannot be locked');
    return await action();
  } finally { await handle.close(); }
}

async function main(args) {
  if (args.length < 2 || args.length > 3 || (args.length === 3 && args[2] !== '--apply')) {
    throw new Error('Usage: node scripts/repair-thumbnails.js LIBRARY REPORT.json [--apply]');
  }
  const library = path.resolve(args[0]);
  const report = JSON.parse((await fs.readFile(args[1], 'utf8')).replace(/^\uFEFF/, ''));
  const apply = args[2] === '--apply';
  const run = () => repair(library, report, apply);
  const result = apply ? await withOfflineLock(library, run) : await run();
  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) process.exitCode = 1;
}

if (require.main === module) main(process.argv.slice(2)).catch(error => {
  console.error(error.message);
  process.exitCode = 2;
});

module.exports = { repair };
