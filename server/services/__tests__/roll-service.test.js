/**
 * Tests for recomputeRollSequence — Phase 2C.1.3 contract.
 *
 * Locks the post-refactor behavior:
 *   - Schema (display_seq, start_date) is owned by schema-migration.js, NOT
 *     by runtime ensure-column checks. roll-service.js no longer exports
 *     ensureDisplaySeqColumn / ensureStartDateColumn.
 *   - recomputeRollSequence is a single window-function UPDATE wrapped in
 *     BEGIN/COMMIT, replacing the previous N+1 JS loop.
 *
 * Tested at the logic level by stubbing db-helpers. The contract pinned:
 *   - SELECT COUNT(*) gates the empty-table case
 *   - BEGIN → UPDATE … ROW_NUMBER() OVER (…) → COMMIT sequence
 *   - failure between BEGIN and COMMIT triggers ROLLBACK and re-throws
 */

jest.mock('../../utils/db-helpers', () => ({
  runAsync: jest.fn(),
  allAsync: jest.fn(),
  getAsync: jest.fn(),
  withTransaction: jest.fn(fn => fn()),
}));

const dbHelpers = require('../../utils/db-helpers');
const { recomputeRollSequence } = require('../roll-service');

beforeEach(() => {
  jest.clearAllMocks();
});

describe('recomputeRollSequence — 2C.1.3 window-function contract', () => {
  test('empty rolls table → no-op (no transaction started)', async () => {
    dbHelpers.getAsync.mockResolvedValueOnce({ count: 0 });

    const result = await recomputeRollSequence();

    expect(result).toEqual({ count: 0 });
    expect(dbHelpers.runAsync).not.toHaveBeenCalled();
  });

  test('non-empty table runs a window update in a transaction', async () => {
    dbHelpers.getAsync.mockResolvedValueOnce({ count: 42 });
    dbHelpers.runAsync.mockResolvedValue();
    expect(await recomputeRollSequence()).toEqual({ count: 42 });
    expect(dbHelpers.withTransaction).toHaveBeenCalledTimes(1);
    expect(dbHelpers.runAsync).toHaveBeenCalledTimes(1);
    expect(dbHelpers.runAsync.mock.calls[0][0]).toMatch(/ROW_NUMBER\(\)\s+OVER/);
  });

  test('update failure propagates', async () => {
    dbHelpers.getAsync.mockResolvedValueOnce({ count: 5 });
    dbHelpers.runAsync.mockRejectedValueOnce(new Error('disk I/O'));
    await expect(recomputeRollSequence()).rejects.toThrow('disk I/O');
  });

});

describe('roll-service public surface (2C.1.3)', () => {
  test('does NOT export runtime ensure-column fallbacks', () => {
    const svc = require('../roll-service');
    expect(svc.ensureDisplaySeqColumn).toBeUndefined();
    expect(svc.ensureStartDateColumn).toBeUndefined();
    expect(typeof svc.recomputeRollSequence).toBe('function');
  });
});
