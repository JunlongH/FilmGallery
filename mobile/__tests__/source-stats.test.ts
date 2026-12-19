import { api } from '../src/api/client';
import { fetchLibraryStats, lastSixMonths } from '../src/screens/library/statsData';

jest.mock('../src/api/client', () => ({ api: { http: { get: jest.fn() } } }));
const get = api.http.get as jest.Mock;

beforeEach(() => get.mockReset());

test('digital statistics use digital activity, gear and the true digital photo total', async () => {
  get.mockImplementation(async (path: string) => {
    if (path === '/api/stats/summary') return { total_rolls: 13, total_photos: 0, total_digital_photos: 78 };
    if (path === '/api/stats/digital/monthly') return [{ month: '2026-01', count: 78 }];
    if (path === '/api/stats/gear') return { cameras: [{ name: 'X100', count: 40 }], lenses: [] };
    if (path === '/api/albums') return [{ id: 1 }, { id: 2 }];
    throw new Error('Unexpected endpoint ' + path);
  });
  const data = await fetchLibraryStats('digital');
  expect(data.overview.total_digital_photos).toBe(78);
  expect(data.activity).toEqual([{ month: '2026-01', count: 78 }]);
  expect(data.albumCount).toBe(2);
  expect(data.costs).toBeUndefined();
  expect(get).toHaveBeenCalledWith('/api/stats/gear', { mode: 'digital' });
});

test('the activity chart shows the last six calendar months including gaps and a year boundary', () => {
  expect(lastSixMonths([
    { month: '2025-10', count: 4 }, { month: '2024-11', count: 18 }, { month: '2026-02', count: 7 },
  ], new Date(2026, 1, 12))).toEqual([
    { month: '2025-09', count: 0 }, { month: '2025-10', count: 4 }, { month: '2025-11', count: 0 },
    { month: '2025-12', count: 0 }, { month: '2026-01', count: 0 }, { month: '2026-02', count: 7 },
  ]);
});
