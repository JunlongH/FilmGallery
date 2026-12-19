/* global window, IDBObjectStore */
const { saveLocalJobRecipe, getLocalJobRecipe, saveLocalJobSnapshot, clearBackgroundJobs } = require('../../client/src/services/backgroundJobs');
const { resolveBatchRecipe } = require('../../client/src/services/batchRenderPolicy');

window.verifyBatchRecipeIdb = async () => {
  const assert = (value, message) => { if (!value) throw new Error(message); };
  const params = { exposure: 8, lut1: { size: 2, data: new Float32Array(24).fill(0.2) }, lut2: { size: 2, data: new Float32Array(24).fill(0.8) }, lut1Intensity: 0, lut2Intensity: 0.5 };
  const key = await saveLocalJobRecipe({ params });
  saveLocalJobSnapshot('batch-render-local', 7, { recipeKey: key });
  const recovered = await resolveBatchRecipe({ resumeSnapshot: { recipeKey: key }, paramsSource: { type: 'custom' }, getRecipe: getLocalJobRecipe, loadLut: () => { throw new Error('unexpected LUT reload'); } });
  assert(recovered.exposure === 8 && recovered.lut1.data instanceof Float32Array && recovered.lut2.data instanceof Float32Array && Math.abs(recovered.lut2.data[0] - 0.8) < 0.001, 'IndexedDB recipe round trip');
  assert(recovered.lut1Intensity === 0 && recovered.lut2Intensity === 0.5, 'LUT intensities');
  clearBackgroundJobs();
  for (let i = 0; i < 100 && await getLocalJobRecipe(key); i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert(await getLocalJobRecipe(key) === null, 'scope change must delete recipe');

  // Abort a real transaction after the add request succeeds. The save promise
  // must reject instead of reporting a committed key for rolled-back data.
  const add = IDBObjectStore.prototype.add;
  IDBObjectStore.prototype.add = function (...args) {
    const request = add.apply(this, args);
    request.addEventListener('success', () => this.transaction.abort());
    return request;
  };
  try {
    let rejected = false;
    try { await saveLocalJobRecipe({ params }); } catch { rejected = true; }
    assert(rejected, 'aborted transaction must reject');
  } finally { IDBObjectStore.prototype.add = add; }
  return 'IndexedDB round-trip, cleanup and abort passed';
};
