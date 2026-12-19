const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { getDbPath } = require('../db-config');

let root;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'filmgallery-db-test-'));
  jest.replaceProperty(process, 'env', { ...process.env, DATA_ROOT: root, SERVER_MODE: 'nas' });
  delete process.env.DB_PATH;
  delete process.env.DB_ONEDRIVE_WRITE_THROUGH;
  process.env.DB_WRITE_THROUGH = '0';
  jest.spyOn(os, 'homedir').mockReturnValue(root);
});

afterEach(() => {
  jest.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

test.each(['DB_PATH', 'DATA_ROOT'])('NAS fails when %s points to an unusable directory', (setting) => {
  const blocked = path.join(root, 'file-instead-of-directory');
  fs.writeFileSync(blocked, '');
  process.env[setting] = setting === 'DB_PATH' ? path.join(blocked, 'film.db') : blocked;
  expect(() => getDbPath()).toThrow(/not writable/);
  expect(fs.existsSync(path.join(root, '.filmgallery'))).toBe(false);
});

test('NAS rejects a directory at the expected database filename', () => {
  fs.mkdirSync(path.join(root, 'film.db'));
  expect(() => getDbPath()).toThrow(/not a file/);
});

test('standalone retains the desktop fallback', () => {
  process.env.SERVER_MODE = 'standalone';
  const blocked = path.join(root, 'file-instead-of-directory');
  fs.writeFileSync(blocked, '');
  process.env.DB_PATH = path.join(blocked, 'film.db');
  expect(getDbPath()).toBe(path.join(root, '.filmgallery', 'film.db'));
});

test('startup recovers a committed WAL transaction when the main file is old', async () => {
  const dbPath = path.join(root, 'film.db');
  execFileSync(process.execPath, ['-e', `
    const db = new (require('sqlite3').Database)(process.argv[1]);
    db.exec(
      'PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; ' +
      'CREATE TABLE recovery_probe (id INTEGER); PRAGMA wal_checkpoint(TRUNCATE); ' +
      'INSERT INTO recovery_probe VALUES (42);',
      err => { if (err) throw err; process.exit(0); }
    );
  `, dbPath], { cwd: path.join(__dirname, '../..') });
  expect(fs.statSync(dbPath + '-wal').size).toBeGreaterThan(0);
  const old = new Date(Date.now() - 120_000);
  fs.utimesSync(dbPath, old, old);
  const db = require('../../db');
  try {
    const row = await new Promise((resolve, reject) => {
      db.get('SELECT id FROM recovery_probe', (err, result) => err ? reject(err) : resolve(result));
    });
    expect(row).toEqual({ id: 42 });
  } finally {
    await new Promise((resolve, reject) => db.close(err => err ? reject(err) : resolve()));
  }
});
