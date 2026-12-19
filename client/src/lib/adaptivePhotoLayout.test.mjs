import test from 'node:test';
import assert from 'node:assert/strict';
import { layoutPhotos } from './adaptivePhotoLayout.mjs';

const portrait = 2 / 3;
const landscape = 3 / 2;
const epsilon = 1e-6;
const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < epsilon, `${actual} != ${expected}`);
const right = tile => tile.x + tile.width;
const bottom = tile => tile.y + tile.height;

function verifyGeometry(ratios, width, options) {
  const { items, height } = layoutPhotos(ratios, width, options);
  assert.equal(items.length, ratios.length);
  let composedHeight = 0;
  for (const [i, tile] of items.entries()) {
    const previous = items[i - 1];
    assert.ok(tile.width > 0 && tile.height > 0);
    near(tile.width / tile.height, ratios[i]);
    assert.ok(tile.x >= -epsilon && right(tile) <= width + epsilon && tile.y >= 0);
    assert.ok(!previous || previous.y < tile.y || (previous.y === tile.y && previous.x < tile.x));
    for (let j = i - 1; j >= 0; j--) {
      const other = items[j];
      assert.ok(bottom(other) <= tile.y + epsilon || right(other) <= tile.x + epsilon || right(tile) <= other.x + epsilon);
    }
    composedHeight = Math.max(composedHeight, bottom(tile));
  }
  near(height, composedHeight);
  return items;
}

test('portrait spans two flush rows on either side without changing reading order', () => {
  for (const width of [720, 1000]) {
    for (const gap of [0, 4, 12]) {
      for (const leading of [true, false]) {
        const ratios = leading ? [portrait, landscape, landscape, landscape, landscape] : [landscape, landscape, portrait, landscape, landscape];
        const items = verifyGeometry(ratios, width, { gap });
        const tall = items[leading ? 0 : 2];
        const [a, b, c, d] = items.filter(tile => tile !== tall);
        near(tall.y, a.y);
        near(a.y, b.y);
        near(c.y, d.y);
        near(bottom(a) + gap, c.y);
        near(bottom(d), bottom(tall));
        near(right(a) + gap, b.x);
        near(right(c) + gap, d.x);
        near(leading ? right(tall) + gap : right(b) + gap, leading ? a.x : tall.x);
        near(leading ? right(d) : right(tall), width);
      }
    }
  }
});

test('wide and narrow containers reflow panoramas, squares, and all-portrait sequences without overlaps', () => {
  const ratios = [0.4, 0.75, 1.6, 3.6, 1, 2 / 3, 1.8, 4.8, 1.3, 0.56];
  for (const width of [1, 230, 390, 680, 1100, 1510, 2400]) {
    for (const photos of [ratios, Array(25).fill(portrait), Array(15).fill(3.6)]) {
      verifyGeometry(photos, width);
    }
  }
  assert.ok(layoutPhotos(ratios, 390).height > layoutPhotos(ratios, 1100).height);
});

test('a trailing portrait keeps its natural display height on a wide canvas', () => {
  const [last] = verifyGeometry([portrait], 1440, { targetHeight: 180 });
  near(last.x, 0);
  assert.ok(last.height < 360 && last.width < 260);
  const [panorama] = verifyGeometry([5], 880, { targetHeight: 200 });
  near(right(panorama), 880);
});

test('resolves unmeasured photos and containers without creating invalid geometry', () => {
  assert.deepEqual(layoutPhotos([], 1000), { items: [], height: 0 });
  for (const width of [0, -1, NaN, Infinity]) {
    assert.deepEqual(layoutPhotos([1], width), { items: [], height: 0 });
  }
  const options = { targetHeight: NaN, gap: Infinity };
  assert.deepEqual(layoutPhotos([0, null, NaN, Infinity, -1], 900, options), layoutPhotos(Array(5).fill(landscape), 900));
});

test('appending a page preserves all rows outside the bounded planning window', () => {
  const pool = [1.5, 2 / 3, 3.8, 1.33, 0.65, 1, 1.6];
  const photos = Array.from({ length: 400 }, (_, i) => pool[(i + Math.floor(i / 13)) % pool.length]);
  const previous = verifyGeometry(photos.slice(0, 180), 1120);
  const appended = verifyGeometry(photos, 1120);
  assert.deepEqual(previous.slice(0, 132), appended.slice(0, 132));
});
