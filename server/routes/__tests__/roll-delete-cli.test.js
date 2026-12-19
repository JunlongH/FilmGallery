const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');
const execFile = promisify(require('node:child_process').execFile);

test('maintenance CLI reports custom and unmatched folders and deletes only the named roll', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fg-roll-maintenance-'));
  const dbPath = path.join(root, 'film.db');
  const previous = { DATA_ROOT: process.env.DATA_ROOT, DB_PATH: process.env.DB_PATH, SERVER_MODE: process.env.SERVER_MODE };
  Object.assign(process.env, { DATA_ROOT: root, DB_PATH: dbPath, SERVER_MODE: 'nas' });
  const db = require('../../db');
  const { runAsync, allAsync, getAsync } = require('../../utils/db-helpers');
  const script = path.join(__dirname, '../../cleanup-rolls.js');
  const cli = (...args) => execFile(process.execPath, [script, ...args], { env: process.env, timeout: 20000 });
  try {
    await require('../../utils/run-all-migrations').runAllMigrations();
    const history = require('../../services/export-history-service');
    await runAsync("INSERT INTO rolls (id, title, folderName) VALUES (1, 'named', 'scans'), (2, 'empty', '2')");
    await history.recordJob({ jobId: 'old-export', jobType: 'render', rollId: 1, totalPhotos: 1 });
    await runAsync("INSERT INTO photos(id, roll_id, filename, original_rel_path) VALUES (11, 1, 'scan.raw', 'rolls/scans/scan.raw')");
    const rolls = path.join(root, 'uploads', 'rolls');
    await fs.mkdir(path.join(rolls, 'scans'));
    await fs.mkdir(path.join(rolls, 'manual-backup'));
    const unknown = path.join(rolls, 'manual-backup', 'original.raw');
    const original = path.join(rolls, 'scans', 'scan.raw');
    await fs.writeFile(unknown, 'manual file');
    await fs.writeFile(original, 'owned');

    const report = JSON.parse((await cli()).stdout);
    expect(report).toMatchObject({ missingFolderRollIds: [2], foldersWithoutMatchingRoll: ['manual-backup'] });
    await expect(cli('--delete-roll', '1.5')).rejects.toMatchObject({ code: 2 });
    expect(await allAsync('SELECT id FROM rolls ORDER BY id')).toEqual([{ id: 1 }, { id: 2 }]);
    expect(await fs.readFile(original, 'utf8')).toBe('owned');

    expect((await cli('--delete-roll', '1')).stdout).toContain('{"deleted":1}');
    expect((await cli('--delete-roll', '1')).stdout).toContain('{"deleted":0}');
    expect(await allAsync('SELECT id FROM rolls')).toEqual([{ id: 2 }]);
    expect(await getAsync("SELECT roll_id FROM export_history WHERE job_id='old-export'")).toEqual({ roll_id: null });
    expect(await fs.readFile(unknown, 'utf8')).toBe('manual file');
    await expect(fs.stat(original)).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    await require('../../utils/prepared-statements').finalizeAll();
    await new Promise((resolve, reject) => db.close(error => error ? reject(error) : resolve()));
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await fs.rm(root, { recursive: true, force: true, maxRetries: 4 });
  }
});
