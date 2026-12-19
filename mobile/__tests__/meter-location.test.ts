import { PermissionsAndroid, Platform } from 'react-native';
import * as Location from 'expo-location';
import { reverseGeocode } from '@filmgallery/shared/geocoding';
import { clearCache, getCurrentPosition, getLocation } from '../src/services/locationService.native';

const mockNativeGet = jest.fn();
jest.mock('@react-native-community/geolocation', () => ({
  __esModule: true, default: { setRNConfiguration: jest.fn(), getCurrentPosition: (...args: any[]) => mockNativeGet(...args) },
}));
jest.mock('@filmgallery/shared/geocoding', () => ({ reverseGeocode: jest.fn() }));
jest.mock('expo-location', () => ({
  Accuracy: { Balanced: 3, High: 4 }, getLastKnownPositionAsync: jest.fn(), watchPositionAsync: jest.fn(),
  hasServicesEnabledAsync: jest.fn(), reverseGeocodeAsync: jest.fn(),
}));

const os = Platform.OS;
const { ACCESS_FINE_LOCATION: fine, ACCESS_COARSE_LOCATION: coarse } = PermissionsAndroid.PERMISSIONS;
const coords = { latitude: 0, longitude: 114.205, accuracy: 50, altitude: null, altitudeAccuracy: null, heading: null, speed: null };
const position = (lat = 0, timestamp = Date.now()) => ({ coords: { ...coords, latitude: lat }, timestamp });
const address = { displayName: 'Hong Kong', country: 'China', city: 'Hong Kong', state: '', latitude: 0, longitude: 114.205 };

beforeEach(() => {
  Platform.OS = 'android';
  clearCache();
  jest.clearAllMocks();
  jest.spyOn(PermissionsAndroid, 'check').mockResolvedValue(true);
  jest.spyOn(PermissionsAndroid, 'requestMultiple');
  jest.mocked(Location.hasServicesEnabledAsync).mockResolvedValue(true);
  jest.mocked(Location.getLastKnownPositionAsync).mockResolvedValue(position());
  jest.mocked(reverseGeocode).mockResolvedValue(address);
});
afterEach(() => { Platform.OS = os; jest.restoreAllMocks(); });

test('delivers coordinates and their original timestamp before place lookup and shares the lookup', async () => {
  let finish!: (name: typeof address) => void;
  jest.mocked(reverseGeocode).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const captured = Date.now() - 30_000;
  jest.mocked(Location.getLastKnownPositionAsync).mockResolvedValue(position(0, captured));
  const firstFix = jest.fn();
  const nextFix = jest.fn();
  const first = getLocation({ onCoordinates: firstFix });
  const next = getLocation({ onCoordinates: nextFix });
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(firstFix).toHaveBeenCalledWith(expect.objectContaining({ timestamp: captured, coords }));
  expect(nextFix).toHaveBeenCalledTimes(1);
  expect(reverseGeocode).toHaveBeenCalledTimes(1);
  expect(await getCurrentPosition()).toEqual({ latitude: 0, longitude: 114.205 });
  finish(address);
  expect(await first).toMatchObject({ success: true, geocode: address });
  expect(await next).toMatchObject({ success: true, geocode: address });
  expect(Location.getLastKnownPositionAsync).toHaveBeenCalledTimes(1);
});

test('accepts foreground approximate access and never asks for a background grant', async () => {
  jest.mocked(PermissionsAndroid.check).mockResolvedValue(false);
  jest.mocked(PermissionsAndroid.requestMultiple).mockResolvedValue({ [fine]: 'denied', [coarse]: 'granted' } as any);
  expect(await getLocation()).toMatchObject({ success: true, precision: 'approximate' });
  expect(PermissionsAndroid.requestMultiple).toHaveBeenCalledTimes(1);
  expect(PermissionsAndroid.requestMultiple).toHaveBeenCalledWith([fine, coarse]);
});

test('permission and service state are checked even with a recently cached fix', async () => {
  await getLocation();
  jest.mocked(Location.hasServicesEnabledAsync).mockResolvedValue(false);
  expect(await getLocation()).toMatchObject({ success: false, error: 'SERVICES_DISABLED', coords: null });
  jest.mocked(PermissionsAndroid.check).mockResolvedValue(false);
  jest.mocked(PermissionsAndroid.requestMultiple).mockResolvedValue({ [fine]: 'never_ask_again', [coarse]: 'never_ask_again' } as any);
  expect(await getLocation()).toMatchObject({ success: false, error: 'PERMISSION_BLOCKED', coords: null });
  expect(Location.getLastKnownPositionAsync).toHaveBeenCalledTimes(1);
});

test('rejects an old OS fix, and explicit refresh bypasses cached and last-known coordinates', async () => {
  jest.mocked(Location.getLastKnownPositionAsync).mockResolvedValue(position(12, Date.now() - 250_000));
  mockNativeGet.mockImplementationOnce(resolve => resolve(position(13))).mockImplementationOnce(resolve => resolve(position(14)));
  expect(await getCurrentPosition()).toMatchObject({ latitude: 13 });
  expect(await getLocation({ forceFresh: true })).toMatchObject({ coords: { latitude: 14 } });
  expect(Location.getLastKnownPositionAsync).toHaveBeenCalledTimes(1);
  expect(mockNativeGet.mock.calls[1][2]).toMatchObject({ maximumAge: 0 });
});

test('the fallback watch unsubscribes even when its fix arrives before its subscription', async () => {
  jest.mocked(Location.getLastKnownPositionAsync).mockResolvedValue(null);
  mockNativeGet.mockImplementationOnce((_, reject) => reject(new Error('Native provider unavailable')));
  const remove = jest.fn();
  jest.mocked(Location.watchPositionAsync).mockImplementationOnce(async (_, callback) => {
    callback(position(15));
    return { remove };
  });
  expect(await getLocation()).toMatchObject({ coords: { latitude: 15 }, source: 'watch' });
  expect(remove).toHaveBeenCalledTimes(1);
});
