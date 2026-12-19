import { Platform, PermissionsAndroid, Alert, Linking } from 'react-native';
import * as Location from 'expo-location';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { reverseGeocode as sharedReverseGeocode } from '@filmgallery/shared/geocoding';
import type { GeocodeResult } from '@filmgallery/types';

const MAX_FIX_AGE = 60_000;
const FIX_TIMEOUT = 7_000;

type Coordinates = Pick<Location.LocationObjectCoords, 'latitude' | 'longitude' | 'accuracy' | 'altitude'>;
type Precision = 'precise' | 'approximate';
type Permission = Precision | 'denied' | 'blocked';
type Fix = {
  coords: Coordinates;
  timestamp: number;
  precision: Precision;
  source: 'lastKnown' | 'native' | 'watch';
  geocode?: GeocodeResult;
  addressRequest?: Promise<GeocodeResult | undefined>;
};
export type LocationError = 'PERMISSION_DENIED' | 'PERMISSION_BLOCKED' | 'SERVICES_DISABLED' | 'UNAVAILABLE';
type FixResult = { success: true; fix: Fix } | { success: false; error: LocationError; coords: null };
type GetLocationOptions = {
  forceFresh?: boolean;
  askPermission?: boolean;
  signal?: AbortSignal;
  onCoordinates?: (fix: Fix) => void;
};
let cachedLocation: Fix | null = null;
let permissionRequest: Promise<Permission> | null = null;
let fixRequest: { promise: Promise<Fix>; fresh: boolean; precision: Precision } | null = null;
const diagnosticLog: string[] = [];
const MAX_LOG = 30;

// ============================================================================
// Logging
// ============================================================================

const log = (msg: any, level = 'info') => {
  const ts = new Date().toISOString().slice(11, 23);
  const entry = `[${ts}] ${level.toUpperCase()}: ${msg}`;
  diagnosticLog.unshift(entry);
  if (diagnosticLog.length > MAX_LOG) diagnosticLog.pop();
  
  if (__DEV__) {
    const fn = level === 'error' ? console.error : level === 'warn' ? console.warn : console.log;
    fn('[LocationNative]', msg);
  }
};

// ============================================================================
// Reverse Geocoding (Convert coords to address)
// ============================================================================

/**
 * Reverse geocode coordinates to an address.
 *
 * Delegates to the shared @filmgallery/shared/geocoding module which runs the
 * full provider chain (AMap → Photon → Nominatim → BigDataCloud). Falls back
 * to Expo Location.reverseGeocodeAsync (on-device) when the shared chain
 * returns empty — this covers the offline / no-network case where only the
 * OS-level geocoder is available.
 *
 * @param {number} latitude
 * @param {number} longitude
 * @returns {Promise<GeocodeResult>}
 */
const reverseGeocode = async (latitude: any, longitude: any): Promise<GeocodeResult> => {
  const empty = (): GeocodeResult => ({
    displayName: '', country: '', city: '', state: '',
    latitude, longitude,
  });

  try {
    log(`Reverse geocoding: (${latitude.toFixed(4)}, ${longitude.toFixed(4)})`);

    const mapProvider = await AsyncStorage.getItem('map_provider');
    const amapKey = await AsyncStorage.getItem('amap_key');

    const result = await sharedReverseGeocode(latitude, longitude, {
      provider: (mapProvider === 'amap') ? 'amap' : 'osm',
      amapKey: amapKey || undefined,
      timeout: 5000,
    });

    if (result.displayName || result.country || result.city) {
      log(`✓ Geocoded: ${result.city}, ${result.country}`);
      return result;
    }

    // Shared chain returned empty — fall back to Expo on-device geocoder.
    log('Shared reverse geocode returned empty, falling back to Expo', 'warn');
    try {
      const results = await Location.reverseGeocodeAsync({ latitude, longitude });
      const addr: any = results?.[0] || {};
      if (addr.country || addr.city || addr.name) {
        return {
          displayName: `${addr.street || ''} ${addr.name || ''}`.trim(),
          country: addr.country || '',
          city: addr.city || addr.subregion || addr.region || '',
          state: addr.region || '',
          latitude,
          longitude,
        };
      }
      return empty();
    } catch (fallbackError) {
      log(`Expo geocode also failed: ${(fallbackError as Error).message}`, 'warn');
      return empty();
    }
  } catch (e) {
    log(`reverseGeocode error: ${(e as Error).message}`, 'warn');
    return empty();
  }
};

function withDeadline<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('LOCATION_TIMEOUT')), ms);
    promise.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

