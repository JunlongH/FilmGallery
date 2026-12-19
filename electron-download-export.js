const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const { pipeline } = require('stream/promises');
const { getDownloadFilename } = require('./packages/shared/downloadFilename');
const { normalizeApiBase } = require('./electron-auth-scope');

const MAX_NAME_ATTEMPTS = 1000;
const LINK_UNAVAILABLE = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EXDEV']);

function safeComponent(value, fallback) {
  let result = String(value || '').replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').replace(/[. ]+$/g, '').trim();
  if (!result || result === '.' || result === '..') result = fallback;
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i.test(result)) result = `_${result}`;
  return result;
}

function outputFilename(disposition, photo, pattern, contentType) {
  const original = getDownloadFilename(disposition, photo.original_filename || photo.filename || `photo-${photo.id}`, contentType);
  const leaf = path.posix.basename(String(original).replace(/\\/g, '/'));
  const ext = path.posix.extname(leaf).replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').slice(0, 24);
  const base = safeComponent(leaf.slice(0, leaf.length - ext.length), `photo-${photo.id}`);
  const values = {
    '{filename}': base,
    '{frame}': safeComponent(photo.frame_number || photo.id, String(photo.id)),
    '{date}': safeComponent(String(photo.date_taken || photo.date || '').slice(0, 10), 'unknown'),
    '{roll}': safeComponent(photo.roll_name || 'roll', 'roll'),
  };
  const allowed = new Set(['{filename}', '{frame}_{filename}', '{date}_{frame}', '{roll}_{frame}']);
  let name = allowed.has(pattern) ? pattern : '{filename}';
  for (const [token, value] of Object.entries(values)) name = name.split(token).join(value);
  name = safeComponent(name, `photo-${photo.id}`);
  const maxBaseLength = Math.max(1, 240 - ext.length);
  return `${Array.from(name).slice(0, maxBaseLength).join('')}${ext}`;
}

function sameDirectory(left, right) {
  return path.relative(left, right) === '' && path.relative(right, left) === '';
}

async function publishUnique(tempPath, directory, desiredName, { signal } = {}) {
  const ext = path.extname(desiredName);
  const base = desiredName.slice(0, desiredName.length - ext.length);
  for (let attempt = 0; attempt < MAX_NAME_ATTEMPTS; attempt++) {
    if (signal?.aborted) throw Object.assign(new Error('The operation was aborted'), { name: 'AbortError', code: 'ABORT_ERR' });
    const name = attempt === 0 ? desiredName : `${base} (${attempt})${ext}`;
    const target = path.join(directory, name);
    try {
      await fs.promises.link(tempPath, target);
      await fs.promises.unlink(tempPath).catch(() => {});
      return target;
    } catch (err) {
      if (err.code === 'EEXIST') continue;
      if (!LINK_UNAVAILABLE.has(err.code)) throw err;
      try {
        const handle = await fs.promises.open(target, 'wx');
        const owned = await handle.stat();
        try {
          await pipeline(fs.createReadStream(tempPath), handle.createWriteStream(), { signal });
        } catch (copyError) {
          await handle.close().catch(() => {});
          const current = await fs.promises.stat(target).catch(() => null);
          if (current && current.dev === owned.dev && current.ino === owned.ino) await fs.promises.unlink(target).catch(() => {});
          throw copyError;
        }
        await handle.close().catch(() => {});
        await fs.promises.unlink(tempPath).catch(() => {});
        return target;
      } catch (copyError) {
        if (copyError.code === 'EEXIST') continue;
        throw copyError;
      }
    }
  }
  throw Object.assign(new Error('No available filename after 1000 attempts'), { code: 'EEXIST' });
}

