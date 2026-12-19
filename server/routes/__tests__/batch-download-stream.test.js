const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const express = require('express');
const { buildApp } = require('./_helpers');

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fg-route-stream-'));
const mockPrepareDownload = jest.fn();
const mockCleanupTempFile = jest.fn(file => fs.promises.unlink(file).catch(() => {}));
jest.mock('../../db', () => ({ all: jest.fn(), get: jest.fn(), run: jest.fn() }));
jest.mock('../../services/download-service', () => ({
  batchDownload: jest.fn(),
  prepareDownload: (...args) => mockPrepareDownload(...args),
  cleanupTempFile: (...args) => mockCleanupTempFile(...args),
  getAvailableCount: jest.fn(),
  DOWNLOAD_TYPE: { POSITIVE: 'positive', NEGATIVE: 'negative', ORIGINAL: 'original' },
  NAMING_PATTERNS: { FILENAME: '{filename}' },
}));

const router = require('../batch-download');
const app = buildApp(a => a.use('/api/batch-download', router));

afterAll(() => fs.rmSync(tempRoot, { recursive: true, force: true }));

test('client disconnect destroys the file stream and removes temporary EXIF export', async () => {
  const tempFile = path.join(tempRoot, 'large-export.jpg');
  fs.writeFileSync(tempFile, Buffer.alloc(16 * 1024 * 1024, 0x2a));
  mockPrepareDownload.mockResolvedValue({ filePath: tempFile, filename: 'source.jpg', mimeType: 'image/jpeg', isTemp: true });
  const originalCreateReadStream = fs.createReadStream.bind(fs);
  let fileStream;
  const createReadStream = jest.spyOn(fs, 'createReadStream').mockImplementation((...args) => {
    fileStream = originalCreateReadStream(...args);
    return fileStream;
  });

  const server = app.listen(0, '127.0.0.1');
  try {
    const port = await new Promise(resolve => server.once('listening', () => resolve(server.address().port)));
    await new Promise((resolve, reject) => {
      const req = http.get(`http://127.0.0.1:${port}/api/batch-download/single/3?exif=true`, res => {
        res.destroy();
        resolve();
      });
      req.once('error', error => {
        if (error.code === 'ECONNRESET') resolve();
        else reject(error);
      });
    });

    await new Promise((resolve, reject) => {
      const deadline = Date.now() + 3000;
      const check = () => {
        if (fileStream?.destroyed && !fs.existsSync(tempFile)) return resolve();
        if (Date.now() >= deadline) return reject(new Error('stream/temp cleanup timed out'));
        setTimeout(check, 10);
      };
      check();
    });
    expect(fileStream.destroyed).toBe(true);
    expect(mockCleanupTempFile).toHaveBeenCalledWith(tempFile);
  } finally {
    createReadStream.mockRestore();
    await new Promise(resolve => server.close(resolve));
  }
});
