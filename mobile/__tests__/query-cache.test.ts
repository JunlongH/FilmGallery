import { fetchQuery, getQueryData, invalidateQueries, setQueryData, updateMatchingQueries } from '../src/api/queryCache';

test('invalidated in-flight result cannot overwrite a newer response', async () => {
  let resolveOld!: (value: string) => void;
  const old = fetchQuery('race', () => new Promise<string>(resolve => { resolveOld = resolve; }));
  invalidateQueries('race');
  await fetchQuery('race', async () => 'new');
  resolveOld('old');
  await old;
  expect(getQueryData('race')).toBe('new');
});

test('explicit cache write cannot be overwritten by an earlier request', async () => {
  let resolveOld!: (value: string) => void;
  const old = fetchQuery('write', () => new Promise<string>(resolve => { resolveOld = resolve; }));
  setQueryData('write', 'updated');
  resolveOld('old');
  await old;
  expect(getQueryData('write')).toBe('updated');
});

test('a favorite update during a page request retains both the rating and the appended photos', async () => {
  const key = 'favorite-during-page';
  const first = [{ id: 1, rating: 0 }];
  setQueryData(key, first);
  let finish!: (items: typeof first) => void;
  const page = fetchQuery(key, () => new Promise<typeof first>(resolve => { finish = resolve; }), 0);
  updateMatchingQueries<typeof first>(key, rows => rows.map(p => p.id === 1 ? { ...p, rating: 1 } : p));
  expect(getQueryData(key)).toEqual([{ id: 1, rating: 1 }]);
  finish([...first, { id: 2, rating: 0 }]);
  await page;
  expect(getQueryData(key)).toEqual([{ id: 1, rating: 1 }, { id: 2, rating: 0 }]);
});