async function foregroundPermission(ask: boolean): Promise<Permission> {
  if (Platform.OS === 'android') {
    const fine = PermissionsAndroid.PERMISSIONS.ACCESS_FINE_LOCATION;
    const coarse = PermissionsAndroid.PERMISSIONS.ACCESS_COARSE_LOCATION;
    if (await PermissionsAndroid.check(fine)) return 'precise';
    if (await PermissionsAndroid.check(coarse)) return 'approximate';
    if (!ask) return 'denied';
    const grants = await PermissionsAndroid.requestMultiple([fine, coarse]);
    if (grants[fine] === 'granted') return 'precise';
    if (grants[coarse] === 'granted') return 'approximate';
    return grants[coarse] === 'never_ask_again' ? 'blocked' : 'denied';
  }
  let permission = await Location.getForegroundPermissionsAsync();
  if (!permission.granted && ask && permission.canAskAgain) {
    permission = await Location.requestForegroundPermissionsAsync();
  }
  if (permission.granted) return 'precise';
  return permission.canAskAgain ? 'denied' : 'blocked';
}

function ensureForegroundPermission() {
  if (!permissionRequest) {
    permissionRequest = foregroundPermission(true).finally(() => { permissionRequest = null; });
  }
  return permissionRequest;
}

export const requestPermissions = async () => {
  const permission = await ensureForegroundPermission().catch(() => 'denied');
  return permission === 'precise' || permission === 'approximate';
};

function validPosition(position: Location.LocationObject | null, maxAge: number): position is Location.LocationObject {
  if (!position?.coords || !Number.isFinite(position.timestamp)) return false;
  const age = Date.now() - position.timestamp;
  const { latitude, longitude } = position.coords;
  return age >= -1000 && age <= maxAge && Number.isFinite(latitude) && Math.abs(latitude) <= 90 &&
    Number.isFinite(longitude) && Math.abs(longitude) <= 180;
}

async function readFix(precision: Precision, forceFresh: boolean): Promise<Fix> {
  const maxAge = forceFresh ? 5_000 : MAX_FIX_AGE;
  if (!forceFresh) {
    const last = await withDeadline(Location.getLastKnownPositionAsync({
      maxAge, requiredAccuracy: precision === 'precise' ? 100 : 5000,
    }), 1200).catch(() => null);
    if (validPosition(last, maxAge)) return { ...last, precision, source: 'lastKnown' };
  }
  if (Platform.OS === 'android') {
    try {
      const Geo = require('@react-native-community/geolocation').default;
      Geo.setRNConfiguration({ skipPermissionRequests: true, authorizationLevel: 'whenInUse',
        enableBackgroundLocationUpdates: false });
      const position = await withDeadline(new Promise<Location.LocationObject>((resolve, reject) => {
        Geo.getCurrentPosition(resolve, reject, { enableHighAccuracy: precision === 'precise',
          maximumAge: forceFresh ? 0 : MAX_FIX_AGE, timeout: FIX_TIMEOUT });
      }), FIX_TIMEOUT);
      if (validPosition(position, maxAge)) return { ...position, precision, source: 'native' };
    } catch (error) {
      log(`Native position unavailable: ${String(error)}`, 'warn');
    }
  }
  let subscription: Location.LocationSubscription | undefined;
  let finished = false;
  try {
    const position = await withDeadline(new Promise<Location.LocationObject>((resolve, reject) => {
      Location.watchPositionAsync({
        accuracy: precision === 'precise' ? Location.Accuracy.High : Location.Accuracy.Balanced,
        distanceInterval: 0,
      }, pos => { if (validPosition(pos, maxAge)) resolve(pos); }, reason => reject(new Error(reason)))
        .then(sub => { if (finished) sub.remove(); else subscription = sub; }, reject);
    }), FIX_TIMEOUT);
    return { ...position, precision, source: 'watch' };
  } finally {
    finished = true;
    subscription?.remove();
  }
}

