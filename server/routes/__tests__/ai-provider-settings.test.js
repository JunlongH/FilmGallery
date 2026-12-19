const request = require('supertest');
const { buildApp } = require('./_helpers');
jest.mock('../../db', () => require('../../utils/db-coordinator').coordinateDatabase(new (require('sqlite3').Database)(':memory:')));
jest.mock('../../services/ai-keystore', () => ({
  encryptApiKey: key => 'aes:' + key, decryptApiKey: key => key.replace(/^aes:/, ''),
}));
jest.mock('../../services/ai-orchestrator', () => ({}));
const router = require('../ai-chat');
const { getAsync, runAsync } = require('../../utils/db-helpers');
const app = buildApp(a => a.use('/api/ai', router));
const putConfig = body => request(app).put('/api/ai/config').send(body);
const originalEnv = { base: process.env.AI_API_BASE_URL, key: process.env.AI_API_KEY };

beforeAll(async () => {
  await runAsync("CREATE TABLE ai_config (id INTEGER PRIMARY KEY, api_base_url TEXT, api_key TEXT, updated_at TEXT, engine TEXT DEFAULT 'legacy')");
  await runAsync(`CREATE TABLE ai_models (id INTEGER PRIMARY KEY, name TEXT, model_id TEXT, provider TEXT, capabilities TEXT,
    api_base_url TEXT, api_key TEXT, enabled INTEGER, is_default_text INTEGER, is_default_vision INTEGER, sort_order INTEGER,
    created_at TEXT, updated_at TEXT)`);
});
beforeEach(async () => {
  delete process.env.AI_API_BASE_URL;
  delete process.env.AI_API_KEY;
  await runAsync('DELETE FROM ai_models');
  await runAsync("INSERT OR REPLACE INTO ai_config(id,api_base_url,api_key) VALUES(1,'https://old.test/v1','aes:old-key')");
});
afterAll(async () => {
  if (originalEnv.base == null) delete process.env.AI_API_BASE_URL; else process.env.AI_API_BASE_URL = originalEnv.base;
  if (originalEnv.key == null) delete process.env.AI_API_KEY; else process.env.AI_API_KEY = originalEnv.key;
  await new Promise((resolve, reject) => require('../../db').close(err => err ? reject(err) : resolve()));
});

test('a retired planner setting is hidden and cannot be set by an older client', async () => {
  const result = await request(app).get('/api/ai/config').expect(200);
  expect(result.body).not.toHaveProperty('engine');
  const response = await putConfig({ engine: 'legacy', api_base_url: 'https://new.test' });
  expect(response.status).toBe(400);
  expect(response.body.error).toContain('Pi');
  expect((await getAsync('SELECT api_base_url FROM ai_config')).api_base_url).toBe('https://old.test/v1');
});

test('concurrent global changes preserve each credential origin and reject the stale writer', async () => {
  await runAsync("INSERT INTO ai_models(id,api_key) VALUES(4,'aes:old-model-key')");
  const changes = ['left', 'right'].map(label => ({
    expected_api_base_url: 'https://old.test/v1', api_base_url: 'https://' + label + '.test/v1', api_key: label,
  }));
  const results = await Promise.all(changes.map(putConfig));
  expect(results.map(r => r.status).sort()).toEqual([200, 409]);
  expect(results.find(r => r.status === 409).body.code).toBe('CONFIG_ENDPOINT_CHANGED');
  const winner = changes[results.findIndex(r => r.status === 200)];
  expect(await getAsync('SELECT api_base_url,api_key FROM ai_config')).toEqual({ api_base_url: winner.api_base_url, api_key: 'aes:' + winner.api_key });
  expect(await getAsync('SELECT api_base_url,api_key FROM ai_models')).toEqual({ api_base_url: 'https://old.test/v1', api_key: 'aes:old-model-key' });
  expect((await putConfig({ expected_api_base_url: winner.api_base_url, api_base_url: 'https://third.test' })).status).toBe(200);
  expect((await getAsync('SELECT api_key FROM ai_config')).api_key).toBeNull();
});

test('a deployment key without a pinned endpoint rejects origin changes while permitting path changes', async () => {
  process.env.AI_API_KEY = 'deployment-key';
  const blocked = await putConfig({ api_base_url: 'https://new.test' });
  expect(blocked.status).toBe(400);
  expect(blocked.body.code).toBe('ENV_KEY_ORIGIN_LOCKED');
  expect((await getAsync('SELECT api_base_url FROM ai_config')).api_base_url).toBe('https://old.test/v1');
  expect((await putConfig({ api_base_url: 'https://old.test/v2' })).status).toBe(200);
  process.env.AI_API_BASE_URL = 'https://env.test/v1';
  expect((await putConfig({ expected_api_base_url: 'https://old.test/v2', api_key: 'must-not-persist' })).status).toBe(409);
  const ambiguous = await putConfig({ api_key: 'must-not-persist' });
  expect(ambiguous.status).toBe(400);
  expect(ambiguous.body.error).toContain('api_base_url');
  expect((await getAsync('SELECT api_key FROM ai_config')).api_key).toBe('aes:old-key');
});

test('profile create, path edit, origin edit, and new key write update a single scoped credential', async () => {
  const added = await request(app).post('/api/ai/models/configured').send({ name: 'local', model_id: 'model', api_key: 'private' });
  expect(added.status).toBe(200);
  expect(added.body.api_key).toBeUndefined();
  expect(added.body.api_base_url).toBe('https://old.test/v1');
  const edit = body => request(app).put('/api/ai/models/configured/' + added.body.id).send(body);
  expect((await edit({ api_base_url: 'https://old.test/v2' })).body.api_key_set).toBe(true);
  expect((await edit({ api_base_url: 'https://new.test/v1' })).body.api_key_set).toBe(false);
  expect((await edit({ api_key: 'replacement' })).body.api_key_set).toBe(true);
  expect(await getAsync('SELECT api_base_url,api_key FROM ai_models')).toEqual({ api_base_url: 'https://new.test/v1', api_key: 'aes:replacement' });
});
