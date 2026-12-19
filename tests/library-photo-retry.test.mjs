import test from 'node:test';
import assert from 'node:assert/strict';
import { QueryClient } from '../client/node_modules/@tanstack/react-query/build/modern/index.js';
import { libraryPhotoState } from '../client/src/lib/libraryPhotoState.mjs';

test('library recovers first and later page failures without losing filters or photos', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const filters = JSON.stringify({ q: 'film', camera: ['camera'], sort: 'date_taken' });
  const calls = [];
  const pages = new Map();
  let fail = true;
  const fetchPage = page => client.fetchQuery({ queryKey: ['library-photos', filters, page], queryFn: async () => {
    calls.push([filters, page]);
    if (fail) throw new Error('network unavailable');
    return { data: [{ id: page }], total: 2, hasMore: page === 1 };
  } });
  const state = page => {
    const query = client.getQueryState(['library-photos', filters, page]);
    return libraryPhotoState({ data: query?.data, isLoading: query?.status === 'pending',
      isFetching: query?.fetchStatus === 'fetching', isError: query?.status === 'error',
      photoCount: [...pages.values()].flat().length, hasFilters: true });
  };
  await assert.rejects(fetchPage(1));
  assert.equal(state(1).showError, true);
  assert.equal(state(1).showEmptyLibrary, false);
  assert.equal(state(1).showNoMatches, false);
  fail = false;
  pages.set(1, (await fetchPage(1)).data);
  assert.equal(state(1).showError, false);
  fail = true;
  await assert.rejects(fetchPage(2));
  assert.equal(state(2).showError, true);
  assert.deepEqual([...pages.values()].flat(), [{ id: 1 }]);
  fail = false;
  pages.set(2, (await fetchPage(2)).data);
  assert.equal(state(2).showError, false);
  assert.deepEqual([...pages.values()].flat(), [{ id: 1 }, { id: 2 }]);
  assert.deepEqual(calls, [[filters, 1], [filters, 1], [filters, 2], [filters, 2]]);
  assert.equal(libraryPhotoState({ data: { total: 0 }, photoCount: 0, hasFilters: false }).showEmptyLibrary, true);
  client.clear();
});
