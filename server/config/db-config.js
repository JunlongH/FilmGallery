const path = require('path');
const fs = require('fs');
const os = require('os');
const { randomUUID } = require('crypto');
const { getServerMode, SERVER_MODES } = require('../../packages/shared/serverCapabilities');

function isUsableEnvValue(v) {
  if (!v || typeof v !== 'string') return false;
  const s = v.trim();
  if (!s) return false;
  if (s.toLowerCase() === 'undefined' || s.toLowerCase() === 'null') return false;
  return true;
}

function canWriteToDir(dir) {
  try {
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const testFile = path.join(dir, '.write-test-' + randomUUID());
    fs.writeFileSync(testFile, '', { flag: 'wx' });
    fs.unlinkSync(testFile);
    return true;
  } catch (_) {
    return false;
  }
}

function getDbPath() {
  let dbPath;

  // Highest priority: explicit DB_PATH (scripts / power users)
  if (isUsableEnvValue(process.env.DB_PATH)) {
    dbPath = process.env.DB_PATH.trim();
  } else if (isUsableEnvValue(process.env.DATA_ROOT)) {
    // Highest priority: custom data root
    dbPath = path.join(process.env.DATA_ROOT.trim(), 'film.db');
    const dir = path.dirname(dbPath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  } else if (isUsableEnvValue(process.env.USER_DATA)) {
    // prefer electron userData folder if provided via env
    dbPath = path.join(process.env.USER_DATA.trim(), 'film.db');
    // ensure folder exists
    const dir = path.dirname(dbPath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  } else {
    // Fallback: try server-local first, but only if writable
    dbPath = path.join(__dirname, '../film.db');
  }

  const dir = path.dirname(dbPath);
  const explicitStorage = isUsableEnvValue(process.env.DB_PATH) || isUsableEnvValue(process.env.DATA_ROOT);
  const requireConfiguredPath = getServerMode() === SERVER_MODES.NAS && explicitStorage;
  if (canWriteToDir(dir)) {
    if (requireConfiguredPath) {
      const existing = fs.statSync(dbPath, { throwIfNoEntry: false });
      if (existing) {
        if (!existing.isFile()) throw new Error(`Configured database is not a file: ${dbPath}`);
        fs.accessSync(dbPath, fs.constants.R_OK | fs.constants.W_OK);
      }
    }
    return dbPath;
  }
  if (requireConfiguredPath) {
    throw new Error(`Configured database directory is not writable: ${dir}`);
  }

  try {
    const homeDir = path.join(os.homedir(), '.filmgallery');
    dbPath = path.join(homeDir, 'film.db');
    if (!fs.existsSync(homeDir)) fs.mkdirSync(homeDir, { recursive: true });
    console.log('[DB-CONFIG] Resolved path not writable, falling back to:', dbPath);
  } catch (_) {}

  return dbPath;
}

module.exports = {
  getDbPath
};
