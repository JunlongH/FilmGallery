const { classifyRollDeleteResponse, handleRollDeleteResponse, handleRollDeleteError } = require('../client/src/lib/rollDeleteOutcome.cjs');

describe('whole-roll delete response handling', () => {
  test('only deleted: 1 is a successful permanent delete', () => {
    expect(classifyRollDeleteResponse({ deleted: 1 })).toBe('deleted');
  });

  test('deleted: 0 identifies an already missing roll', () => {
    expect(classifyRollDeleteResponse({ deleted: 0 })).toBe('not-found');
  });

  test.each([null, {}, { ok: true }, { deleted: 2 }, { deleted: '1' }])(
    'rejects ambiguous response %p',
    (response) => expect(classifyRollDeleteResponse(response)).toBe('invalid'),
  );

  test.each([
    [{ deleted: 1 }, 'deleted'],
    [{ deleted: 0 }, 'not-found'],
  ])('refreshes dependent data after response %p', (response, expected) => {
    const refresh = jest.fn();
    expect(handleRollDeleteResponse(response, refresh)).toBe(expected);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  test('does not refresh on ambiguous response or non-404 failure', () => {
    const refresh = jest.fn();
    expect(handleRollDeleteResponse({}, refresh)).toBe('invalid');
    expect(handleRollDeleteError({ status: 500 }, refresh)).toBe('failed');
    expect(refresh).not.toHaveBeenCalled();
  });

  test('treats old API 404 as not found and refreshes dependent data', () => {
    const refresh = jest.fn();
    expect(handleRollDeleteError({ status: 404 }, refresh)).toBe('not-found');
    expect(refresh).toHaveBeenCalledTimes(1);
  });
});
