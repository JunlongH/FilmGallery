import test from 'node:test';
import assert from 'node:assert/strict';
import { createAgentUi } from '../client/src/components/AIPanel/agentUi.mjs';
import { unfiledCameraFilter } from '../client/src/lib/unfiledCameraFilter.mjs';

test('unfiled search binds the year and camera from the original instruction, including the local year boundary', () => {
  const cameras = ['FM2', 'FM20', 'X-2025', 'Test, Camera'].map(value => ({ value }));
  const jan1 = new Date(2027, 0, 1);
  assert.deepEqual(unfiledCameraFilter('去年用FM20拍且未入册', cameras, jan1), { camera: 'FM20', year: '2026' });
  assert.deepEqual(unfiledCameraFilter('2024年 Test, Camera 没整理进相册', cameras, jan1), { camera: 'Test, Camera', year: '2024' });
  for (const input of ['去年 某台相机 未入册', '去年 FM200 未入册', 'FM2 今年和去年 未入册', '去年 FM2 和 FM20 未入册',
    'X-2025 未入册', '去年 FM2', '去年 FM2 拍的、不在旅行相册里的照片', '去年 FM2 拍的未入册照片，只要收藏的']) {
    assert.ok(unfiledCameraFilter(input, cameras, jan1).notice);
  }
});

test('only catalog state and live registered controls enter the snapshot', () => {
  const ui = createAgentUi();
  let clicked = 0;
  const spec = {
    active: 'life_log', actions: { show_timeline: () => clicked++ }, password: 'private',
  };
  ui.register('calendar', spec);
  const snapshot = ui.getSnapshot();
  assert.deepEqual(snapshot.surfaces[0].actions.map(a => a.id), ['show_timeline']);
  assert.equal(JSON.stringify(snapshot).includes('private'), false);
  assert.throws(() => ui.register('calendar', { ...spec, active: 'private' }));
  for (const id of ['delete_photo', 'show_calendar', 'open_overview', '__proto__', 'constructor']) {
    assert.throws(() => ui.execute(snapshot.revision, id));
  }
  assert.throws(() => ui.register('calendar', { ...spec, actions: { open_overview: () => {} } }));
  ui.execute(snapshot.revision, 'show_timeline');
  assert.throws(() => ui.execute(snapshot.revision, 'show_timeline'));
  assert.equal(clicked, 1);
});

test('an old reply cannot reach a replacement, even if the same view returns', () => {
  const ui = createAgentUi();
  const actions = { open_calendar: () => assert.fail('stale callback') };
  const removeOld = ui.register('navigation', { active: 'film_overview', actions });
  const revision = ui.getSnapshot().revision;
  const removeNew = ui.register('navigation', { active: 'digital_overview', actions });
  removeOld();
  assert.equal(ui.getSnapshot().surfaces[0].active, 'digital_overview');
  removeNew();
  ui.register('navigation', { active: 'film_overview', actions });
  assert.throws(() => ui.execute(revision, 'open_calendar'));
});

test('library and session changes expire pending commands; modals block even before the observer runs', () => {
  const ui = createAgentUi();
  const browser = new EventTarget();
  let modal = null, notify;
  browser.document = { body: {}, querySelectorAll: () => modal ? [modal] : [] };
  browser.MutationObserver = class {
    constructor(fn) { notify = fn; }
    observe() {}
    takeRecords() { return []; }
    disconnect() {}
  };
  const dispose = ui.bindWindow(browser);
  ui.register('calendar', { active: 'timeline', actions: { show_calendar: () => assert.fail('blocked') } });
  for (const name of ['fg-server-changing', 'fg-auth-token-changed', 'popstate']) {
    const revision = ui.getSnapshot().revision;
    browser.dispatchEvent(new Event(name));
    assert.throws(() => ui.execute(revision, 'show_calendar'));
  }
  const beforeDialog = ui.getSnapshot().revision;
  modal = {};
  assert.throws(() => ui.execute(beforeDialog, 'show_calendar'));
  notify([{ type: 'attributes', attributeName: 'role', oldValue: null, target: { matches: () => true } }]);
  assert.deepEqual(ui.getSnapshot().surfaces, []);
  modal = null;
  notify([{ type: 'attributes', attributeName: 'role', oldValue: 'dialog', target: { matches: () => false } }]);
  assert.throws(() => ui.execute(beforeDialog, 'show_calendar'));
  const beforeTransient = ui.getSnapshot().revision;
  notify([{ type: 'attributes', attributeName: 'role', oldValue: 'dialog', target: { matches: () => false } }]);
  assert.throws(() => ui.execute(beforeTransient, 'show_calendar'));
  dispose();
});

test('only the owning foreground surface can act; sibling and unregistered dialogs fail closed', () => {
  const ui = createAgentUi();
  const browser = new EventTarget();
  let layers = [], pending = [], clicks = 0;
  browser.document = { body: {}, querySelectorAll: () => layers };
  browser.MutationObserver = class {
    observe() {}
    disconnect() {}
    takeRecords() { const records = pending; pending = []; return records; }
  };
  const layer = parent => ({
    parent, matches: () => true,
    contains(child) { return child === this || (child.parent && this.contains(child.parent)); },
  });
  const viewer = layer(null), editor = layer(viewer), unrelated = layer(null);
  ui.bindWindow(browser);
  ui.register('calendar', { active: 'timeline', actions: { show_calendar() {} } });
  assert.throws(() => ui.register('viewer', { active: 'viewer_photo', actions: {} }));
  layers = [viewer];
  ui.register('viewer', { active: 'viewer_photo', owner: viewer, actions: { viewer_info() { clicks++; } } });
  const revision = ui.getSnapshot().revision;
  assert.deepEqual(ui.getSnapshot().surfaces.map(s => s.id), ['viewer']);
  assert.throws(() => ui.execute(revision, 'show_calendar'));
  layers.push(unrelated);
  assert.throws(() => ui.execute(revision, 'viewer_info'));
  layers = [viewer];
  pending.push({ type: 'attributes', target: unrelated, attributeName: 'role', oldValue: 'dialog' });
  assert.throws(() => ui.execute(revision, 'viewer_info'));
  ui.execute(ui.getSnapshot().revision, 'viewer_info');
  layers.push(editor);
  ui.register('filmlab', { active: 'filmlab_ready', owner: editor, actions: { filmlab_compare() { clicks++; } } });
  assert.deepEqual(ui.getSnapshot().surfaces.map(s => s.id), ['filmlab']);
  ui.execute(ui.getSnapshot().revision, 'filmlab_compare');
  layers = [viewer, unrelated];
  ui.invalidate();
  assert.deepEqual(ui.getSnapshot().surfaces, []);
  assert.equal(clicks, 2);
});
