import React from 'react';
import { act, create, ReactTestRenderer } from 'react-test-renderer';
import { AppState, type AppStateStatus } from 'react-native';
import { useMeterLocation } from '../src/components/metering/MeterLocationBadge';
import locationService from '../src/services/locationService.native';

jest.mock('../src/services/locationService.native', () => ({ getLocation: jest.fn(), openLocationSettings: jest.fn() }));
let meter!: ReturnType<typeof useMeterLocation>;
let screen!: ReactTestRenderer;
const capturedAt = 1_800_000_000_000;

function Probe() { meter = useMeterLocation(true); return null; }
function coords(timestamp: number, latitude = 0) {
  return { timestamp, precision: 'precise' as const, source: 'native' as const, coords: { latitude, longitude: 0, accuracy: 12, altitude: null } };
}
beforeEach(() => {
  jest.mocked(locationService.getLocation).mockReset().mockImplementation(() => new Promise(() => {}));
});
afterEach(async () => { await act(async () => { screen.unmount(); }); jest.restoreAllMocks(); });

test('only coordinates from the reading’s acquisition and capture window can fill that reading', async () => {
  await act(async () => { screen = create(<Probe />); });
  const initial = meter.beginReading(capturedAt);
  const first = jest.mocked(locationService.getLocation).mock.calls[0][0]!;
  expect(meter.fixForReading(initial, capturedAt)).toBeNull();
  await act(async () => { first.onCoordinates!(coords(capturedAt + 1000)); });
  const snapshot = meter.fixForReading(initial, capturedAt)!;
  expect(snapshot).toMatchObject({ timestamp: capturedAt + 1000, latitude: 0, generation: initial });
  expect(meter.fixForReading(initial, capturedAt - 60_000)).toBeNull();
  let later!: number;
  await act(async () => { later = meter.beginReading(capturedAt + 90_000); });
  const second = jest.mocked(locationService.getLocation).mock.calls[1][0]!;
  expect(second).toMatchObject({ forceFresh: true, askPermission: false });
  expect(later).not.toBe(initial);
  expect(meter.beginReading(capturedAt + 90_000)).toBe(later);
  await act(async () => { second.onCoordinates!(coords(capturedAt + 91_000, 12)); });
  expect(meter.fixForReading(initial, capturedAt)).toBeNull();
  expect(meter.fixForReading(later, capturedAt + 90_000)?.latitude).toBe(12);
  expect(snapshot.latitude).toBe(0);
  await act(async () => { meter.retry(); });
  expect(meter.generation).toBeGreaterThan(later);
  await act(async () => { second.onCoordinates!(coords(capturedAt + 92_000, 14)); });
  expect(meter.location).toBeNull();
});

test('returning after a long suspension refreshes an existing fix without a new permission prompt', async () => {
  let change!: (state: AppStateStatus) => void;
  jest.spyOn(AppState, 'addEventListener').mockImplementation((_, cb: any) => { change = cb; return { remove: jest.fn() }; });
  const now = jest.spyOn(Date, 'now').mockReturnValue(capturedAt);
  await act(async () => { screen = create(<Probe />); });
  const first = jest.mocked(locationService.getLocation).mock.calls[0][0]!;
  await act(async () => { change('inactive'); change('active'); });
  expect(locationService.getLocation).toHaveBeenCalledTimes(1);
  await act(async () => { first.onCoordinates!(coords(capturedAt)); change('background'); });
  now.mockReturnValue(capturedAt + 72_000);
  await act(async () => { change('active'); });
  expect(locationService.getLocation).toHaveBeenLastCalledWith(expect.objectContaining({ forceFresh: true, askPermission: false }));
  expect(meter.location).toBeNull();
});

test('a denied permission does not reprompt when measuring', async () => {
  jest.mocked(locationService.getLocation).mockResolvedValueOnce({ success: false, error: 'PERMISSION_DENIED', coords: null });
  await act(async () => { screen = create(<Probe />); });
  const generation = meter.beginReading(capturedAt);
  expect(locationService.getLocation).toHaveBeenCalledTimes(1);
  expect(meter.fixForReading(generation, capturedAt)).toBeNull();
});
