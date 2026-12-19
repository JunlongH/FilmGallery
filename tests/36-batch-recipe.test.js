const esbuild = require('esbuild');
const fs = require('fs');
const vm = require('vm');
const { code } = esbuild.transformSync(fs.readFileSync(require.resolve('../client/src/services/batchRenderPolicy.js'), 'utf8'), { format: 'cjs' });
const moduleUnderTest = { exports: {} };
vm.runInNewContext(code, { module: moduleUnderTest, exports: moduleUnderTest.exports, Float32Array, ArrayBuffer, Error });
const { resolveBatchRecipe } = moduleUnderTest.exports;
const lut = name => ({ name, size: 2, data: Array(24).fill(name === 'a' ? 0.2 : 0.8) });
const defaults = { paramsSource: { type: 'custom' }, presets: [], lutIntensity: 1, getRecipe: jest.fn(), loadLut: jest.fn() };

test.each(['custom', 'preset'])('%s recipe restores both LUT slots and intensities', async type => {
  const params = { lut1: lut('a'), lut2: lut('b'), lut1Intensity: 0, lut2Intensity: 0.4 };
  const options = { ...defaults, paramsSource: { type, presetId: 1 }, customParams: params, presets: [{ id: 1, params_json: JSON.stringify(params) }] };
  const result = await resolveBatchRecipe(options);
  expect(result.lut1.data).toBeInstanceOf(Float32Array);
  expect(result.lut2.data).toBeInstanceOf(Float32Array);
  expect([result.lut1Intensity, result.lut2Intensity]).toEqual([0, 0.4]);
  expect(result.lut1.data[0]).toBeCloseTo(0.2);
  expect(result.lut2.data[0]).toBeCloseTo(0.8);
});

test('resume and retry use persisted data even if current settings and library change', async () => {
  const getRecipe = jest.fn().mockResolvedValue({ params: { lut1: lut('a'), lut2: lut('b'), exposure: 7 } });
  const loadLut = jest.fn(() => { throw new Error('should not reload'); });
  const result = await resolveBatchRecipe({ ...defaults, resumeSnapshot: { recipeKey: 'old' }, getRecipe, loadLut, customParams: { exposure: 99 } });
  expect(result.exposure).toBe(7);
  expect(result.lut2.data[0]).toBeCloseTo(0.8);
  expect(loadLut).not.toHaveBeenCalled();
  expect(getRecipe).toHaveBeenCalledWith('old');
});

test('missing or unreadable recipe fails closed, and legacy references reload both slots', async () => {
  await expect(resolveBatchRecipe({ ...defaults, resumeSnapshot: { recipeKey: 'missing', params: {} }, getRecipe: async () => null })).rejects.toThrow('配方');
  await expect(resolveBatchRecipe({ ...defaults, resumeSnapshot: { recipeKey: 'broken' }, getRecipe: async () => { throw new Error('IndexedDB failed'); } })).rejects.toThrow('IndexedDB failed');
  const loadLut = jest.fn(async name => lut(name));
  const result = await resolveBatchRecipe({ ...defaults, resumeSnapshot: { params: { lut1: { name: 'a' }, lut2: { name: 'b' } } }, loadLut });
  expect(loadLut.mock.calls).toEqual([['a'], ['b']]);
  expect(result.lut2.data[0]).toBeCloseTo(0.8);
});

test.each([
  { data: Array(12).fill(1) },
  { data: [...Array(23).fill(1), NaN] },
])('invalid stored LUT samples stop a resumed render', async ({ data }) => {
  const lut2 = { size: 2, data };
  await expect(resolveBatchRecipe({ ...defaults, resumeSnapshot: { recipeKey: 'bad' },
    getRecipe: async () => ({ params: { lut2 } }) })).rejects.toThrow('lut2');
});