function createDesktopDownloadExport({ getSession, getSelectedDirectories, isTrustedSender = () => true }) {
  const active = new Map();

  async function download(event, payload = {}) {
    const { downloadId, outputDir, photoId, type = 'positive', exif = false, namingPattern = '{filename}', photo = {} } = payload;
    if (!isTrustedSender(event)) return { ok: false, error: 'untrusted_sender' };
    if (typeof downloadId !== 'string' || !downloadId || !Number.isSafeInteger(Number(photoId)) || Number(photoId) <= 0) {
      return { ok: false, error: 'invalid_export_request' };
    }
    if (!['positive', 'negative', 'original'].includes(type)) return { ok: false, error: 'invalid_download_type' };
    if (active.has(downloadId)) return { ok: false, error: 'duplicate_download_id' };

    const controller = new AbortController();
    active.set(downloadId, controller);
    let tempPath = null;
    try {
      const session = getSession() || {};
      const apiBase = normalizeApiBase(session.apiBase);
      if (!apiBase || typeof session.token !== 'string' || !session.token) throw new Error('session_unavailable');

      const selected = getSelectedDirectories();
      if (!Array.isArray(selected) || selected.length === 0 || typeof outputDir !== 'string' || !outputDir) throw new Error('directory_not_selected');
      const outputReal = await fs.promises.realpath(outputDir);
      if (!selected.some(directory => sameDirectory(directory, outputReal))) throw new Error('directory_not_selected');

      const base = new URL(apiBase);
      base.pathname = `${base.pathname.replace(/\/+$/, '')}/api/batch-download/single/${Number(photoId)}`;
      base.search = new URLSearchParams({ type, exif: String(!!exif) }).toString();
      const requestModule = base.protocol === 'https:' ? https : http;
      const response = await new Promise((resolve, reject) => {
        const req = requestModule.get(base, { headers: { Authorization: `Bearer ${session.token}` }, signal: controller.signal }, resolve);
        req.once('error', reject);
      });
      if (response.statusCode !== 200) {
        response.resume();
        throw Object.assign(new Error(`HTTP ${response.statusCode}`), { status: response.statusCode });
      }

      tempPath = path.join(outputReal, `.filmgallery-download-${crypto.randomBytes(16).toString('hex')}.part`);
      await pipeline(response, fs.createWriteStream(tempPath, { flags: 'wx' }), { signal: controller.signal });

      const currentSession = getSession() || {};
      if (normalizeApiBase(currentSession.apiBase) !== apiBase || currentSession.token !== session.token) throw new Error('session_changed');
      const currentSelected = getSelectedDirectories();
      if (!Array.isArray(currentSelected) || !currentSelected.some(directory => sameDirectory(directory, outputReal))) throw new Error('directory_changed');

      const filename = outputFilename(response.headers['content-disposition'], { ...photo, id: Number(photoId) }, namingPattern, response.headers['content-type']);
      const filePath = await publishUnique(tempPath, outputReal, filename, { signal: controller.signal });
      tempPath = null;
      return { ok: true, filePath, filename: path.basename(filePath) };
    } catch (error) {
      return { ok: false, cancelled: controller.signal.aborted, error: error.message || 'download_failed' };
    } finally {
      if (tempPath) await fs.promises.unlink(tempPath).catch(() => {});
      if (active.get(downloadId) === controller) active.delete(downloadId);
    }
  }

  function cancel(downloadId) {
    const controller = active.get(downloadId);
    if (!controller) return false;
    controller.abort();
    return true;
  }

  return { download, cancel };
}

// Publish a completed render in one filesystem operation. The staging file is
// in the destination directory so rename cannot cross filesystems.
function createDesktopRenderExport({ getSession, getSelectedDirectories, isTrustedSender = () => true }) {
  const active = new Map();
  async function write(event, payload = {}) {
    const { operationId, outputDir, filename, bytes, exclusive, apiBase, authToken } = payload;
    if (!isTrustedSender(event)) return { ok: false, error: 'untrusted_sender' };
    if (typeof operationId !== 'string' || !operationId || active.has(operationId) ||
        typeof outputDir !== 'string' || !outputDir || typeof filename !== 'string' ||
        !filename || path.basename(filename) !== filename || filename === '.' || filename === '..' || !bytes) {
      return { ok: false, error: 'invalid_export_request' };
    }
    const operation = { cancelled: false };
    active.set(operationId, operation);
    let tempPath;
    try {
      const base = normalizeApiBase(apiBase);
      const check = (directory) => {
        if (operation.cancelled) throw new Error('cancelled');
        const current = getSession() || {};
        if (!base || normalizeApiBase(current.apiBase) !== base || current.token !== (authToken || null)) throw new Error('session_changed');
        if (!getSelectedDirectories().some(selected => sameDirectory(selected, directory))) throw new Error('directory_not_selected');
      };
      const directory = await fs.promises.realpath(outputDir);
      check(directory);
      tempPath = path.join(directory, `.filmgallery-render-${crypto.randomBytes(16).toString('hex')}.part`);
      await fs.promises.writeFile(tempPath, Buffer.from(bytes), { flag: 'wx' });
      // Check and publish synchronously, so an IPC session change or cancel
      // cannot interleave between the final check and the commit.
      check(directory);
      const filePath = path.join(directory, filename);
      if (exclusive) {
        fs.linkSync(tempPath, filePath);
        // Publication has committed; cleanup failure must not report a failed
        // export and invite a retry against the already-created file.
        try { fs.unlinkSync(tempPath); tempPath = null; } catch (_) {}
      } else {
        fs.renameSync(tempPath, filePath);
        tempPath = null;
      }
      return { ok: true, filePath };
    } catch (error) {
      return { ok: false, cancelled: operation.cancelled, error: error.message };
    } finally {
      if (tempPath) await fs.promises.unlink(tempPath).catch(() => {});
      if (active.get(operationId) === operation) active.delete(operationId);
    }
  }
  function cancel(operationId) {
    const operation = active.get(operationId);
    if (!operation) return false;
    operation.cancelled = true;
    return true;
  }
  return { write, cancel };
}

module.exports = { createDesktopDownloadExport, createDesktopRenderExport, outputFilename, publishUnique };




