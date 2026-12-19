/**
 * Path Security Utilities
 *
 * Single source of truth for filesystem access control.
 *
 * Three access modes (mirrors routes/filesystem.js behavior):
 *  1. Whitelist mode (default): ALLOWED_BROWSE_PATHS lists allowed dirs
 *  2. Mounted mode: ALLOW_ALL_MOUNTED_PATHS=true allows all /mnt subdirs
 *  3. Open mode: FILESYSTEM_OPEN_MODE=true allows all paths (DANGEROUS)
 *
 * Sensitive system paths are always blocked regardless of mode.
 */

const fs = require('fs');
const path = require('path');

// Sensitive system paths — always blocked in every mode.
const BLOCKED_PATHS = [
  '/etc', '/var', '/usr', '/bin', '/sbin', '/lib', '/lib64',
  '/proc', '/sys', '/dev', '/root', '/boot', '/run',
  'C:\\Windows', 'C:\\Program Files', 'C:\\Program Files (x86)',
  'C:\\ProgramData', 'C:\\Users\\Default'
];

const isOpenMode = () => process.env.FILESYSTEM_OPEN_MODE === 'true';
const isAllMountedMode = () => process.env.ALLOW_ALL_MOUNTED_PATHS === 'true';

// Compare paths using a stable slash form. `path.normalize('/etc')` becomes
// `\\etc` on Windows, which used to let POSIX sensitive paths bypass the
// block list on the Windows home-host build.
const normalizeForBlockedPath = (value) => path.normalize(value)
  .replace(/[\\/]+/g, '/')
  .replace(/\/$/, '')
  .toLowerCase();

// Detect /mnt subdirs (Linux mounted shares)
const getMountedPaths = () => {
  const mountRoot = '/mnt';
  try {
    if (!fs.existsSync(mountRoot)) return [];
    const entries = fs.readdirSync(mountRoot, { withFileTypes: true });
    return entries.filter(e => e.isDirectory()).map(e => path.join(mountRoot, e.name));
  } catch {
    return [];
  }
};

// Resolve the list of allowed root directories based on the active mode.
const getAllowedPaths = () => {
  const uploadsRoot = process.env.UPLOADS_ROOT ||
    (process.env.DATA_ROOT ? path.join(process.env.DATA_ROOT, 'uploads') : '/app/uploads');

  const libraryRoots = process.env.SERVER_MODE === 'nas' && process.env.DATA_ROOT
    ? [path.join(process.env.DATA_ROOT, 'exports'), uploadsRoot]
    : [uploadsRoot];

  if (isOpenMode()) {
    const roots = process.platform === 'win32' ? ['C:\\', 'D:\\', 'E:\\'] : ['/'];
    return [...new Set([...libraryRoots, ...roots])];
  }

  if (isAllMountedMode()) {
    const mounted = getMountedPaths();
    return [...new Set([...libraryRoots, ...mounted])];
  }

  const envPaths = process.env.ALLOWED_BROWSE_PATHS || '';
  const configuredPaths = envPaths.split(',').map(p => p.trim()).filter(p => p.length > 0);
  const allPaths = [...new Set([...libraryRoots, ...configuredPaths])];

  return allPaths.filter(p => {
    try {
      return fs.existsSync(p) && fs.statSync(p).isDirectory();
    } catch {
      return false;
    }
  });
};

// True if the path is a sensitive system path.
const isPathBlocked = (targetPath) => {
  if (!targetPath || typeof targetPath !== 'string') return true;
  const normalized = normalizeForBlockedPath(targetPath);
  return BLOCKED_PATHS.some(blocked =>
    normalized === normalizeForBlockedPath(blocked) ||
    normalized.startsWith(normalizeForBlockedPath(blocked) + '/')
  );
};

function canonicalPath(target) {
  const missing = [];
  let current = path.resolve(target);
  for (;;) {
    try {
      fs.lstatSync(current);
      return path.join(fs.realpathSync(current), ...missing.reverse());
    } catch (error) {
      if (error.code !== 'ENOENT' || fs.lstatSync(current, { throwIfNoEntry: false })) throw error;
      const parent = path.dirname(current);
      if (parent === current) throw error;
      missing.push(path.basename(current));
      current = parent;
    }
  }
}

