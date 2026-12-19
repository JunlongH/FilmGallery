const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Transform } = require('stream');
const { pipeline } = require('stream/promises');
const { isRenderExportPath } = require('../utils/path-security');
const { runAsync, getAsync, allAsync } = require('../utils/db-helpers');
const router = express.Router();
const types = {
  'image/jpeg': { extensions: ['.jpg', '.jpeg'], valid: b => b.length >= 3 && b[0] === 255 && b[1] === 216 && b[2] === 255 },
  'image/png': { extensions: ['.png'], valid: b => b.length >= 8 && b.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) },
  'image/tiff': { extensions: ['.tif', '.tiff'], valid: b => b.length >= 4 && ['49492a00', '4d4d002a'].includes(b.subarray(0, 4).toString('hex')) }
};
const receiptsReady = runAsync(`CREATE TABLE IF NOT EXISTS desktop_export_receipts (
  directory TEXT NOT NULL, id TEXT NOT NULL, requested TEXT NOT NULL, filename TEXT NOT NULL,
  size INTEGER NOT NULL, digest TEXT NOT NULL, token TEXT NOT NULL, state TEXT NOT NULL,
  PRIMARY KEY(directory, id), UNIQUE(directory, filename))`);
// Register a random path before creating it, then bind it to the created inode.
// Only a matching regular file may ever be deleted or published from this ledger.
const ready = (async () => {
  await receiptsReady;
  await runAsync(`CREATE TABLE IF NOT EXISTS desktop_export_temps (
    directory TEXT NOT NULL, id TEXT NOT NULL, temp TEXT PRIMARY KEY,
    dev TEXT, ino TEXT, state TEXT NOT NULL, size INTEGER, digest TEXT
  )`);
  const rows = await allAsync('SELECT * FROM desktop_export_temps');
  for (const row of rows) {
    try {
      if (!isRenderExportPath(row.directory) || await fs.promises.realpath(row.directory) !== row.directory) continue;
      const receipt = await getAsync('SELECT * FROM desktop_export_receipts WHERE directory=? AND id=?', [row.directory, row.id]);
      if (row.state === 'prepared' && receipt && receipt.state !== 'done' && receipt.size === row.size && receipt.digest === row.digest) continue;
      await discardTemp(row);
    } catch (e) { console.error('[ExportStorage] Temporary recovery failed:', e.message); }
  }
})();
ready.catch(e => console.error('[ExportStorage] Initialization failed:', e.message));
async function ownedTemp(row) {
  if (!row.dev || !row.ino || path.dirname(row.temp) !== row.directory ||
      !/^\.fg-export-[a-f0-9-]+\.tmp$/.test(path.basename(row.temp))) return false;
  try {
    const stat = await fs.promises.lstat(row.temp, { bigint: true });
    return stat.isFile() && !stat.isSymbolicLink() && String(stat.dev) === row.dev && String(stat.ino) === row.ino;
  } catch (e) { if (e.code === 'ENOENT') return false; throw e; }
}
async function discardTemp(row) {
  if (await ownedTemp(row)) await fs.promises.unlink(row.temp);
  // Retain unverifiable existing paths for later inspection rather than deleting user data.
  else if (await fs.promises.lstat(row.temp).then(() => true, e => { if (e.code === 'ENOENT') return false; throw e; })) return;
  await runAsync('DELETE FROM desktop_export_temps WHERE temp=?', [row.temp]);
}
const conflict = message => Object.assign(new Error(message), { status: 409 });
async function destination(directory, filename, id) {
  if (typeof directory !== 'string' || !isRenderExportPath(directory) || typeof filename !== 'string' || !filename ||
      filename.length > 180 || filename !== path.basename(filename) || /[\\/:*?"<>|\x00-\x1f]/.test(filename) ||
      typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(id)) throw Object.assign(new Error('Invalid destination, filename or id'), { status: 400 });
  const dir = await fs.promises.realpath(directory);
  if (!(await fs.promises.stat(dir)).isDirectory())
    throw Object.assign(new Error('Invalid destination'), { status: 400 });
  return dir;
}
async function unchanged(directory, dir) {
  if (!isRenderExportPath(directory) || await fs.promises.realpath(directory) !== dir) throw Object.assign(new Error('Destination changed'), { status: 400 });
}
async function digestFile(file) {
  const h = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) h.update(chunk);
  return h.digest('hex');
}
async function stateOf(dir, row) {
  const target = path.join(dir, row.filename);
  let stat;
  try { stat = await fs.promises.lstat(target); } catch (e) { if (e.code === 'ENOENT') return 'missing'; throw e; }
  if (!stat.isFile() || stat.isSymbolicLink()) return 'conflict';
  if (stat.size === row.size && await digestFile(target) === row.digest) return 'done';
  if (stat.size === Buffer.byteLength(row.token) && await fs.promises.readFile(target, 'utf8') === row.token) return 'reserved';
  return 'conflict';
}
const locks = new Map();
async function locked(key, fn) {
  const previous = locks.get(key) || Promise.resolve();
  let release;
  const current = new Promise(resolve => { release = resolve; });
  locks.set(key, current);
  await previous;
  try { return await fn(); } finally { release(); if (locks.get(key) === current) locks.delete(key); }
}
async function find(dir, id) { await ready; return getAsync('SELECT * FROM desktop_export_receipts WHERE directory=? AND id=?', [dir, id]); }
async function recoverPublication(directory, dir, row) {
  let state = await stateOf(dir, row);
  if (row.state === 'allocating') {
    // Identical pre-existing files are not evidence of our publication.
    if (state !== 'reserved') return false;
    await runAsync("UPDATE desktop_export_receipts SET state='reserved' WHERE directory=? AND id=?", [dir, row.id]);
    row.state = 'reserved';
  }
  if (state === 'reserved') {
    const temps = await allAsync("SELECT * FROM desktop_export_temps WHERE directory=? AND id=? AND state='prepared'", [dir, row.id]);
    for (const temp of temps) {
      if (!await ownedTemp(temp) || temp.size !== row.size || temp.digest !== row.digest) continue;
      const stat = await fs.promises.stat(temp.temp);
      if (stat.size !== row.size || await digestFile(temp.temp) !== row.digest) continue;
      await unchanged(directory, dir);
      if (await stateOf(dir, row) !== 'reserved') throw conflict('Reservation changed');
      await fs.promises.rename(temp.temp, path.join(dir, row.filename));
      await runAsync('DELETE FROM desktop_export_temps WHERE temp=?', [temp.temp]);
      state = 'done';
      break;
    }
  }
  if (state === 'conflict' || (state === 'missing' && row.state === 'done')) throw conflict('Export file has changed');
  if (state !== 'done') return false;
  await runAsync("UPDATE desktop_export_receipts SET state='done' WHERE directory=? AND id=?", [dir, row.id]);
  return true;
}
router.get('/status', async (req, res) => {
  try {
    const { directory, filename, id } = req.query;
    const dir = await destination(directory, filename, id);
    const result = await locked(`${dir}\0${id}`, async () => {
      const row = await find(dir, id);
      if (!row) return null;
      if (row.requested !== filename) throw conflict('Upload ID conflict');
      return await recoverPublication(directory, dir, row) ? row : null;
    });
    return result ? res.json({ ok: true, found: true, filePath: path.join(dir, result.filename), filename: result.filename })
      : res.json({ ok: true, found: false });
  } catch (e) { return res.status(e.status || 500).json({ ok: false, error: e.status ? e.message : 'Failed to check export' }); }
});
router.post('/', async (req, res) => {
  let temp, tempRow, handle;
  try {
    const { directory, filename, id } = req.query;
    const dir = await destination(directory, filename, id);
    const type = types[(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase()];
    if (!type || !type.extensions.includes(path.extname(filename).toLowerCase())) throw Object.assign(new Error('Invalid image type'), { status: 400 });
    await ready;
    temp = path.join(dir, `.fg-export-${crypto.randomUUID()}.tmp`);
    tempRow = { directory: dir, id, temp };
    await runAsync("INSERT INTO desktop_export_temps (directory,id,temp,state) VALUES (?,?,?,'receiving')", [dir, id, temp]);
    handle = await fs.promises.open(temp, 'wx', 0o600);
    const stat = await handle.stat({ bigint: true });
    tempRow.dev = String(stat.dev); tempRow.ino = String(stat.ino);
    await runAsync('UPDATE desktop_export_temps SET dev=?, ino=? WHERE temp=?', [tempRow.dev, tempRow.ino, temp]);
    let size = 0, header = Buffer.alloc(0);
    const hash = crypto.createHash('sha256');
    const inspect = new Transform({ transform(chunk, encoding, callback) {
      size += chunk.length;
      if (size > 1024 * 1024 * 1024) return callback(Object.assign(new Error('File too large'), { status: 413 }));
      if (header.length < 8) header = Buffer.concat([header, chunk.subarray(0, 8 - header.length)]);
      hash.update(chunk); callback(null, chunk);
    }});
    await pipeline(req, inspect, fs.createWriteStream(temp, { fd: handle.fd, autoClose: false }));
    await handle.close(); handle = null;
    if (!type.valid(header)) throw Object.assign(new Error('Invalid image content'), { status: 415 });
    const digest = hash.digest('hex');
    await runAsync("UPDATE desktop_export_temps SET state='prepared', size=?, digest=? WHERE temp=?", [size, digest, temp]);
    const result = await locked(`${dir}\0${id}`, async () => {
      await unchanged(directory, dir);
      let row = await find(dir, id);
      if (row && (row.requested !== filename || row.size !== size || row.digest !== digest)) throw conflict('Upload ID conflict');
      if (row && row.state !== 'allocating') {
        const state = await stateOf(dir, row);
        if (state === 'done') return row;
        if (state === 'conflict' || (state === 'missing' && row.state === 'done')) throw conflict('Export file has changed');
      }
      const ext = path.extname(filename), stem = filename.slice(0, -ext.length);
      for (let n = 0; n < 1000; n++) {
        if (!row) {
          const candidate = `${stem}${n ? ` (${n})` : ''}${ext}`;
          const token = `filmgallery-reservation-${crypto.randomBytes(32).toString('hex')}`;
          try {
            await runAsync('INSERT INTO desktop_export_receipts (directory,id,requested,filename,size,digest,token,state) VALUES (?,?,?,?,?,?,?,?)', [dir,id,filename,candidate,size,digest,token,'allocating']);
            row = { directory: dir, id, requested: filename, filename: candidate, size, digest, token, state: 'allocating' };
          } catch (e) { if (e.code === 'SQLITE_CONSTRAINT') continue; throw e; }
        }
        const target = path.join(dir, row.filename);
        try { await fs.promises.writeFile(target, row.token, { flag: 'wx', mode: 0o600 }); } catch (e) { if (e.code !== 'EEXIST') throw e; }
        const state = await stateOf(dir, row);
        if (state === 'done' && row.state !== 'allocating') return row;
        if (state !== 'reserved') {
          await runAsync('DELETE FROM desktop_export_receipts WHERE directory=? AND id=? AND state=?', [dir,id,row.state]);
          row = null; continue;
        }
        if (row.state === 'allocating') {
          await runAsync("UPDATE desktop_export_receipts SET state='reserved' WHERE directory=? AND id=?", [dir, id]);
        }
        const stat = await fs.promises.lstat(target, { bigint: true });
        await unchanged(directory, dir);
        const check = await fs.promises.lstat(target, { bigint: true });
        if (!check.isFile() || stat.dev !== check.dev || stat.ino !== check.ino) throw conflict('Reservation changed');
        await fs.promises.rename(temp, target);
        await runAsync('DELETE FROM desktop_export_temps WHERE temp=?', [temp]);
        temp = null;
        await runAsync("UPDATE desktop_export_receipts SET state='done' WHERE directory=? AND id=?", [dir,id]);
        return row;
      }
      throw conflict('No available filename');
    });
    return res.json({ ok: true, filePath: path.join(dir, result.filename), filename: result.filename });
  } catch (e) {
    if (!res.headersSent && !res.destroyed) return res.status(e.status || 500).json({ ok: false, error: e.status ? e.message : 'Failed to store export' });
  } finally {
    if (handle) await handle.close().catch(() => {});
    if (tempRow) await discardTemp(tempRow).catch(() => {});
  }
});
module.exports = router;
