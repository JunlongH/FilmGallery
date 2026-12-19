import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import pi from '../ai-ui-pi.js';

const frame = {
  message: '下一张', actions: [{ id: 'viewer_next', label: '下一张照片', surface: '照片查看器' }],
  active: [{ id: 'viewer_photo', label: '照片', surface: '照片查看器' }],
};
const defaultConfig = { text_model: 'local-model', api_base_url: 'http://localhost:5000/v1', api_key: 'configured-key', max_tokens: 45 };

test('only an explicit matching-origin provider credential can be used', () => {
  assert.equal(pi.supportsPi('22.18.0'), false);
  assert.equal(pi.supportsPi('22.19.0'), true);
  assert.equal(pi.resolveProvider(defaultConfig, { api_base_url: 'http://localhost:5001/v1' }), null);
  assert.equal(pi.resolveProvider(defaultConfig, { api_base_url: 'https://localhost:5000/v1' }), null);
  assert.equal(pi.resolveProvider(defaultConfig, { api_base_url: 'https://user:password@localhost/v1' }), null);
  assert.equal(pi.resolveProvider(defaultConfig, { api_base_url: 'http://localhost:5000/v2' }).apiKey, 'configured-key');
  assert.equal(pi.resolveProvider(defaultConfig, { api_base_url: 'http://localhost:5001/v1', api_key: 'own' }).apiKey, 'own');
});

const toolCall = (value, index = 0, name = 'propose_ui_action') => ({
  index, id: 'call_' + index, type: 'function',
  function: { name, arguments: typeof value === 'string' ? value : JSON.stringify(value) },
});
const valid = { action: 'viewer_next' };

test('real Pi and in-memory MCP propose one offered action per HTTP request', async t => {
  const sent = [];
  let reply;
  let notifyStarted;
  const server = createServer(async (req, res) => {
    const parts = [];
    for await (const part of req) parts.push(part);
    sent.push({ url: req.url, headers: req.headers, body: JSON.parse(Buffer.concat(parts)) });
    if (reply === 'redirect') {
      res.writeHead(307, { Location: '/must-not-follow' }).end();
      return;
    }
    if (reply === 'failure') {
      res.writeHead(503).end('private provider error');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.flushHeaders();
    if (reply === 'wait') { notifyStarted(); return; }
    const chunk = (choices, usage) => 'data: ' + JSON.stringify({ id: 'local', model: 'local-model', choices, usage }) + '\n\n';
    res.end(chunk([{ index: 0, delta: reply.delta || { role: 'assistant', tool_calls: reply.calls }, finish_reason: null }, ...(reply.extraChoices || [])]) +
      chunk([{ index: 0, delta: {}, finish_reason: reply.finish }]) +
      chunk([], reply.usage || { prompt_tokens: 7, completion_tokens: 2, total_tokens: 9 }) + 'data: [DONE]\n\n');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const config = { ...defaultConfig, api_base_url: 'http://127.0.0.1:' + server.address().port + '/v1' };
  const poisoned = {
    OPENAI_BASE_URL: 'http://127.0.0.1:1', OPENAI_API_KEY: 'ambient-sentinel',
    OPENAI_ADMIN_KEY: 'ambient-sentinel', OPENAI_ORG_ID: 'ambient-sentinel', OPENAI_PROJECT_ID: 'ambient-sentinel',
    OPENAI_CUSTOM_HEADERS: 'X-Unrelated-Secret: ambient-sentinel\nAuthorization: Bearer ambient-sentinel',
  };
  for (const [name, value] of Object.entries(poisoned)) {
    const previous = process.env[name];
    process.env[name] = value;
    t.after(() => { if (previous == null) delete process.env[name]; else process.env[name] = previous; });
  }
  const invoke = (response, signal = new AbortController().signal) => {
    reply = response;
    return pi.planUi(config, null, frame, signal);
  };
  const cases = [
    { calls: [toolCall(valid)], intent: valid, usage: { total_tokens: 9 } }, { calls: [toolCall({ action: null })], intent: { action: null } },
    { calls: [toolCall({ action: 'viewer_previous' })] }, { calls: [toolCall({ ...valid, other: true })] },
    { calls: [toolCall(valid), toolCall(valid, 1)] }, { calls: [toolCall(valid, 0, 'run_anything')] },
    { calls: [toolCall(valid)], extraChoices: [{ index: 1, delta: {}, finish_reason: 'stop' }] },
    { calls: [toolCall('{"action":"viewer_next"')] },
    { calls: [toolCall(valid)], finish: 'length' }, { calls: [toolCall(valid)], finish: null },
    { delta: { role: 'assistant', content: '{"action":"viewer_next"}' }, finish: 'stop' },
  ];
  for (const attempt of cases) {
    const result = await invoke({ finish: 'tool_calls', ...attempt });
    assert.deepEqual(result.intent, attempt.intent);
    assert.equal(result.tokens, 9);
  }
  assert.equal((await invoke('failure')).failed, true);
  assert.equal((await invoke('redirect')).failed, true);
  const controller = new AbortController();
  const started = new Promise(resolve => { notifyStarted = resolve; });
  const pending = invoke('wait', controller.signal);
  await started;
  controller.abort();
  assert.equal((await pending).intent, undefined);

  const missing = await pi.planUi({ ...config, api_key: '' }, null, frame, new AbortController().signal);
  assert.equal(missing.unavailable.code, 'PI_PROVIDER_UNCONFIGURED');
  assert.equal(sent.length, cases.length + 3);
  for (const { headers, body, url } of sent) {
    assert.equal(url, '/v1/chat/completions');
    assert.equal(headers.authorization, 'Bearer configured-key');
    assert.equal(JSON.stringify(headers).includes('ambient-sentinel'), false);
    assert.equal(JSON.stringify(body).includes('configured-key'), false);
    assert.deepEqual(body.tools.map(x => x.function.name), ['propose_ui_action']);
    assert.equal(body.tool_choice, 'required');
    assert.equal(body.max_tokens ?? body.max_completion_tokens, 45);
    assert.equal(body.stream_options.include_usage, true);
    assert.equal(body.messages.length, 2);
    const content = body.messages.find(m => m.role === 'user').content;
    const text = Array.isArray(content) ? content.map(part => part.text).join('') : content;
    assert.deepEqual(JSON.parse(text), frame);
  }
});
