const request = require('supertest');
const { buildApp } = require('./_helpers');

jest.mock('../../utils/db-helpers', () => ({ runAsync: jest.fn().mockResolvedValue({}), getAsync: jest.fn(), allAsync: jest.fn() }));
jest.mock('../../services/ai-config', () => ({
  isAIAvailable: jest.fn(), checkBudget: jest.fn(), getAIConfig: jest.fn(), bindLoadedModel: jest.requireActual('../../services/ai-config').bindLoadedModel,
}));
jest.mock('../../services/ai-ui-pi', () => ({ planUi: jest.fn() }));
jest.mock('../../services/ai-gateway', () => ({ chatCompletion: jest.fn() }));
jest.mock('../../services/ai-orchestrator', () => ({ handleMessage: jest.fn() }));
jest.mock('../../services/ai-keystore', () => ({ decryptApiKey: jest.fn(() => 'server-only-test-key'), encryptApiKey: jest.fn() }));
const { runAsync, getAsync, allAsync } = require('../../utils/db-helpers');
const { isAIAvailable, checkBudget, getAIConfig } = require('../../services/ai-config');
const { planUi } = require('../../services/ai-ui-pi');
const { chatCompletion } = require('../../services/ai-gateway');
const { handleMessage } = require('../../services/ai-orchestrator');
const router = require('../ai-chat');
const app = buildApp(a => a.use('/api/ai', router));
const input = { message: '在当前页面切到照片日历', actions: ['show_calendar'], active: ['timeline'] };
const post = data => request(app).post('/api/ai/ui-intent').send(data);
beforeEach(() => {
  jest.clearAllMocks();
  planUi.mockReset();
  isAIAvailable.mockResolvedValue(true);
  getAIConfig.mockResolvedValue({});
  checkBudget.mockResolvedValue({ ok: true });
});

afterEach(() => {
  expect(chatCompletion).not.toHaveBeenCalled();
  expect(handleMessage).not.toHaveBeenCalled();
});

test.each([{}, { engine: 'legacy' }])('new and existing gallery settings both use one Pi request with only the current frame', async config => {
  getAIConfig.mockResolvedValue(config);
  planUi.mockResolvedValueOnce({ intent: { action: 'show_calendar' }, tokens: 9 });
  const res = await post(input);
  expect(res.status).toBe(200);
  expect(res.body).toEqual({ action: 'show_calendar' });
  expect(planUi).toHaveBeenCalledTimes(1);
  expect(planUi).toHaveBeenCalledWith(config, undefined, {
    message: input.message,
    actions: [{ id: 'show_calendar', label: '切到照片日历（Life Log）', surface: '胶片日历视图' }],
    active: [{ id: 'timeline', label: '时间线（Timeline）', surface: '胶片日历视图' }],
  }, expect.any(AbortSignal));
  expect(runAsync).toHaveBeenCalledTimes(1);
  expect(runAsync).toHaveBeenCalledWith(expect.stringContaining('UPDATE ai_config SET monthly_tokens_used'), [9]);
  expect(getAsync).toHaveBeenCalledTimes(1);
  expect(getAsync).toHaveBeenCalledWith(expect.stringContaining('FROM ai_models WHERE enabled = 1 AND is_default_text = 1'));
  expect(allAsync).not.toHaveBeenCalled();
});

test('the enabled default text profile can supply its own endpoint and key when global credentials are absent', async () => {
  isAIAvailable.mockResolvedValueOnce(false);
  getAsync.mockResolvedValueOnce({ id: 4, model_id: 'fixture', api_base_url: 'https://example.invalid', api_key: 'aes:fixture' });
  planUi.mockResolvedValueOnce({ intent: { action: 'show_calendar' } });
  expect((await post(input)).body).toEqual({ action: 'show_calendar' });
  const [, profile, frame] = planUi.mock.calls[0];
  expect(profile).toMatchObject({ model_id: 'fixture', api_base_url: 'https://example.invalid', api_key: 'server-only-test-key' });
  expect(JSON.stringify(frame)).not.toContain('server-only-test-key');
});

test.each([
  { ...input, actions: ['open_settings'] }, { ...input, active: ['unknown'] },
  { ...input, html: '<html />' }, { ...input, message: ' ' }, { ...input, message: 'x'.repeat(2001) },
])('rejects malformed or off-catalog input before the model request', async data => {
  expect((await post(data)).status).toBe(400);
  expect(planUi).not.toHaveBeenCalled();
});

test('null and an empty menu produce no proposed action', async () => {
  planUi.mockResolvedValueOnce({ intent: { action: null } });
  expect((await post({ ...input, actions: [] })).body).toEqual({ action: null });
  expect((await post(input)).body).toEqual({ action: null });
  expect(planUi).toHaveBeenCalledTimes(1);
});

test.each([
  { action: 'open_favorites' }, { action: null, text: 'private model error' }, undefined,
])('rejects malformed or unoffered Pi proposals while accounting for usage', async intent => {
  planUi.mockResolvedValueOnce({ intent, tokens: 11 });
  const res = await post(input);
  expect(res.status).toBe(502);
  expect(res.body).toEqual({ error: '模型未返回有效的界面动作。' });
  expect(planUi).toHaveBeenCalledTimes(1);
  expect(runAsync).toHaveBeenCalledWith(expect.stringContaining('UPDATE ai_config SET monthly_tokens_used'), [11]);
});

test('disabled config, exhausted budget, and provider failure never fall back to chat', async () => {
  isAIAvailable.mockResolvedValueOnce(false);
  expect((await post(input)).status).toBe(503);
  checkBudget.mockResolvedValueOnce({ ok: false, reason: '超出预算。' });
  expect((await post(input)).status).toBe(429);
  expect(planUi).not.toHaveBeenCalled();
  planUi.mockRejectedValueOnce(new Error('private-provider-key'));
  const res = await post(input);
  expect(res.status).toBe(502);
  expect(res.body).toEqual({ error: '界面规划模型请求失败。' });
  expect(planUi).toHaveBeenCalledTimes(1);
});

test.each(['PI_UNAVAILABLE', 'PI_PROVIDER_UNCONFIGURED'])('returns %s without a second model request', async code => {
  planUi.mockResolvedValueOnce({ unavailable: { code, message: 'Pi 服务不可用。' } });
  const res = await post(input);
  expect(res.status).toBe(503);
  expect(res.body).toEqual({ code, error: 'Pi 服务不可用。' });
  expect(planUi).toHaveBeenCalledTimes(1);
  expect(runAsync).not.toHaveBeenCalled();
});

test('an interrupted Pi response cannot execute a seemingly valid proposal', async () => {
  planUi.mockResolvedValueOnce({ failed: true, intent: { action: 'show_calendar' } });
  const res = await post(input);
  expect(res.status).toBe(502);
  expect(res.body).toEqual({ error: '界面规划模型请求失败。' });
  expect(planUi).toHaveBeenCalledTimes(1);
});
