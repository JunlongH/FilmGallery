/**
 * Unified Migration Runner
 *
 * Single source of truth for schema evolution. Wraps the three systematic
 * migrations (schema/equipment/film-struct) — the orphan scripts in
 * server/migrations/ are fully consolidated into schema-migration.js and
 * kept only as historical reference (no callers).
 *
 * Idempotency contract: every registered migration must be safe to re-run
 * (CREATE ... IF NOT EXISTS, ALTER TABLE ADD COLUMN with error-as-result).
 * The _migrations table in migration-tracker adds a higher-level skip layer.
 *
 * @module server/utils/run-all-migrations
 */

const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');
const { MigrationRunner, hasMigrationRun } = require('./migration-tracker');
const { runAsync, allAsync, withTransaction } = require('./db-helpers');
const { getDbPath } = require('../config/db-config');

const BACKUP_RETENTION = 3;

const REGISTERED_MIGRATIONS = [
  '20240101_core_schema',
  '20241001_equipment_tables',
  '20241101_film_structure',
  '20260701_digital_mode',
  '20260726_relax_photos_roll_id',
  '20260726_normalize_photo_path_separators',
  '20260726_digital_rating_like_only',
  '20260807_photos_fileinfo_columns',
  '20260807_digital_date_wallclock',
  '20260807_photo_datetime_split',
  '20261124_photo_capture_metadata',
  '20261124_film_develop_currency',
  '20261129_photos_notes',
  '20261205_album_operations',
];

function archiveSnapshot(snapshot, dbPath) {
  const dataDir = path.dirname(dbPath);
  const prefix = path.basename(dbPath) + '.backup-';
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const archived = path.join(dataDir, prefix + stamp + '-' + randomUUID());
  fs.renameSync(snapshot, archived);
  const backups = fs.readdirSync(dataDir)
    .filter(f => f.startsWith(prefix) && /^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z(?:-[\da-f-]{36})?$/.test(f.slice(prefix.length)))
    .sort().reverse();
  for (const old of backups.slice(BACKUP_RETENTION)) {
    try { fs.unlinkSync(path.join(dataDir, old)); } catch { /* retry on a later rotation */ }
  }
  console.log('[MIGRATIONS] Archived database snapshot:', archived);
}

async function backupDatabaseIfNeeded() {
  const nas = (process.env.SERVER_MODE || '').toLowerCase() === 'nas';
  const dbPath = getDbPath();
  const retained = dbPath + '.pre-migration';
  if (nas) {
    const existing = fs.lstatSync(retained, { throwIfNoEntry: false });
    if (existing) {
      if (!existing.isFile() || existing.size === 0) throw new Error('Invalid migration snapshot: ' + retained);
      return retained;
    }
  }
  const pending = [];
  for (const name of REGISTERED_MIGRATIONS) {
    if (!(await hasMigrationRun(name))) pending.push(name);
  }
  if (pending.length === 0) {
    console.log('[MIGRATIONS] All migrations already applied — skipping backup.');
    return;
  }

  const pendingPath = path.join(path.dirname(dbPath), `.${path.basename(dbPath)}.snapshot-${randomUUID()}.tmp`);

  try {
    await runAsync('VACUUM INTO ?', [pendingPath]);
    if (nas) {
      const fd = fs.openSync(pendingPath, 'r+');
      try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      // Publish once; an existing snapshot remains intact across retries.
      fs.linkSync(pendingPath, retained);
      if (process.platform === 'linux') {
        const directory = fs.openSync(path.dirname(retained), 'r');
        try { fs.fsyncSync(directory); } finally { fs.closeSync(directory); }
      }
      return retained;
    }
    archiveSnapshot(pendingPath, dbPath);
  } catch (e) {
    if (nas) throw e;
    if (e.code !== 'ENOENT') {
      console.warn(`[MIGRATIONS] Backup skipped: ${e.message}`);
    }
  } finally {
    try { fs.unlinkSync(pendingPath); } catch { /* snapshot already published or never created */ }
  }
}

/**
 * Run all registered migrations with tracking.
 *
 * Order matters: schema first (creates tables/columns/indexes), then
 * equipment + film-struct (which assume base schema exists).
 *
 * @returns {Promise<{total: number, executed: number, skipped: number, failed: number}>}
 */
