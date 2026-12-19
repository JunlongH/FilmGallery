#!/usr/bin/env node
// A missing folder does not establish that the roll or its assets are unused.
const fs = require('node:fs/promises');
const path = require('node:path');
const sqlite = require('sqlite3');

async function main(args) {
  const id = args.length === 2 && args[0] === '--delete-roll' && /^\d+$/.test(args[1]) ? Number(args[1]) : null;
  if (args.length && (!Number.isSafeInteger(id) || id < 1)) {
    throw new Error('Usage: node server/cleanup-rolls.js [--delete-roll ID]');
  }

  const dataRoot = process.env.DATA_ROOT || process.env.USER_DATA || __dirname;
  const dbPath = path.resolve(process.env.DB_PATH || path.join(dataRoot, 'film.db'));
  const uploads = process.env.DATA_ROOT ? path.join(dataRoot, 'uploads') : process.env.UPLOADS_ROOT || path.join(dataRoot, 'uploads');
  // OPEN_READONLY prevents a missing NAS mount from creating a new empty library.
  const db = await new Promise((resolve, reject) => {
    const connection = new sqlite.Database(dbPath, sqlite.OPEN_READONLY, err => err ? reject(err) : resolve(connection));
  });
  const all = sql => new Promise((resolve, reject) => db.all(sql, (err, rows) => err ? reject(err) : resolve(rows)));
  try {
    const columns = await all('PRAGMA table_info(rolls)');
    const hasFolderName = columns.some(column => column.name === 'folderName');
    const rolls = await all(`SELECT id, ${hasFolderName ? 'folderName' : 'NULL AS folderName'} FROM rolls ORDER BY id`);
    if (id === null) {
      const dir = path.join(uploads, 'rolls');
      const entries = await fs.readdir(dir, { withFileTypes: true });
      const disk = new Set(entries.filter(entry => entry.isDirectory() || entry.isSymbolicLink()).map(entry => entry.name));
      const folders = new Set(rolls.map(roll => roll.folderName || String(roll.id)));
      const missing = rolls.filter(roll => !disk.has(roll.folderName || String(roll.id))).map(roll => roll.id);
      console.log(JSON.stringify({ database: dbPath, rollsDirectory: dir, missingFolderRollIds: missing,
        foldersWithoutMatchingRoll: [...disk].filter(name => !folders.has(name)).sort() }, null, 2));
      return;
    }
    if (!rolls.some(roll => roll.id === id)) {
      console.log(JSON.stringify({ deleted: 0 }));
      return;
    }
  } finally {
    await new Promise((resolve, reject) => db.close(err => err ? reject(err) : resolve()));
  }

  // Use the same transactional deletion and shared-file checks as the app.
  // Refuse to follow a writable-path fallback to another database.
  if (path.resolve(require('./config/db-config').getDbPath()) !== dbPath) throw new Error('Configured write database does not match the inspected library');
  const writer = require('./db');
  try {
    console.log(JSON.stringify(await require('./services/roll-service').deleteRoll(id)));
  } finally {
    await new Promise((resolve, reject) => writer.close(err => err ? reject(err) : resolve()));
  }
}

if (require.main === module) main(process.argv.slice(2)).catch(error => {
  console.error(error.message);
  process.exitCode = 2;
});
