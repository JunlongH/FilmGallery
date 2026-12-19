const mockRun = jest.fn().mockResolvedValue({ lastID: 1, changes: 1 });
const mockHandler = jest.fn().mockResolvedValue('{"ok":true}');
const mockCompletion = jest.fn();
const mockStream = jest.fn();
jest.mock('../../utils/db-helpers', () => ({ runAsync: (...a) => mockRun(...a), getAsync: jest.fn().mockImplementation(async sql => sql.includes('ai_conversations') ? { id: 1, title: 'x' } : {}), allAsync: jest.fn().mockResolvedValue([]) }));
jest.mock('../ai-config', () => ({ getAIConfig: jest.fn().mockResolvedValue({ text_model: 'test', max_tool_calls_per_request: 4, confirm_before_write: 0 }), checkBudget: jest.fn().mockResolvedValue({ ok: true }) }));
jest.mock('../ai-context-builder', () => ({ buildSystemPrompt: jest.fn().mockResolvedValue('system') }));
jest.mock('../ai-tools', () => ({ getToolSchemas: () => [], getToolHandler: () => mockHandler, getToolType: () => 'write', getToolSecurityLevel: () => 0 }));
jest.mock('../ai-gateway', () => ({ chatCompletion: (...a) => mockCompletion(...a), chatCompletionStream: (...a) => mockStream(...a) }));
const orchestrator = require('../ai-orchestrator');

beforeEach(() => { mockRun.mockClear(); mockHandler.mockClear(); mockCompletion.mockReset(); mockStream.mockReset(); mockStream.mockImplementation(async function* () { throw new Error('stream unsupported'); }); });
test('every write awaits confirmation and final usage is counted once', async () => {
  mockCompletion.mockResolvedValueOnce({ usage: { prompt_tokens: 2, completion_tokens: 3 }, choices: [{ message: { tool_calls: [{ id: 't', function: { name: 'write', arguments: '{}' } }] } }] })
    .mockResolvedValueOnce({ usage: { prompt_tokens: 4, completion_tokens: 5 }, choices: [{ message: { content: 'done' } }] });
  const iterator = orchestrator.handleMessage({ conversationId: 1, userMessage: 'hello' });
  let result; let confirmation;
  while (!(result = await iterator.next()).done) {
    if (result.value.type === 'write_confirmation') {
      confirmation = result.value.confirmation_id;
      expect(mockHandler).not.toHaveBeenCalled();
      expect(orchestrator.resolveConfirmation(confirmation, 'confirmed')).toBe(true);
    }
  }
  expect(confirmation).toBeTruthy();
  expect(mockHandler).toHaveBeenCalledTimes(1);
  const counts = mockRun.mock.calls.filter(c => c[0].includes('monthly_tokens_used = COALESCE(monthly_tokens_used, 0) +'));
  expect(counts.map(c => c[1][0])).toEqual([5, 9]);
});
test('disconnect during confirmation rejects and never executes the write', async () => {
  mockCompletion.mockResolvedValue({ choices: [{ message: { tool_calls: [{ id: 't', function: { name: 'write', arguments: '{}' } }] } }] });
  const controller = new AbortController();
  const iterator = orchestrator.handleMessage({ conversationId: 1, userMessage: 'hello', signal: controller.signal });
  let result;
  while (!(result = await iterator.next()).done) {
    if (result.value.type === 'write_confirmation') controller.abort();
  }
  expect(mockHandler).not.toHaveBeenCalled();
});

test('real text deltas are delivered before the provider completes and usage is counted once', async () => {
  let finish; const gate = new Promise(resolve => { finish = resolve; });
  mockStream.mockImplementation(async function* () {
    yield { choices: [{ delta: { content: 'Hello' } }] };
    await gate;
    yield { choices: [{ delta: { content: ' world' } }] };
    yield { choices: [], usage: { prompt_tokens: 3, completion_tokens: 2 } };
  });
  const iterator = orchestrator.handleMessage({ conversationId: 1, userMessage: 'hello' });
  expect((await iterator.next()).value.type).toBe('conversation_id');
  expect((await iterator.next()).value.type).toBe('stream_start');
  expect((await iterator.next()).value.delta).toBe('Hello');
  finish();
  const events = []; let next;
  while (!(next = await iterator.next()).done) events.push(next.value);
  expect(events.find(e => e.type === 'text_delta').delta).toBe(' world');
  expect(mockCompletion).not.toHaveBeenCalled();
  expect(mockRun.mock.calls.filter(c => c[0].includes('monthly_tokens_used = COALESCE')).map(c => c[1][0])).toEqual([5]);
});

test('fragmented tool calls are assembled before confirmation', async () => {
  mockStream.mockImplementationOnce(async function* () {
    yield { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name: 'wr', arguments: '{"x":' } }] } }] };
    yield { choices: [{ delta: { tool_calls: [{ index: 0, function: { name: 'ite', arguments: '42}' } }] } }] };
    yield { choices: [], usage: { prompt_tokens: 1, completion_tokens: 2 } };
  }).mockImplementationOnce(async function* () {
    yield { choices: [{ delta: { content: 'Done' } }] };
  });
  const iterator = orchestrator.handleMessage({ conversationId: 1, userMessage: 'hello' });
  let next; let call;
  while (!(next = await iterator.next()).done) {
    if (next.value.type === 'tool_call') call = next.value;
    if (next.value.type === 'write_confirmation') orchestrator.resolveConfirmation(next.value.confirmation_id, 'confirmed');
  }
  expect(call.tool_name).toBe('write');
  expect(call.args).toEqual({ x: 42 });
  expect(mockHandler).toHaveBeenCalledWith({ x: 42 }, expect.anything());
  expect(mockCompletion).not.toHaveBeenCalled();
});
