const mockGet = jest.fn();
const mockAll = jest.fn();
const mockRun = jest.fn();
const mockEncrypt = jest.fn();
jest.mock('../../utils/db-helpers', () => ({ getAsync: (...a) => mockGet(...a), allAsync: (...a) => mockAll(...a), runAsync: (...a) => mockRun(...a), withTransaction: fn => fn() }));
jest.mock('../ai-keystore', () => ({ encryptApiKey: (...a) => mockEncrypt(...a), decryptApiKey: key => key }));
const config = require('../ai-config');
const inheritedEndpoint = process.env.AI_API_BASE_URL;
const inheritedKey = process.env.AI_API_KEY;
beforeEach(() => {
  delete process.env.AI_API_BASE_URL;
  delete process.env.AI_API_KEY;
  jest.clearAllMocks();
  mockRun.mockResolvedValue({ changes: 1 });
  mockEncrypt.mockImplementation(s => 'aes:' + s);
});
afterEach(() => {
  if (inheritedEndpoint == null) delete process.env.AI_API_BASE_URL; else process.env.AI_API_BASE_URL = inheritedEndpoint;
  if (inheritedKey == null) delete process.env.AI_API_KEY; else process.env.AI_API_KEY = inheritedKey;
});
test('startup migrates all plaintext keys once and leaves encrypted values unchanged', async () => {
  mockGet.mockResolvedValue({ api_key: 'old-global' });
  mockAll.mockResolvedValue([{ id: 1, api_key: 'old-model' }, { id: 2, api_key: 'enc:previous' }, { id: 3, api_key: 'aes:previous' }]);
  expect(await config.migrateLegacyKeys()).toBe(2);
  expect(mockRun.mock.calls.map(c => c[1])).toEqual([['aes:old-global', 1, 'old-global'], ['aes:old-model', 1, 'old-model']]);
  mockRun.mockClear();
  mockGet.mockResolvedValue({ api_key: 'aes:old-global' });
  mockAll.mockResolvedValue([{ id: 1, api_key: 'aes:old-model' }]);
  expect(await config.migrateLegacyKeys()).toBe(0);
  expect(mockRun).not.toHaveBeenCalled();
});
test('failure preserves legacy values and exposes failure until migration succeeds', async () => {
  mockGet.mockResolvedValue({ api_key: 'old-global' }); mockAll.mockResolvedValue([]);
  mockEncrypt.mockImplementation(() => { throw new Error('key unavailable'); });
  await expect(config.migrateLegacyKeys()).rejects.toThrow('key unavailable');
  expect(mockRun).not.toHaveBeenCalled();
  expect(config.getKeyMigrationError()).toBeTruthy();
  mockEncrypt.mockImplementation(s => 'aes:' + s);
  await config.migrateLegacyKeys();
  expect(config.getKeyMigrationError()).toBeNull();
});
test('old disabled confirmation flag is reported as mandatory', async () => {
  mockGet.mockResolvedValue({ confirm_before_write: 0 });
  expect((await config.getAIConfig()).confirm_before_write).toBe(1);
  await config.updateAIConfig({ confirm_before_write: 0 });
  expect(mockRun).not.toHaveBeenCalled();
});

test('a NAS origin override cannot carry global or implicit profile credentials to a new endpoint', async () => {
  const { resolveProvider } = require('../ai-ui-pi');
  const oldUrl = process.env.AI_API_BASE_URL, oldKey = process.env.AI_API_KEY;
  mockGet.mockResolvedValue({ api_base_url: 'https://store.test/v1', api_key: 'aes:stored' });
  const profile = { api_key: 'profile-key', model_id: 'model' };
  try {
    delete process.env.AI_API_KEY;
    process.env.AI_API_BASE_URL = 'https://store.test/v2';
    expect((await config.getAIConfig()).api_key).toBe('aes:stored');
    expect(config.bindLoadedModel({ ...profile, stored_global_base: 'https://store.test/v1' }).api_base_url).toBe('https://store.test/v2');
    process.env.AI_API_BASE_URL = 'https://nas.test/v1';
    const changed = await config.getAIConfig();
    expect(changed.api_key).toBeNull();
    expect(config.bindLoadedModel({ ...profile, stored_global_base: 'https://store.test/v1' }).api_key).toBeNull();
    expect(resolveProvider(changed, profile)).toBeNull();
    expect(resolveProvider(changed, { ...profile, api_base_url: 'https://store.test/v1' }).apiKey).toBe('profile-key');
    process.env.AI_API_KEY = 'deployment-key';
    expect(resolveProvider(await config.getAIConfig(), profile).apiKey).toBe('deployment-key');
  } finally {
    if (oldKey == null) delete process.env.AI_API_KEY; else process.env.AI_API_KEY = oldKey;
    if (oldUrl == null) delete process.env.AI_API_BASE_URL; else process.env.AI_API_BASE_URL = oldUrl;
  }
});

test('changing the global origin clears its old key and keeps implicit model credentials on their previous endpoint', async () => {
  mockGet.mockResolvedValue({ api_base_url: 'https://old.test/v1' });
  await config.updateAIConfig({ api_base_url: 'https://new.test/v1' });
  expect(mockRun.mock.calls[0]).toEqual([expect.stringContaining('UPDATE ai_models SET api_base_url'), ['https://old.test/v1']]);
  expect(mockRun.mock.calls[1]).toEqual([expect.stringContaining('api_base_url = ?, api_key = ?'), ['https://new.test/v1', null, expect.any(String)]]);
  mockRun.mockClear();
  await config.updateAIConfig({ api_base_url: 'https://old.test/v2' });
  expect(mockRun.mock.calls).toEqual([[expect.not.stringContaining('api_key'), ['https://old.test/v2', expect.any(String)]]]);
  mockRun.mockClear();
  await config.updateAIConfig({ api_base_url: 'https://new.test/v1', api_key: 'new' });
  expect(mockRun.mock.calls[1][1][1]).toBe('aes:new');
});

test('setting a model endpoint writes the destination/key pair atomically, allowing a later replacement key', async () => {
  mockGet.mockResolvedValue({ api_base_url: 'https://old.test/v1' });
  const old = { api_base_url: 'https://old.test/v1', api_key: 'aes:old' };
  expect(await config.bindModelCredentials(old, { api_base_url: 'https://new.test' })).toEqual({ base: 'https://new.test', key: null });
  expect(await config.bindModelCredentials(old, { api_base_url: 'https://old.test/v2' })).toEqual({ base: 'https://old.test/v2', key: 'aes:old' });
  expect(await config.bindModelCredentials(old, { api_base_url: 'https://new.test', api_key: 'fresh' })).toEqual({ base: 'https://new.test', key: 'aes:fresh' });
  expect(await config.bindModelCredentials({}, { api_key: 'fresh' })).toEqual({ base: 'https://old.test/v1', key: 'aes:fresh' });
});