async function getFix({ forceFresh = false, askPermission = true, signal }: GetLocationOptions): Promise<FixResult> {
  try {
    if (signal?.aborted) return { success: false, error: 'UNAVAILABLE', coords: null };
    let permission = await foregroundPermission(false);
    if (signal?.aborted) return { success: false, error: 'UNAVAILABLE', coords: null };
    if (permission === 'denied' && askPermission) permission = await ensureForegroundPermission();
    if (permission === 'denied' || permission === 'blocked') {
      clearCache();
      return { success: false, error: permission === 'blocked' ? 'PERMISSION_BLOCKED' : 'PERMISSION_DENIED', coords: null };
    }
    const enabled = await withDeadline(Location.hasServicesEnabledAsync(), 1200).catch(() => undefined);
    if (enabled === false) {
      clearCache();
      return { success: false, error: 'SERVICES_DISABLED', coords: null };
    }
    if (signal?.aborted) return { success: false, error: 'UNAVAILABLE', coords: null };
    if (!forceFresh && cachedLocation?.precision === permission && Date.now() - cachedLocation.timestamp <= MAX_FIX_AGE &&
      Date.now() >= cachedLocation.timestamp && !fixRequest) {
      return { success: true, fix: cachedLocation };
    }
    if (!fixRequest || fixRequest.precision !== permission || (forceFresh && !fixRequest.fresh)) {
      const promise = readFix(permission, forceFresh);
      fixRequest = { promise, fresh: forceFresh, precision: permission };
      try {
        const fix = await promise;
        if (fixRequest?.promise === promise) cachedLocation = fix;
        return { success: true, fix };
      } finally {
        if (fixRequest?.promise === promise) fixRequest = null;
      }
    }
    return { success: true, fix: await fixRequest.promise };
  } catch (error) {
    log(`Position unavailable: ${String(error)}`, 'warn');
    return { success: false, error: 'UNAVAILABLE', coords: null };
  }
}

export async function getLocation(options: GetLocationOptions = {}) {
  const result = await getFix(options);
  if (!result.success) return result;
  const { fix } = result;
  if (!options.signal?.aborted) {
    options.onCoordinates?.(fix);
    if (!fix.geocode) {
      fix.addressRequest ??= withDeadline(reverseGeocode(fix.coords.latitude, fix.coords.longitude), 7000)
        .then(address => {
          if (address.displayName || address.country || address.city) fix.geocode = address;
          return fix.geocode;
        }).catch(() => undefined).finally(() => { fix.addressRequest = undefined; });
      await fix.addressRequest;
    }
  }
  return { success: true as const, coords: fix.coords, timestamp: fix.timestamp, geocode: fix.geocode,
    source: fix.source, precision: fix.precision };
}

export const preloadLocation = () => getLocation();

export async function getCurrentPosition(): Promise<{ latitude: number; longitude: number } | null> {
  const result = await getFix({});
  return result.success ? { latitude: result.fix.coords.latitude, longitude: result.fix.coords.longitude } : null;
}

export async function getDiagnostics() {
  const [permission, services, providers, background] = await Promise.all([
    foregroundPermission(false).catch(() => 'unknown'), Location.hasServicesEnabledAsync().catch(() => null),
    Location.getProviderStatusAsync().catch(() => null),
    Location.getBackgroundPermissionsAsync().then(result => result.status).catch(() => 'unknown'),
  ]);
  const granted = permission === 'precise' || permission === 'approximate';
  return {
    timestamp: Date.now(), permissionStatus: granted ? 'granted' : permission, servicesEnabled: services,
    providerStatus: providers, backgroundPermission: background, log: [...diagnosticLog],
    expo: { foreground: granted ? 'granted' : permission, servicesEnabled: services, providers },
    native: { permissionFine: permission === 'precise', permissionBackground: background === 'granted',
      platform: Platform.OS, version: Platform.Version },
  };
}

export const getCachedLocation = () => cachedLocation;
export const clearCache = () => {
  cachedLocation = null;
  fixRequest = null;
};

/**
 * Get log
 */
export const getLog = () => [...diagnosticLog];

/**
 * Open settings
 */
export const openLocationSettings = async (appPermission = false) => {
  if (!appPermission && Platform.OS === 'android') {
    try { await Linking.sendIntent('android.settings.LOCATION_SOURCE_SETTINGS'); return; } catch { /* Fall back to app settings. */ }
  }
  await Linking.openSettings();
};

/**
 * Show guidance
 */
export const showGuidance = (error: any) => {
  Alert.alert(
    '定位失败',
    `无法获取位置。\n\n请检查：\n1. 位置服务已开启\n2. GPS信号良好\n3. 权限已授予\n\n错误: ${error}`,
    [
      { text: '取消' },
      { text: '打开设置', onPress: () => { void openLocationSettings(error?.startsWith?.('PERMISSION')).catch(() => {}); } }
    ]
  );
};

/**
 * Stop watching location (no-op for native service)
 * Native service uses one-shot location requests, not continuous watching
 */
const stopWatch = () => {
  // No-op: Native service uses one-shot location, not continuous watch
  log('stopWatch called (no-op for native service)');
};

export default {
  getDiagnostics,
  requestPermissions,
  getLocation,
  preloadLocation,
  getCurrentPosition,
  getCachedLocation,
  clearCache,
  getLog,
  openLocationSettings,
  showGuidance,
  reverseGeocode,
  stopWatch
};