function isWithin(root, target) {
  const rel = path.relative(root, target);
  return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}

function isPathConfined(root, targetPath) {
  if (!root || !targetPath || typeof targetPath !== 'string') return false;
  try {
    const target = path.resolve(root, targetPath);
    return isWithin(path.resolve(root), target) && isWithin(canonicalPath(root), canonicalPath(target));
  } catch {
    return false;
  }
}

function isPathAllowed(targetPath) {
  if (typeof targetPath !== 'string' || !path.isAbsolute(targetPath) || isPathBlocked(targetPath)) return false;
  try {
    if (isPathBlocked(canonicalPath(targetPath))) return false;
    return isOpenMode() || getAllowedPaths().some(root => isPathConfined(root, targetPath));
  } catch {
    return false;
  }
}

// Keep desktop exports outside managed library files, including directory aliases.
function isRenderExportPath(target) {
  if (!isPathAllowed(target)) return false;
  const data = process.env.DATA_ROOT;
  const uploads = process.env.UPLOADS_ROOT || (data ? path.join(data, 'uploads') : '/app/uploads');
  try {
    const realTarget = canonicalPath(target);
    if (isWithin(path.resolve(uploads), path.resolve(target)) || isWithin(canonicalPath(uploads), realTarget)) return false;
    if (!data) return true;
    const exportRoot = path.join(data, 'exports');
    const realData = canonicalPath(data);
    const realExports = path.join(realData, 'exports');
    const withinData = isWithin(path.resolve(data), path.resolve(target)) || isWithin(realData, realTarget);
    return !withinData || (isWithin(realExports, realTarget) && isPathConfined(exportRoot, target));
  } catch {
    return false;
  }
}

/**
 * Safe unlink — the only sanctioned way to delete a file by DB-derived path.
 *
 * v4 review found 8+ sites in photos.js and 3 in films.js that called
 * fsPromises.unlink(path.join(uploadsDir, dbValue)) without confinement
 * checks. A corrupted DB row (e.g. positive_rel_path='../../etc/critical')
 * would let path.join escape the uploads directory. Rather than guarding
 * each site individually (whack-a-mole), this helper centralizes the
 * pattern: it always verifies confinement before unlinking, and silently
 * skips paths that fail the check (with a console.warn for visibility).
 *
 * @param {string} rootDir - confinement root (typically uploadsDir)
 * @param {string} relPath - DB-derived relative path
 * @param {object} [opts]
 * @param {boolean} [opts.silent=false] - suppress warn log on rejection
 * @param {string} [opts.label=''] - prefix for log messages (e.g. 'EXPORT-POSITIVE')
 * @returns {Promise<{deleted: boolean, reason?: string}>}
 *   - deleted=true: file was unlinked (or didn't exist — ENOENT is success)
 *   - deleted=false, reason='unconfined': path escaped rootDir, refused
 *   - deleted=false, reason=<error.message>: other unlink failure
 */
async function safeUnlink(rootDir, relPath, opts = {}) {
  const { silent = false, label = '' } = opts;
  if (!relPath || typeof relPath !== 'string') {
    return { deleted: false, reason: 'empty_path' };
  }
  if (!isPathConfined(rootDir, relPath)) {
    if (!silent) {
      console.warn(`[${label || 'safeUnlink'}] refused to delete unconfined path: ${relPath}`);
    }
    return { deleted: false, reason: 'unconfined' };
  }
  const fullPath = path.resolve(rootDir, relPath);
  try {
    await fs.promises.unlink(fullPath);
    return { deleted: true };
  } catch (e) {
    if (e.code === 'ENOENT') return { deleted: true }; // already gone — success
    if (!silent) {
      console.warn(`[${label || 'safeUnlink'}] unlink failed for ${relPath}:`, e.message);
    }
    return { deleted: false, reason: e.message };
  }
}

module.exports = {
  BLOCKED_PATHS,
  isPathBlocked,
  isPathAllowed,
  isPathConfined,
  isRenderExportPath,
  safeUnlink,
  getAllowedPaths,
  isOpenMode,
  isAllMountedMode,
};
