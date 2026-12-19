import test from 'node:test';
import assert from 'node:assert/strict';
import { selectPhoto } from './photoSelection.mjs';

test('extends selection across loaded pages in both directions', () => {
  const photos = Array.from({ length: 500 }, (_, id) => ({ id }));
  let state = selectPhoto(photos, new Set(), 95, null, false);
  state = selectPhoto(photos, state.selection, 405, state.anchor, true);
  assert.equal(state.selection.size, 311);
  assert.ok(state.selection.has(100) && state.selection.has(400));
  state = selectPhoto(photos, state.selection, 90, state.anchor, true);
  assert.ok(state.selection.has(90));
});

test('an unavailable or cleared anchor starts a fresh toggle', () => {
  const photos = [{ id: 1 }, { id: 2 }];
  const state = selectPhoto(photos, new Set(), 1, 1, true);
  assert.deepEqual([...state.selection], [2]);
  assert.equal(state.anchor.id, 2);
});

test('reversing a range preserves selections made before its anchor', () => {
  const photos = Array.from({ length: 10 }, (_, id) => ({ id }));
  let state = selectPhoto(photos, new Set(), 0, null, false);
  state = selectPhoto(photos, state.selection, 4, state.anchor, false);
  state = selectPhoto(photos, state.selection, 8, state.anchor, true);
  state = selectPhoto(photos, state.selection, 6, state.anchor, true);
  assert.deepEqual([...state.selection].sort((a, b) => a - b), [0, 4, 5, 6]);
});

