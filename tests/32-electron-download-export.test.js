const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { Readable } = require('stream');
const { createDesktopDownloadExport, publishUnique } = require('../electron-download-export');

let root;
let selected;
let server;
let base;
let requests;
let disposition;

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'fg-stream-export-'));
  const selectedPath = path.join(root, 'selected');
  fs.mkdirSync(selectedPath);
  selected = await fs.promises.realpath(selectedPath);
  requests = [];
  disposition = 'attachment; filename="DSC%20one.jpg"';
  server = http.createServer((req, res) => {
    requests.push({ url: req.url, authorization: req.headers.authorization });
    res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Disposition': disposition });
    let remaining = 20;
    const timer = setInterval(() => {
      if (res.destroyed) { clearInterval(timer); return; }
      if (remaining-- > 0) res.write(Buffer.alloc(64 * 1024, remaining));
      else { clearInterval(timer); res.end(); }
    }, 5);
    res.on('close', () => clearInterval(timer));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  fs.rmSync(root, { recursive: true, force: true });
});

function makeService(overrides = {}) {
  return createDesktopDownloadExport({
    getSession: () => ({ apiBase: base, token: 'session-token' }),
    getSelectedDirectories: () => [selected],
    ...overrides,
  });
}

const payload = (downloadId, outputDir = selected) => ({
  downloadId, outputDir, photoId: 7, type: 'positive', exif: false,
  namingPattern: '{filename}', photo: { id: 7, filename: 'fallback.png' },
});

test('prefers the RFC 5987 Unicode filename of the rendered file', async () => {
  disposition = 'attachment; filename="??.jpg"; filename*=UTF-8' + "''" + encodeURIComponent('胶片 甲.jpg');
  const result = await makeService().download({}, { ...payload('unicode-name'), photo: { id: 7, filename: '原始.ARW' } });
  expect(result).toMatchObject({ ok: true, filename: '胶片 甲.jpg' });
  expect(fs.existsSync(result.filePath)).toBe(true);
});

test('streams to a temporary file, publishes without overwriting, and uses the selected directory', async () => {
  fs.writeFileSync(path.join(selected, 'DSC one.jpg'), 'keep-existing');
  const service = makeService();
  const result = await service.download({}, payload('stream-test'));

  expect(result).toMatchObject({ ok: true, filename: 'DSC one (1).jpg' });
  expect(fs.readFileSync(path.join(selected, 'DSC one.jpg'), 'utf8')).toBe('keep-existing');
  expect(fs.statSync(result.filePath).size).toBe(20 * 64 * 1024);
  expect(requests).toEqual([{ url: '/api/batch-download/single/7?type=positive&exif=false', authorization: 'Bearer session-token' }]);
  expect(fs.readdirSync(selected).some(name => name.endsWith('.part'))).toBe(false);
});

test('cancelling a streamed response removes its staging file and never publishes a partial result', async () => {
  const service = makeService();
  const operation = service.download({}, payload('cancel-test'));
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(service.cancel('cancel-test')).toBe(true);
  const result = await operation;

  expect(result.cancelled).toBe(true);
  expect(fs.readdirSync(selected)).toEqual([]);
});

test('rejects a directory that was not selected in the main process before making a request', async () => {
  const service = makeService();
  const other = path.join(root, 'other');
  fs.mkdirSync(other);
  const result = await service.download({}, payload('wrong-directory', other));

  expect(result).toMatchObject({ ok: false, error: 'directory_not_selected' });
  expect(requests).toHaveLength(0);
  expect(fs.readdirSync(other)).toEqual([]);
});

test('retains multiple native directory selections in the same session', async () => {
  const secondPath = path.join(root, 'second-selected');
  fs.mkdirSync(secondPath);
  const second = await fs.promises.realpath(secondPath);
  const service = makeService({ getSelectedDirectories: () => [selected, second] });
  const firstResult = await service.download({}, payload('first-dir', selected));
  const secondResult = await service.download({}, payload('second-dir', second));

  expect(firstResult.ok).toBe(true);
  expect(secondResult.ok).toBe(true);
  expect(fs.existsSync(firstResult.filePath)).toBe(true);
  expect(fs.existsSync(secondResult.filePath)).toBe(true);
});

test('uses an exclusive reserved-file fallback when the selected filesystem does not support hard links', async () => {
  fs.writeFileSync(path.join(selected, 'DSC one.jpg'), 'keep-existing');
  const link = jest.spyOn(fs.promises, 'link').mockRejectedValue(Object.assign(new Error('hard links unavailable'), { code: 'EPERM' }));
  try {
    const result = await makeService().download({}, payload('fallback-test'));
    expect(result).toMatchObject({ ok: true, filename: 'DSC one (1).jpg' });
    expect(fs.readFileSync(path.join(selected, 'DSC one.jpg'), 'utf8')).toBe('keep-existing');
    expect(fs.statSync(result.filePath).size).toBe(20 * 64 * 1024);
    expect(fs.readdirSync(selected).some(name => name.endsWith('.part'))).toBe(false);
  } finally {
    link.mockRestore();
  }
});

test('cancellation during the no-hardlink fallback removes only its reserved partial output', async () => {
  const tempPath = path.join(selected, 'staged.part');
  fs.writeFileSync(tempPath, 'staged');
  const link = jest.spyOn(fs.promises, 'link').mockRejectedValue(Object.assign(new Error('unsupported'), { code: 'ENOTSUP' }));
  const source = new Readable({ read() {} });
  const createReadStream = jest.spyOn(fs, 'createReadStream').mockReturnValue(source);
  const controller = new AbortController();
  const timer = setInterval(() => source.push(Buffer.alloc(32 * 1024)), 5);
  source.on('close', () => clearInterval(timer));
  const publishing = publishUnique(tempPath, selected, 'cancelled.jpg', { signal: controller.signal });
  setTimeout(() => controller.abort(), 25);

  try {
    await expect(publishing).rejects.toMatchObject({ name: 'AbortError' });
    expect(fs.existsSync(path.join(selected, 'cancelled.jpg'))).toBe(false);
    expect(fs.existsSync(tempPath)).toBe(true);
  } finally {
    clearInterval(timer);
    await source.destroy();
    fs.unlinkSync(tempPath);
    link.mockRestore();
    createReadStream.mockRestore();
  }
});
