const { restoreAlbumsIndividually } = require('../client/src/lib/albumRestore.cjs');

describe('multi-album restore', () => {
  test('keeps per-album failures retryable while successful albums settle', async () => {
    const restore = jest.fn(id => id === 2 ? Promise.reject(new Error('temporary')) : Promise.resolve(id));
    const first = await restoreAlbumsIndividually([1, 2, 3], restore);

    expect(first).toEqual({ restored: [1, 3], failed: [2] });
    expect(restore).toHaveBeenCalledTimes(3);

    restore.mockImplementation(id => Promise.resolve(id));
    const retry = await restoreAlbumsIndividually(first.failed, restore);
    expect(retry).toEqual({ restored: [2], failed: [] });
    expect(restore).toHaveBeenCalledTimes(4);
  });
});
