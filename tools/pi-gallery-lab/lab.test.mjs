import assert from 'node:assert/strict';
import test from 'node:test';
import { startLab } from './lab.mjs';

async function browser(lab) {
  const home = await fetch(lab.url);
  assert.equal(home.status, 200);
  const cookie = home.headers.get('set-cookie').split(';')[0];
  return (path, body) => fetch(lab.url + path, {
    method: body ? 'POST' : 'GET',
    headers: { Cookie: cookie, 'Content-Type': 'application/json' },
    body: body && JSON.stringify(body),
  });
}

test('Pi and MCP only propose writes on the frozen selection; receipts survive reconnection and retries', async t => {
  for (const name of ['FG_LAB_MODEL', 'FG_LAB_API_KEY', 'FG_LAB_BASE_URL']) delete process.env[name];
  const lab = await startLab();
  t.after(() => lab.close());
  const request = await browser(lab);
  const other = await browser(lab);
  const turn = async (message, context = {}) => {
    const response = await request('/turn', { message, view: 'library', revision: 0, ...context });
    assert.equal(response.status, 200, await response.clone().text());
    const answer = await response.json();
    assert.equal(answer.providerMode, 'scripted');
    return answer;
  };
  const search = () => turn('找出 2025 年用 FM2 拍、还没整理进相册的照片，并打开结果。');
  const result = await search();
  assert.equal(result.uiAction.type, 'openResults');
  const ids = result.uiAction.photos.map(photo => photo.id);
  assert.deepEqual(ids, Array.from({ length: 30 }, (_, i) => i + 1));
  assert.ok(result.events.length >= 2);
  const opened = await turn('打开查询结果中的第一张照片。', { view: 'results', revision: 1, visibleIds: ids.slice(5) });
  assert.equal(opened.uiAction.photo.id, 6);
  const add = (selectedIds, photoId) => turn('把刚才选中的照片加进「旅行」相册。', {
    selectedIds, photoId, visibleIds: ids, view: 'photo', revision: 3,
  });
  const wrongSession = await other('/turn', { message: '加入相册', view: 'photo', photoId: 1, selectedIds: [1], revision: 1 });
  assert.equal(wrongSession.status, 400);
  const first = (await add(ids, 7)).proposal;
  assert.deepEqual(first.ids, ids);
  assert.equal((await other('/approve', { operationId: first.operationId })).status, 404);
  const op = { operationId: first.operationId };
  const receipt = id => request('/receipt?id=' + encodeURIComponent(id)).then(r => r.json());
  assert.equal((await receipt(first.operationId)).status, 'pending');
  assert.equal((await (await request('/reject', op)).json()).status, 'rejected');
  assert.equal((await (await request('/approve', op)).json()).status, 'rejected');
  assert.equal((await search()).uiAction.photos.length, 30);
  const all = (await add(ids, 7)).proposal;
  const subset = (await add([3], 9)).proposal;
  const committed = await (await request('/approve', { operationId: subset.operationId })).json();
  assert.deepEqual(committed.items, [{ photoId: 3, status: 'added' }]);
  const target = { operationId: all.operationId };
  await request('/approve', target);
  const recovered = await receipt(all.operationId);
  assert.deepEqual(recovered.items.map(item => item.photoId), ids);
  assert.equal(recovered.items.filter(item => item.status === 'added').length, 29);
  assert.deepEqual(recovered.items.filter(item => item.status === 'already_present'), [{ photoId: 3, status: 'already_present' }]);
  assert.deepEqual(await (await request('/approve', target)).json(), recovered);
  assert.deepEqual(await (await request('/reject', target)).json(), recovered);
  assert.equal((await search()).uiAction.photos.length, 0);
  const otherLibrary = await startLab();
  t.after(() => otherLibrary.close());
  const separate = await browser(otherLibrary);
  assert.equal((await separate('/approve', target)).status, 404);
});
