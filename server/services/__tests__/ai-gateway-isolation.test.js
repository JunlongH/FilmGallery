const mockCreate = jest.fn();
const mockClients = [];
jest.mock('openai', () => ({ OpenAI: jest.fn().mockImplementation(options => {
  mockClients.push(options);
  return { chat: { completions: { create: mockCreate } } };
}) }));
jest.mock('../ai-config', () => ({ getAIConfig: jest.fn().mockResolvedValue({ api_base_url: 'https://default', api_key: 'default', text_model: 'model', temperature: 0, max_tokens: 10 }) }));
const gateway = require('../ai-gateway');

test('concurrent calls use only their own model credentials and abort signal', async () => {
  mockCreate.mockResolvedValue({ choices: [] });
  const signal = new AbortController().signal;
  await Promise.all([
    gateway.chatCompletion({ messages: [], override: { api_base_url: 'https://a', api_key: 'key-a' }, signal }),
    gateway.chatCompletion({ messages: [], override: { api_base_url: 'https://b', api_key: 'key-b' } }),
  ]);
  expect(mockClients.map(c => [c.baseURL, c.apiKey])).toEqual([['https://a', 'key-a'], ['https://b', 'key-b']]);
  expect(mockCreate.mock.calls[0][1]).toEqual({ signal });
});

test('a different model origin never receives the global credential', async () => {
  mockClients.length = 0;
  await gateway.chatCompletion({ messages: [], override: { api_base_url: 'https://other' } });
  expect(mockClients[0].apiKey).toBe('no-key');
});

test('a deployment override cannot redirect an implicit profile credential in legacy chat', async () => {
  mockClients.length = 0;
  require('../ai-config').getAIConfig.mockResolvedValueOnce({ api_base_url: 'https://new', api_key: 'nas-key', defaultProviderOriginChanged: true });
  await gateway.chatCompletion({ messages: [], override: { api_key: 'previous-profile' } });
  expect(mockClients[0]).toMatchObject({ baseURL: 'https://new', apiKey: 'nas-key' });
});
