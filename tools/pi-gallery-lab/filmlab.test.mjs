import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { proposeFilmLabRecipes } from './agent.mjs';

const requestId = 'private-request-id';
const neutral = { meanRgb: [32.5, 61.5, 75], temp: 0, tint: 0 };
const credentials = ['FG_LAB_BASE_URL', 'FG_LAB_MODEL', 'FG_LAB_API_KEY'];

test('offline Pi returns two effective comparisons for neutral and edge baselines', async () => {
  for (const key of credentials) delete process.env[key];
  for (const value of [0, 99.75, 100, -100]) {
    const summary = { ...neutral, temp: value, tint: value };
    const result = await proposeFilmLabRecipes({ requestId, summary });
    assert.equal(result.providerMode, 'scripted');
    assert.equal(result.requestId, requestId);
    const [warmth, magenta] = result.recipes;
    assert.equal(result.recipes.length, 2);
    assert.equal(warmth.deltaTint, 0);
    assert.equal(magenta.deltaTemp, 0);
    assert.ok(value > 95 ? warmth.deltaTemp < 0 && magenta.deltaTint < 0 : warmth.deltaTemp > 0 && magenta.deltaTint > 0);
    assert.ok(Math.abs(warmth.deltaTemp) <= 30 && Math.abs(magenta.deltaTint) <= 30);
  }
  await assert.rejects(proposeFilmLabRecipes({ requestId, summary: { ...neutral, meanRgb: [0, 256, 0] } }), /RGB/);
  await assert.rejects(proposeFilmLabRecipes({ requestId, summary: { ...neutral, temp: 101 } }), /色温/);
  await assert.rejects(proposeFilmLabRecipes({ requestId, summary: { ...neutral, filename: 'private.jpg' } }), /RGB/);
  await assert.rejects(proposeFilmLabRecipes({ requestId, summary: neutral, signal: AbortSignal.abort() }), { name: 'AbortError' });
});

test('live Pi sends only the preview summary, exposes a single MCP tool, and rejects invalid model proposals', async t => {
  const photoSummary = { ...neutral, temp: 90, tint: 100 };
  const recipe = (deltaTemp, deltaTint) => ({ label: '对照', reason: '比较预览变化', deltaTemp, deltaTint });
  const valid = [recipe(4, 0), recipe(0, -6)];
  const attempts = [valid, [recipe(20, 0), recipe(30, 0)], [recipe(0, 5), recipe(2, -3)], [recipe(31, 0), recipe(0, -5)], null];
  const observed = [];
  const server = createServer(async (req, res) => {
    const buffers = [];
    for await (const chunk of req) buffers.push(chunk);
    const body = JSON.parse(Buffer.concat(buffers));
    const recipes = attempts[observed.length];
    observed.push({ authorization: req.headers.authorization, body });
    const delta = recipes ? { role: 'assistant', tool_calls: [{ index: 0, id: 'one', type: 'function',
      function: { name: 'propose_white_balance_pair', arguments: JSON.stringify({ recipes }) } }] }
      : { role: 'assistant', content: 'no proposal' };
    const chunk = (delta, finish_reason) => JSON.stringify({ id: 'test', model: 'fake-local',
      object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason }] });
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end('data: ' + chunk(delta, null) + '\n\ndata: ' + chunk({}, recipes ? 'tool_calls' : 'stop') + '\n\ndata: [DONE]\n\n');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  process.env.FG_LAB_BASE_URL = 'http://127.0.0.1:' + server.address().port + '/v1';
  process.env.FG_LAB_MODEL = 'fake-local';
  process.env.FG_LAB_API_KEY = 'test-only';
  t.after(() => { for (const key of credentials) delete process.env[key]; });
  const invoke = () => proposeFilmLabRecipes({ requestId, summary: photoSummary });
  assert.deepEqual(await invoke(), { requestId, recipes: valid, providerMode: 'live' });
  for (let index = 1; index < attempts.length; index++) await assert.rejects(invoke(), /未通过工具提交/);
  assert.equal(observed.length, attempts.length);
  for (const { authorization, body } of observed) {
    assert.equal(authorization, 'Bearer test-only');
    assert.equal(JSON.stringify(body).includes(requestId), false);
    const content = body.messages.find(row => row.role === 'user').content;
    const text = Array.isArray(content) ? content.map(part => part.text).join('') : content;
    assert.deepEqual(JSON.parse(text), photoSummary);
    assert.deepEqual(body.tools.map(tool => tool.function.name), ['propose_white_balance_pair']);
  }
});
