const mockPersistedJobs = new Map();
const express = require('express');
const request = require('supertest');

jest.mock('../../db', () => ({ all: jest.fn() }));
jest.mock('../../services/batch-job-store', () => ({ save: jest.fn(async (kind, job) => mockPersistedJobs.set(`${kind}:${job.id}`, JSON.parse(JSON.stringify(job)))), checkpoint: jest.fn(async (kind, job) => mockPersistedJobs.set(`${kind}:${job.id}`, JSON.parse(JSON.stringify(job)))), load: jest.fn(), get: jest.fn(async (kind, id) => mockPersistedJobs.get(`${kind}:${id}`)), remove: jest.fn().mockResolvedValue() }));
jest.mock('../../services/export-history-service', () => ({ recordJob: jest.fn(), completeJob: jest.fn().mockResolvedValue(), failJob: jest.fn() }));
jest.mock('../../services/render-service', () => ({ renderToLibrary: jest.fn().mockResolvedValue({ path: 'output' }), renderToDirectory: jest.fn(), getPresetParams: jest.fn(), mergeParams: jest.fn() }));

const store = require('../../services/batch-job-store');
const render = require('../../services/render-service');

test('recovery marks an interrupted item uncertain and continues without rerendering it', async () => {
  store.load.mockResolvedValue([{ id: 'recover', type: 'library', photos: [{ id: 1 }, { id: 2 }, { id: 3 }], params: {}, status: 'processing', total: 3, completed: 1, failed: 0, processing: 2, current: { photoId: 2 }, results: [{ photoId: 1, success: true }], failedItems: [] }]);
  const router = require('../batch-render');
  await router.recoverJobs();
  await new Promise(resolve => setImmediate(resolve));
  const app = express();
  app.use(router);
  const result = await request(app).get('/recover/progress');
  expect(render.renderToLibrary).toHaveBeenCalledTimes(1);
  expect(render.renderToLibrary).toHaveBeenCalledWith(3, {});
  expect(result.body).toMatchObject({ status: 'partial', completed: 2, failed: 1, failedItems: [{ photoId: 2 }] });
  expect(store.save).toHaveBeenCalledWith('render', expect.objectContaining({ status: 'partial' }));
});
