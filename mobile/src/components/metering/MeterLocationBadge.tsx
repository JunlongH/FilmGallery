import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AppState, Pressable, StyleSheet, Text, View } from 'react-native';
import { MaterialCommunityIcons } from '@expo/vector-icons';
import locationService, { type LocationError } from '../../services/locationService.native';
import { useT } from '../../i18n';

export type MeterLocation = { latitude: number; longitude: number; altitude: number | null;
  country: string; city: string; detail: string; timestamp: number; generation: number };
type State = {
  phase: 'locating' | 'address' | 'ready' | 'failed';
  generation: number;
  location: MeterLocation | null;
  approximate?: boolean;
  accuracy?: number | null;
  error?: LocationError;
};
const initial: State = { phase: 'locating', generation: 0, location: null };
const maxCaptureDistanceMs = 60_000;

export function useMeterLocation(enabled: boolean) {
  const [state, setState] = useState<State>(initial);
  const current = useRef(state);
  const pending = useRef<AbortController | null>(null);
  const returningFromSettings = useRef(false);
  const update = useCallback((next: State) => { current.current = next; setState(next); }, []);
  const start = useCallback((forceFresh: boolean, askPermission: boolean) => {
    pending.current?.abort();
    const controller = new AbortController();
    pending.current = controller;
    const generation = current.current.generation + 1;
    update({ ...initial, generation });
    locationService.getLocation({
      forceFresh, askPermission, signal: controller.signal,
      onCoordinates: ({ coords, precision, geocode, timestamp }) => {
        if (controller.signal.aborted) return;
        update({ generation, phase: geocode ? 'ready' : 'address', approximate: precision === 'approximate', accuracy: coords.accuracy,
          location: { ...coords, timestamp, generation, country: geocode?.country || '', city: geocode?.city || '', detail: geocode?.displayName || '' } });
      },
    }).then(result => {
      if (controller.signal.aborted) return;
      if (result.success) {
        update({ generation, phase: 'ready', approximate: result.precision === 'approximate', accuracy: result.coords.accuracy,
          location: { ...result.coords, timestamp: result.timestamp, generation, country: result.geocode?.country || '', city: result.geocode?.city || '',
            detail: result.geocode?.displayName || '' } });
      } else {
        update({ generation, phase: 'failed', location: null, error: result.error });
      }
    }).catch(() => {
      if (!controller.signal.aborted) update(current.current.location
        ? { ...current.current, phase: 'ready' } : { generation, phase: 'failed', location: null, error: 'UNAVAILABLE' });
    });
    return generation;
  }, [update]);

  useEffect(() => {
    if (!enabled) { update({ ...initial, generation: current.current.generation }); return; }
    start(false, true);
    return () => { pending.current?.abort(); };
  }, [enabled, start, update]);

  const fixForReading = useCallback((generation: number, capturedAt: number) => {
    const fix = current.current.location;
    return fix && fix.generation === generation && Math.abs(fix.timestamp - capturedAt) <= maxCaptureDistanceMs ? fix : null;
  }, []);
  const beginReading = useCallback((capturedAt: number) => {
    const { generation, location, error } = current.current;
    if (enabled && ((location && !fixForReading(generation, capturedAt)) || error === 'UNAVAILABLE')) {
      return start(true, false);
    }
    return generation;
  }, [enabled, start, fixForReading]);

  const retry = useCallback(() => { if (enabled) start(true, true); }, [enabled, start]);
  useEffect(() => {
    if (!enabled) return;
    let leftAt: number | null = null;
    const listener = AppState.addEventListener('change', next => {
      if (next !== 'active') { leftAt ??= Date.now(); return; }
      if (returningFromSettings.current) {
        returningFromSettings.current = false;
        retry();
      } else if (leftAt !== null && Date.now() - leftAt > maxCaptureDistanceMs && current.current.location) {
        start(true, false);
      }
      leftAt = null;
    });
    return () => listener.remove();
  }, [enabled, start, retry]);

  const openSettings = () => {
    returningFromSettings.current = true;
    const permission = state.error === 'PERMISSION_DENIED' || state.error === 'PERMISSION_BLOCKED';
    locationService.openLocationSettings(permission).catch(() => { returningFromSettings.current = false; });
  };
  return { ...state, retry, openSettings, beginReading, fixForReading };
}

export default function MeterLocationBadge({ state }: { state: ReturnType<typeof useMeterLocation> }) {
  const t = useT();
  const { phase, location, approximate, accuracy, error } = state;
  const digits = approximate ? 2 : 4;
  const coordinates = location ? `${location.latitude.toFixed(digits)}, ${location.longitude.toFixed(digits)}` : '';
  const name = location?.city || location?.country || location?.detail;
  const denied = error === 'PERMISSION_DENIED' || error === 'PERMISSION_BLOCKED';
  const title = location ? name || coordinates : phase === 'locating' ? t('meter.locating') :
    denied ? t('meter.locationDenied') : error === 'SERVICES_DISABLED' ? t('meter.locationOff') : t('meter.locationUnavailable');
  const detail = [
    name ? coordinates : '',
    approximate ? t('meter.locationApproximate') : typeof accuracy === 'number' && accuracy > 0 ? `±${Math.ceil(accuracy)} m` : '',
    phase === 'address' ? t('meter.locationFindingAddress') : '',
  ].filter(Boolean).join(' · ');
  return <View style={styles.badge}>
    <Text style={styles.title} numberOfLines={1}>{title}</Text>
    {!!detail && <Text numberOfLines={2} style={styles.detail}>{detail}</Text>}
    {phase !== 'locating' && <View style={styles.actions}>
      {error !== 'PERMISSION_BLOCKED' && <Pressable accessibilityRole="button" accessibilityLabel={t('meter.refreshLocation')}
        onPress={state.retry} style={styles.action} hitSlop={3}>
        <MaterialCommunityIcons name="refresh" size={16} color="white" />
        <Text style={styles.actionText}>{location ? t('meter.refreshLocation') : t('common.retry')}</Text>
      </Pressable>}
      {(denied || error === 'SERVICES_DISABLED') && <Pressable accessibilityRole="button" onPress={state.openSettings}
        hitSlop={3} style={styles.action}>
        <Text style={styles.actionText}>{t(denied ? 'meter.locationAppSettings' : 'meter.locationSettings')}</Text>
      </Pressable>}
    </View>}
  </View>;
}

const styles = StyleSheet.create({
  badge: { maxWidth: '80%', backgroundColor: 'rgba(0,0,0,0.68)', borderRadius: 14, paddingHorizontal: 12,
    paddingVertical: 6, alignItems: 'flex-start' },
  title: { color: '#fff', fontSize: 13, fontWeight: '600' },
  detail: { color: '#eee', fontSize: 12, marginTop: 2 },
  actions: { flexDirection: 'row', flexWrap: 'wrap', columnGap: 14 },
  action: { minHeight: 34, flexDirection: 'row', alignItems: 'center', gap: 4 },
  actionText: { color: '#fff', fontSize: 13, textDecorationLine: 'underline' },
});
