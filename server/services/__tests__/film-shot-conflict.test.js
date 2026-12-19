const mockRun = jest.fn();
jest.mock('../../db', () => ({}));
jest.mock('../../utils/db-helpers', () => ({ runAsync: (...args) => mockRun(...args), allAsync: jest.fn(), withTransaction: fn => fn() }));
jest.mock('../../utils/prepared-statements', () => ({}));
const { updateFilmItem } = require('../film/film-item-service');

test('unconditional legacy replacements are refused and stale snapshots conflict', async () => {
  await expect(updateFilmItem(1, { shot_logs: '[]' })).rejects.toMatchObject({ status: 409 });
  expect(mockRun).not.toHaveBeenCalled();
  mockRun.mockResolvedValueOnce({ changes: 0 });
  await expect(updateFilmItem(1, { shot_logs: '[]', shot_logs_expected: null })).rejects.toMatchObject({ status: 409 });
  expect(mockRun.mock.calls[0][0]).toContain('shot_logs IS ?');
});
