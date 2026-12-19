const fs = require('fs');
const vm = require('vm');
const { webcrypto } = require('crypto');
const { TextEncoder } = require('util');
const source = fs.readFileSync(require('path').join(__dirname, '../client/src/services/localDownloadRecovery.js'), 'utf8').replace(/export /g, '');
const data = new Map();
const context = { crypto: webcrypto, TextEncoder, localStorage: { setItem: (k, v) => data.set(k, v), getItem: k => data.get(k), removeItem: k => data.delete(k) } };
vm.createContext(context);
vm.runInContext(`${source}\nthis.api = { localDownloadKey, saveLocalDownload, loadLocalDownload, prepareLocalResume };`, context);

test('local recovery is session scoped and retains settings and item outcomes', async () => {
  const { localDownloadKey, saveLocalDownload, loadLocalDownload } = context.api;
  const key = await localDownloadKey('https://nas/', 'token-one', 7);
  expect(await localDownloadKey('https://nas', 'token-two', 7)).not.toBe(key);
  const job = { type: 'negative', exif: true, outputDir: 'D:/photos', photos: [{ id: 1 }, { id: 2 }], results: [{ photoId: 1, filePath: 'D:/photos/one.jpg' }], errors: [], current: { photoId: 2 } };
  saveLocalDownload(key, job);
  expect(loadLocalDownload(key)).toEqual(job);
  expect([...data.keys()].join()).not.toContain('token-one');
});

test('recovery requires an explicit decision for the interrupted item', () => {
  const job = { photos: [{ id: 1 }, { id: 2 }], results: [{ photoId: 1 }], errors: [], current: { photoId: 2 } };
  const skipped = context.api.prepareLocalResume(structuredClone(job), false);
  expect(skipped.errors[0].photoId).toBe(2);
  expect(skipped.results).toHaveLength(1);
  const retried = context.api.prepareLocalResume(structuredClone(job), true);
  expect(retried.errors).toHaveLength(0);
  expect(retried.current).toBeNull();
});
