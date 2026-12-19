const mockPersistedJobs = new Map();
const express = require('express');
const request = require('supertest');

jest.mock('../../services/batch-job-store', () => ({ save: jest.fn(async (kind, job) => mockPersistedJobs.set(`${kind}:${job.id}`, JSON.parse(JSON.stringify(job)))), checkpoint: jest.fn(async (kind, job) => mockPersistedJobs.set(`${kind}:${job.id}`, JSON.parse(JSON.stringify(job)))), load: jest.fn().mockResolvedValue([]), get: jest.fn(async (kind, id) => mockPersistedJobs.get(`${kind}:${id}`)), remove: jest.fn().mockResolvedValue() }));
jest.mock('../../db', () => ({ all: jest.fn() }));
jest.mock('../../services/export-history-service', () => ({ recordJob: jest.fn(), completeJob: jest.fn().mockResolvedValue(), failJob: jest.fn() }));
jest.mock('../../services/render-service', () => ({ renderToLibrary: jest.fn(), renderToDirectory: jest.fn(), getPresetParams: jest.fn(), mergeParams: jest.fn() }));
jest.mock('../../services/download-service', () => ({ batchDownload: jest.fn(), prepareDownload: jest.fn(), cleanupTempFile: jest.fn(), getAvailableCount: jest.fn(), DOWNLOAD_TYPE: {}, NAMING_PATTERNS: { FILENAME: '{filename}' } }));
jest.mock('../../utils/path-security', () => ({ isPathAllowed: jest.fn(() => false) }));

const db = require('../../db');
const allowed = require('../../utils/path-security').isPathAllowed;
const download = require('../../services/download-service');
const app = express();
app.use(express.json());
app.use('/api/batch-download', require('../batch-download'));
app.use('/api/batch-render', require('../batch-render'));

test.each(['/api/batch-download', '/api/batch-render/download'])('%s rejects an unapproved server destination', async route => {
  const response = await request(app).post(route).send({ rollId: 1, outputDir: '/outside' });
  expect(response.status).toBe(403);
  expect(db.all).not.toHaveBeenCalled();
});

test('selected download is confined to its roll and passes cancellation to the worker', async () => {
  allowed.mockReturnValue(true);
  db.all.mockImplementation((sql, params, callback) => callback(null, [{ id: 11 }]));
  download.getAvailableCount.mockResolvedValue({ available: 1 });
  let finish;
  download.batchDownload.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  const created = await request(app).post('/api/batch-download').send({ rollId: 4, scope: 'selected', photoIds: [11, 99], outputDir: '/allowed' });
  expect(created.status).toBe(200);
  expect(db.all.mock.calls[0][1]).toEqual([4, 11, 99]);
  const options = download.batchDownload.mock.calls[0][3];
  expect(options.shouldCancel()).toBe(false);
  await request(app).post(`/api/batch-download/${created.body.jobId}/cancel`).expect(200);
  expect(options.shouldCancel()).toBe(true);
  finish({ success: 0, failed: 0, skipped: 0, files: [], errors: [] });
  await new Promise(resolve => setImmediate(resolve));
  const progress = await request(app).get(`/api/batch-download/${created.body.jobId}/progress`);
  expect(progress.body.status).toBe('cancelled');
});
test('partial download preserves failure and skipped details and enables exclusive retry', async () => {
  allowed.mockReturnValue(true);
  db.all.mockImplementation((sql, params, callback) => callback(null, [{ id: 11 }, { id: 12 }]));
  download.getAvailableCount.mockResolvedValue({ available: 1 });
  download.batchDownload.mockResolvedValue({ success: 0, failed: 1, skipped: 1, files: [], errors: [{ photoId: 11, error: 'write failed' }, { photoId: 12, skipped: true, error: 'missing' }] });
  const created = await request(app).post('/api/batch-download').send({ rollId: 4, scope: 'selected', photoIds: [11, 12], outputDir: '/allowed', exclusive: true });
  expect(download.batchDownload.mock.lastCall[3].exclusive).toBe(true);
  await new Promise(resolve => setImmediate(resolve));
  const progress = await request(app).get(`/api/batch-download/${created.body.jobId}/progress`);
  expect(progress.body).toMatchObject({ status: 'partial', failed: 1, skipped: 1, errors: [{ photoId: 11, error: 'write failed' }, { photoId: 12, skipped: true, error: 'missing' }] });
});