async function runAllMigrations() {
  console.log('[MIGRATIONS] Starting unified migration runner...');
  const retained = await backupDatabaseIfNeeded();

  const runner = new MigrationRunner();

  // 1. Core schema: tables, columns, indexes, data fixes, backfills.
  runner.add('20240101_core_schema', async () => {
    const { runSchemaMigration } = require('./schema-migration');
    await runSchemaMigration();
  });

  // 2. Equipment tables (cameras, lenses, flashes, film formats, scanners).
  runner.add('20241001_equipment_tables', async () => {
    const { runEquipmentMigration } = require('./equipment-migration');
    await runEquipmentMigration();
  });

  // 3. Film structure metadata (brand, format, process).
  runner.add('20241101_film_structure', async () => {
    const { runFilmStructMigration } = require('./film-struct-migration');
    await runFilmStructMigration();
  });

  // 4. Digital mode: digital photo album tables, columns, indexes, backfill.
  //    Non-destructive — all existing photos get source_type='film'.
  runner.add('20260701_digital_mode', async () => {
    const { runDigitalModeMigration } = require('./digital-mode-migration');
    await runDigitalModeMigration();
  });

  // 5. Relax photos.roll_id NOT NULL (old DBs) so digital photos
  //    (roll_id IS NULL) can be inserted. Table rebuild, idempotent.
  runner.add('20260726_relax_photos_roll_id', async () => {
    const { runRelaxPhotosRollId } = require('./relax-photos-rollid-migration');
    await runRelaxPhotosRollId();
  });

  // 6. Normalize legacy Windows backslash path separators in photos rel-path
  //    columns. Idempotent string REPLACE.
  runner.add('20260726_normalize_photo_path_separators', async () => {
    const { runNormalizePhotoPathSeparators } = require('./normalize-photo-path-separators-migration');
    await runNormalizePhotoPathSeparators();
  });

  // 7. Digital mode dropped the 1-5 star rating; rating is now like-only
  //    (0/1). Collapse any legacy 2-5 digital ratings to 1 (liked).
  runner.add('20260726_digital_rating_like_only', async () => {
    await runAsync(
      `UPDATE photos SET rating = 1 WHERE source_type = 'digital' AND IFNULL(CAST(rating AS INTEGER), 0) > 1`,
    );
  });

  // 8. Repair: photos.width/height/file_size were added to the digital-mode
  //    migration after some DBs had already recorded it as successful, so
  //    those DBs never got the columns and digital import fails.
  runner.add('20260807_photos_fileinfo_columns', async () => {
    const { runPhotosFileinfoColumns } = require('./photos-fileinfo-columns-migration');
    await runPhotosFileinfoColumns();
  });

  // 9. Repair: digital photos imported before this fix stored date_taken as
  //    UTC ISO instead of camera wall clock. Convert to local wall clock
  //    "YYYY-MM-DD HH:MM:SS" via strftime 'localtime'. Only rows from
  //    August 2026 onwards are touched. Idempotent: converted values no
  //    longer match the `date_taken LIKE '%Z'` filter.
  runner.add('20260807_digital_date_wallclock', async () => {
    const { runDigitalDateWallclock } = require('./photos-digital-date-wallclock-migration');
    await runDigitalDateWallclock();
  });

  runner.add('20260807_photo_datetime_split', async () => {
    const { runPhotoDatetimeSplit } = require('./photos-datetime-split-migration');
    await runPhotoDatetimeSplit();
  });

  runner.add('20261124_photo_capture_metadata', () => withTransaction(async () => {
    const columns = {
      copyright: 'TEXT',
      flash_state: 'INTEGER',
      capture_offset: 'TEXT',
      capture_subseconds: 'TEXT',
      source_artist: 'TEXT',
      camera_unknown: 'INTEGER NOT NULL DEFAULT 0',
      lens_unknown: 'INTEGER NOT NULL DEFAULT 0',
      photographer_unknown: 'INTEGER NOT NULL DEFAULT 0',
    };
    const present = new Set((await allAsync('PRAGMA table_info(photos)')).map(row => row.name));
    for (const [name, type] of Object.entries(columns)) {
      if (!present.has(name)) await runAsync(`ALTER TABLE photos ADD COLUMN ${name} ${type}`);
    }
  }));

  runner.add('20261124_film_develop_currency', async () => {
    const columns = await allAsync('PRAGMA table_info(film_items)');
    if (!columns.some(row => row.name === 'develop_currency')) {
      await runAsync('ALTER TABLE film_items ADD COLUMN develop_currency TEXT');
    }
  });

  runner.add('20261129_photos_notes', () => withTransaction(async () => {
    const columns = await allAsync('PRAGMA table_info(photos)');
    if (!columns.some(row => row.name.toLowerCase() === 'notes')) {
      await runAsync('ALTER TABLE photos ADD COLUMN notes TEXT');
    }
  }));

  runner.add('20261205_album_operations', () => withTransaction(require('../services/album-operations').createOperationTables));

  const results = await runner.runAll();
  if (retained && results.failed === 0) archiveSnapshot(retained, getDbPath());
  console.log('[MIGRATIONS] Unified migration complete:', results);
  return results;
}

/**
 * Check migration status without running.
 * @returns {Promise<Object>}
 */
async function getMigrationStatus() {
  const { getExecutedMigrations } = require('./migration-tracker');
  const executed = await getExecutedMigrations();
  return {
    executed,
    summary: {
      total: REGISTERED_MIGRATIONS.length,
      executed: executed.filter(m => m.success).length,
      failed: executed.filter(m => !m.success).length,
    },
  };
}

module.exports = {
  runAllMigrations,
  getMigrationStatus,
  backupDatabaseIfNeeded,
};
