import React, { useEffect, useState, useRef, useCallback } from 'react';
import { Alert, AppState, Keyboard, KeyboardAvoidingView, Platform, ScrollView, StyleSheet, View } from 'react-native';
import { HeaderHeightContext } from '@react-navigation/elements';
import { ActivityIndicator, Button, SegmentedButtons, Text, TextInput, useTheme } from 'react-native-paper';
import { SafeAreaView } from 'react-native-safe-area-context';
import DatePickerField from '../../components/DatePickerField';
import ShotHistoryList from './ShotHistoryList';
import ShotModeModal from '../../components/ShotModeModal';
import { ApiContext } from '../../context/ApiContext';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { api, getAuthToken, getAuthRevision, subscribeAuthChanges } from '../../api/client';
import { hasReceipt, newShotId, pendingShotKey, readRawLogs, type PendingShot } from './pendingShot';
import { useLocationPicker } from '../../context/LocationPickerContext';
import { parseISODate, toISODateString } from '../../utils/date';
import { appendShotLog, getFilmItem, updateFilmItem, getCountries, searchLocations, getFilms } from '../../api/filmItems';
import { getCamera, getCompatibleLenses, getLenses } from '../../api/equipment';
import { spacing, radius } from '../../theme';
import { getLanguage, useT } from '../../i18n';

function parseShotLog(raw: any): any[] {
  const textField = (value: unknown) => typeof value === 'string' || typeof value === 'number' ? String(value) : '';
  const numberField = (value: unknown) => textField(value).trim() && Number.isFinite(Number(value)) ? Number(value) : null;
  return readRawLogs(raw)
      .map((entry: any, sourceIndex: number) => entry && typeof entry === 'object' ? ({
        ...entry,
        _sourceIndex: sourceIndex,
        date: entry.date,
        shot_time: textField(entry.shot_time).replace(/^(\d):/, '0$1:'),
        count: Number(entry.count || entry.shots || 0) || 0,
        lens: textField(entry.lens),
        focal_length: numberField(entry.focal_length),
        aperture: numberField(entry.aperture),
        shutter_speed: textField(entry.shutter_speed),
        country: textField(entry.country),
        city: textField(entry.city),
        detail_location: textField(entry.detail_location),
        latitude: numberField(entry.latitude),
        longitude: numberField(entry.longitude),
        caption: textField(entry.caption)
      }) : null)
      .filter((e: any) => typeof e?.date === 'string' && e.date && Number.isFinite(e.count) && e.count > 0);
}

const FALLBACK_LENSES = [
  '50mm f/1.8',
  '35mm f/1.4',
  '28mm f/2.8',
  '85mm f/1.8',
  '24-70mm f/2.8',
  '70-200mm f/2.8'
];

const dedupeAndSort = (list: any[]) => Array.from(new Set((list || []).filter(Boolean))).sort((a: any, b: any) => a.localeCompare(b));

function shotClock(date: Date) {
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

export default function ShotLogScreen(props: any) {
  const { baseUrl } = React.useContext(ApiContext);
  const session = React.useSyncExternalStore(subscribeAuthChanges, getAuthRevision);
  return <RollShotLog key={JSON.stringify([baseUrl, session, props.route.params?.itemId])} {...props} />;
}

function RollShotLog({ route, navigation }: any) {
  const theme = useTheme();
  const t = useT();
  const [tab, setTab] = useState<'entry' | 'history'>('entry');
  const [detailsOpen, setDetailsOpen] = useState(false);
  const headerHeight = React.useContext(HeaderHeightContext) ?? 0;
  const [keyboardVisible, setKeyboardVisible] = useState(() => Keyboard.isVisible());
  useEffect(() => {
    if (Platform.OS !== 'android') return;
    const show = Keyboard.addListener('keyboardDidShow', () => setKeyboardVisible(true));
    const hide = Keyboard.addListener('keyboardDidHide', () => setKeyboardVisible(false));
    return () => { show.remove(); hide.remove(); };
  }, []);
  const { itemId, filmName, autoOpenShotMode } = route.params || {};
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [meterReady, setMeterReady] = useState(false);
  const retryLoad = () => setLoadAttempt(attempt => attempt + 1);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [entries, setEntries] = useState<any[]>([]);
  const allowLeave = useRef(false);
  const savingRef = useRef(false);
  const alive = useRef(true);
  const { baseUrl } = React.useContext(ApiContext);
  const session = getAuthToken();
  const storageKey = React.useMemo(() => pendingShotKey(baseUrl, session, itemId), [baseUrl, session, itemId]);
  const [pendingEntry, showPendingEntry] = useState<PendingShot | null>(null);
  const pendingRef = useRef<PendingShot | null>(null);
  const setPendingEntry = (entry: PendingShot | null) => {
    pendingRef.current = entry;
    showPendingEntry(entry);
  };
  const [pendingReady, setPendingReady] = useState(false);
  const [pendingAttempt, setPendingAttempt] = useState(0);
  const retryPendingStorage = () => setPendingAttempt(n => n + 1);
  const [statusMessage, setStatusMessage] = useState('');
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);
  const formDirty = useRef(false);
  const [originalShotLogs, setOriginalShotLogs] = useState<string | null>(null);
  const pinnedClock = useRef(false);
  const [newDate, setNewDate] = useState(() => toISODateString(new Date()));
  const [newTime, setNewTime] = useState(() => shotClock(new Date()));
  const updateClock = (now: Date) => {
    setNewDate(toISODateString(now));
    setNewTime(shotClock(now));
  };
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    const tick = () => {
      const now = new Date();
      if (!pinnedClock.current && !pendingRef.current && !savingRef.current) updateClock(now);
      timer = setTimeout(tick, 60_000 - now.getTime() % 60_000);
    };
    tick();
    const subscription = AppState.addEventListener('change', state => {
      clearTimeout(timer);
      if (state === 'active') tick();
    });
    return () => { clearTimeout(timer); subscription.remove(); };
  }, []);
  const [newShots, setNewShots] = useState('1');
  const [newLens, setNewLens] = useState('');
  const [newAperture, setNewAperture] = useState('');
  const [newShutter, setNewShutter] = useState('');
  const [newFocalLength, setNewFocalLength] = useState('');
  const [newCountry, setNewCountry] = useState('');
  const [newCity, setNewCity] = useState('');
  const [newDetail, setNewDetail] = useState('');
  const [newCaption, setNewCaption] = useState('');
  const [lensOptions, setLensOptions] = useState(FALLBACK_LENSES);
  const [countries, setCountries] = useState<any[]>([]);
  const [cities, setCities] = useState<any[]>([]);
  const [showLensOptions, setShowLensOptions] = useState(false);
  const [showCountryOptions, setShowCountryOptions] = useState(false);
  const [showCityOptions, setShowCityOptions] = useState(false);
  const [showShotMode, setShowShotMode] = useState(false);
  const [filmIso, setFilmIso] = useState(400);
  const [meteredIso, setMeteredIso] = useState<number | undefined>();
  const [didAutoOpen, setDidAutoOpen] = useState(false);
  // Geolocation state
  const [newLatitude, setNewLatitude] = useState<any>(null);
  const [newLongitude, setNewLongitude] = useState<any>(null);
  const manualLocation = useRef(false);
  // Location picker
  const { pickLocation } = useLocationPicker();

  const handlePickLocation = async () => {
    const initial = newLatitude != null && newLongitude != null ? {
      latitude: newLatitude, longitude: newLongitude,
      country: newCountry, city: newCity,
      state: '', detail_location: newDetail, displayName: newDetail,
    } : null;
    const result = await pickLocation(initial);
    if (result) {
      formDirty.current = true;
      manualLocation.current = true;
      setNewLatitude(result.latitude);
      setNewLongitude(result.longitude);
      setNewCountry(result.country || '');
      setNewCity(result.city || '');
      setNewDetail(result.detail_location || '');
    }
  };

  // Fixed lens camera info
  const [fixedLensInfo, setFixedLensInfo] = useState<any>(null);
  const [pointAndShoot, setPointAndShoot] = useState(false);
  const [rollLabel, setRollLabel] = useState('');
  const [cameraName, setCameraName] = useState('');
  const [cameraMount, setCameraMount] = useState('');
  // Inventory lenses (native and adapted)
  const [nativeLenses, setNativeLenses] = useState<any[]>([]); // [{ id, displayName, ... }]
  const [adaptedLenses, setAdaptedLenses] = useState<any[]>([]); // [{ id, displayName, mount, ... }]

  // Format lens for display
  const formatLensDisplay = (lens: any) => {
    const name = `${lens.brand || ''} ${lens.model || ''}`.trim();
    if (lens.focal_length_min) {
      const focalStr = lens.focal_length_min === lens.focal_length_max || !lens.focal_length_max
        ? `${lens.focal_length_min}mm`
        : `${lens.focal_length_min}-${lens.focal_length_max}mm`;
      const apertureStr = lens.max_aperture ? ` f/${lens.max_aperture}` : '';
      return name ? `${name} ${focalStr}${apertureStr}` : `${focalStr}${apertureStr}`;
    }
    return name || lens.name || t('shot.unknownLens');
  };

  useEffect(() => {
    navigation.setOptions({ title: t('shot.title') });
  }, [navigation, t]);


  useEffect(() => {
    if (!pendingReady || !meterReady || !autoOpenShotMode || didAutoOpen) return;
    setDidAutoOpen(true);
    if (!pendingEntry && !savingRef.current) setShowShotMode(true);
  }, [meterReady, autoOpenShotMode, didAutoOpen, pendingReady, pendingEntry]);

  useEffect(() => {
    let mounted = true;
    setLoading(true);
    setLoadFailed(false);
    setMeterReady(false);
    setFixedLensInfo(null);
    setPointAndShoot(false);
    const load = async () => {
      try {
        if (!itemId) return;
        const data = await getFilmItem(itemId);
        if (!mounted) return;
        const base = data.item || data;
        const history = parseShotLog(base.shot_logs);
        setEntries(history);
        setOriginalShotLogs(base.shot_logs ?? null);
        const latest = history.reduce((last, entry) => {
          if (!last || entry.date > last.date || (entry.date === last.date && entry.shot_time >= last.shot_time)) return entry;
          return last;
        }, null);
        if (latest) {
          setNewLens(latest.lens);
          setNewAperture(latest.aperture == null ? '' : String(latest.aperture));
          setNewShutter(latest.shutter_speed);
          setNewFocalLength(latest.focal_length == null ? '' : String(latest.focal_length));
          setNewCountry(latest.country);
          setNewCity(latest.city);
          setNewDetail(latest.detail_location);
        }
        setRollLabel(base.label || '');
        setCameraName(base.loaded_camera || '');
        const iso = Number(base.iso);
        if (iso > 0) setFilmIso(iso);
        setLoading(false);

        if (base.camera_equip_id) {
          void getCamera(base.camera_equip_id).then(camera => {
            const type = camera?.type?.trim().toLowerCase();
            if (mounted) setPointAndShoot(type === 'p&s' || type === 'point-and-shoot');
          }).catch(() => {});
        }
        await Promise.all([
          !(iso > 0) && base.film_id && getFilms().then(films => {
            const fallback = films.find(film => String(film.id) === String(base.film_id));
            if (mounted && Number(fallback?.iso) > 0) setFilmIso(Number(fallback?.iso));
          }).catch(() => {}),
          base.camera_equip_id && getCompatibleLenses(base.camera_equip_id).then(result => {
            if (!mounted || !result) return;
            if (result.camera_name) setCameraName(result.camera_name);
            if (result.fixed_lens) {
              const text = result.focal_length
                ? `${result.focal_length}mm${result.max_aperture ? ` f/${result.max_aperture}` : ''}`
                : t('shot.fixedLens');
              setFixedLensInfo({ text, focal_length: result.focal_length, max_aperture: result.max_aperture });
              if (!pendingRef.current && !savingRef.current) {
                setNewLens(text);
                if (result.focal_length) setNewFocalLength(String(result.focal_length));
              }
              return;
            }
            const format = (lens: any) => ({ ...lens, displayName: formatLensDisplay(lens) });
            setCameraMount(result.camera_mount || '');
            setNativeLenses((result.lenses || []).map(format));
            setAdaptedLenses((result.adapted_lenses || []).map(format));
          }).catch(() => {}),
        ]);
        if (mounted) setMeterReady(true);
      } catch {
        if (mounted) setLoadFailed(true);
      } finally {
        if (mounted) setLoading(false);
      }
    };
    void load();
    return () => { mounted = false; };
  }, [itemId, loadAttempt]);

  useEffect(() => {
    if (!showLensOptions) return;
    let mounted = true;
    getLenses()
      .then((lenses) => {
        if (!mounted) return;
        const formatted = (Array.isArray(lenses) ? lenses : []).map((l: any) => formatLensDisplay(l));
        setLensOptions(prev => dedupeAndSort([...prev, ...formatted]));
      })
      .catch((err) => {
        console.warn('Failed to fetch library lenses:', err);
        setLensOptions(prev => dedupeAndSort([...prev, ...FALLBACK_LENSES]));
      });

    return () => { mounted = false; };
  }, [showLensOptions]);

  const handleShotData = (data: any) => {
    formDirty.current = true;
    setShowShotMode(false);
    if (Number(data.iso) > 0) {
      setFilmIso(Number(data.iso));
      setMeteredIso(Number(data.iso));
    }
    if (data.lens) setNewLens(data.lens);
    if (data.f) setNewAperture(data.f.toString());
    if (data.s) setNewShutter(data.s.toString());
    
    if (!manualLocation.current) {
      setNewCountry(data.location?.country || '');
      setNewCity(data.location?.city || '');
      setNewDetail(data.location?.detail || '');
      setNewLatitude(data.location?.latitude ?? null);
      setNewLongitude(data.location?.longitude ?? null);
    }
    pinnedClock.current = true;
    updateClock(new Date(data.capturedAt ?? Date.now()));
  };

  useEffect(() => {
    setLensOptions((prev) => dedupeAndSort([...prev, ...entries.map((e: any) => e.lens).filter(Boolean)]));
  }, [entries]);

  const needCountries = showCountryOptions || showCityOptions;
  useEffect(() => {
    if (!needCountries) return;
    let active = true;
    getCountries()
      .then(rows => {
        if (active) setCountries((Array.isArray(rows) ? [...rows] : []).sort((a, b) =>
          (a.country_name || '').localeCompare(b.country_name || '')));
      })
      .catch(() => {});
    return () => { active = false; };
  }, [needCountries]);

  const countryCode = countries.find(c => c.country_name?.toLowerCase() === newCountry.trim().toLowerCase())?.country_code;
  useEffect(() => {
    setCities([]);
    if (!countryCode || !showCityOptions) return;
    let active = true;
    searchLocations({ country: countryCode }).then(rows => {
      if (active) setCities(Array.isArray(rows) ? rows : []);
    }).catch(() => {});
    return () => { active = false; };
  }, [countryCode, showCityOptions]);


  const totalShots = entries.reduce((sum, e) => sum + e.count, 0);
  const daysLogged = new Set(entries.map((e: any) => e.date)).size;

  const syncView = (item: any) => {
    setOriginalShotLogs(item.shot_logs ?? null);
    setEntries(parseShotLog(item.shot_logs));
  };

  const resetForNext = () => {
    pinnedClock.current = false;
    updateClock(new Date());
    setNewShots('1');
    setNewCaption('');
    setMeteredIso(undefined);
    manualLocation.current = false;
    setNewLatitude(null);
    setNewLongitude(null);
    if (fixedLensInfo) {
      setNewLens(fixedLensInfo.text);
      if (fixedLensInfo.focal_length) setNewFocalLength(String(fixedLensInfo.focal_length));
    }
    setShowLensOptions(false);
    setShowCountryOptions(false);
    setShowCityOptions(false);
    formDirty.current = false;
  };

  useEffect(() => {
    if (loading || loadFailed || !itemId || pendingReady) return;
    let active = true;
    (async () => {
      try {
        const saved = await AsyncStorage.getItem(storageKey);
        if (!active) return;
        if (saved) {
          const entry: PendingShot = JSON.parse(saved);
          if (!entry?._id || !entry.date || !Number.isSafeInteger(entry.count)) throw new Error('Invalid pending shot');
          if (hasReceipt(originalShotLogs, entry)) {
            await AsyncStorage.removeItem(storageKey);
            if (!active) return;
            setStatusMessage(t('shot.synced', { count: entry.count }));
          } else {
            setPendingEntry(entry);
            setNewDate(entry.date);
            setNewTime(entry.shot_time);
            setNewShots(String(entry.count));
            setNewLens(entry.lens);
            setNewFocalLength(entry.focal_length == null ? '' : String(entry.focal_length));
            setNewAperture(entry.aperture == null ? '' : String(entry.aperture));
            setNewShutter(entry.shutter_speed);
            setNewCountry(entry.country);
            setNewCity(entry.city);
            setNewDetail(entry.detail_location);
            setNewLatitude(entry.latitude);
            setNewLongitude(entry.longitude);
            setNewCaption(entry.caption);
            setMeteredIso(entry.iso);
            setStatusMessage(t('shot.pendingSync'));
          }
        }
        setError('');
        setPendingReady(true);
      } catch {
        if (active) setError(t('shot.storageFailed'));
      }
    })();
    return () => { active = false; };
  }, [storageKey, loading, loadFailed, itemId, pendingReady, pendingAttempt, originalShotLogs, t]);

  const buildEntry = (): PendingShot | null => {
    const now = new Date();
    const count = Number(newShots);
    const shotTime = pinnedClock.current ? newTime.trim() : shotClock(now);
    const aperture = newAperture.trim() ? Number(newAperture) : null;
    const focal = newFocalLength.trim() ? Number(newFocalLength) : null;
    if (!Number.isSafeInteger(count) || count < 1) {
      setError(t('shot.invalidCount'));
      return null;
    }
    if (shotTime && !/^([01]\d|2[0-3]):[0-5]\d$/.test(shotTime)) {
      setError(t('shot.invalidTime'));
      return null;
    }
    if ([aperture, focal].some(value => value != null && (!Number.isFinite(value) || value <= 0))) {
      setError(t('shot.invalidExposure'));
      return null;
    }
    return {
      _id: newShotId(), date: pinnedClock.current ? newDate : toISODateString(now),
      shot_time: shotTime, count, lens: newLens.trim(),
      ...(meteredIso ? { iso: meteredIso } : {}),
      aperture, focal_length: focal, shutter_speed: newShutter.trim(), country: newCountry.trim(),
      city: newCity.trim(), detail_location: newDetail.trim(), latitude: newLatitude,
      longitude: newLongitude, caption: newCaption,
    };
  };

  const startSave = () => {
    savingRef.current = true;
    setSaving(true);
    setError('');
    setStatusMessage('');
  };
  const finishSave = () => {
    savingRef.current = false;
    if (alive.current) setSaving(false);
  };
  const stillHere = () => alive.current && getAuthToken() === session &&
    (!baseUrl || api.primaryBaseUrl === baseUrl);

  const saveEntry = async () => {
    if (savingRef.current || !pendingReady || loading || loadFailed || !stillHere()) return;
    setError('');
    const entry = pendingEntry ?? buildEntry();
    if (!entry) return;
    startSave();
    try {
      if (!pendingEntry) {
        try {
          await AsyncStorage.setItem(storageKey, JSON.stringify(entry));
        } catch {
          if (stillHere()) setError(t('shot.storageFailed'));
          return;
        }
        if (!stillHere()) return;
        setPendingEntry(entry);
        setNewDate(entry.date);
        setNewTime(entry.shot_time);
      }
      const item = await appendShotLog(itemId, entry);
      if (!stillHere()) return;
      if (!hasReceipt(item?.shot_logs, entry)) throw new Error('Missing shot log receipt');
      syncView(item);
      await AsyncStorage.removeItem(storageKey);
      if (!stillHere()) return;
      setPendingEntry(null);
      resetForNext();
      setStatusMessage(t('shot.synced', { count: entry.count }));
    } catch (err) {
      if (!stillHere()) return;
      const status = (err as { status?: number })?.status;
      setStatusMessage(t('shot.pendingSync'));
      if (status === 404 || status === 405) setError(t('shot.unsupportedAppend'));
    } finally { finishSave(); }
  };

  const discardPending = () => {
    if (!pendingEntry || savingRef.current) return;
    Alert.alert(t('shot.discardPending'), t('shot.discardPendingBody'), [
      { text: t('common.cancel'), style: 'cancel' },
      { text: t('shot.discardPending'), style: 'destructive', onPress: async () => {
        if (savingRef.current || !stillHere()) return;
        startSave();
        try {
          await AsyncStorage.removeItem(storageKey);
          if (stillHere()) { setPendingEntry(null); resetForNext(); }
        } catch {
          if (stillHere()) setError(t('shot.storageFailed'));
        } finally { finishSave(); }
      } },
    ]);
  };

  const removeEntryAt = (index: number) => {
    const entry = entries[index];
    if (!entry || !pendingReady || pendingEntry || savingRef.current) return;
    Alert.alert(t('shot.deleteTitle'), t('shot.deleteBody', { date: entry.date, count: entry.count }), [
      { text: t('common.cancel'), style: 'cancel' },
      { text: t('common.delete'), style: 'destructive', onPress: async () => {
        if (savingRef.current || !stillHere()) return;
        startSave();
        try {
          const raw = readRawLogs(originalShotLogs);
          raw.splice(entry._sourceIndex, 1);
          const item = await updateFilmItem(itemId, { shot_logs: JSON.stringify(raw), shot_logs_expected: originalShotLogs });
          if (!stillHere()) return;
          syncView(item);
          setStatusMessage(t('shot.deleted'));
        } catch (err) {
          if (!stillHere()) return;
          if ((err as { status?: number })?.status === 409) {
            try {
              const latest = await getFilmItem(itemId);
              if (stillHere()) syncView(latest);
            } catch {
              if (stillHere()) setError(t('shot.loadFailed'));
              return;
            }
            if (stillHere()) setError(t('shot.deleteConflict'));
          } else setError(t('shot.saveFailed'));
        } finally { finishSave(); }
      } },
    ]);
  };

  useEffect(() => navigation.addListener('beforeRemove', (event: any) => {
    if (allowLeave.current) return;
    if (savingRef.current) { event.preventDefault(); return; }
    if (!formDirty.current || pendingEntry) return;
    event.preventDefault();
    Alert.alert(t('shot.leaveTitle'), t('shot.leaveBody'), [
      { text: t('shot.stay'), style: 'cancel' },
      { text: t('shot.discard'), style: 'destructive', onPress: () => { allowLeave.current = true; navigation.dispatch(event.data.action); } },
    ]);
  }), [navigation, pendingEntry, t]);

  if (!pendingReady && error && !loading && !loadFailed) {
    return (
      <View style={[styles.center, { backgroundColor: theme.colors.background }]}>
        <Text accessibilityLiveRegion="polite">{error}</Text>
        <Button mode="contained" onPress={retryPendingStorage}>{t('common.retry')}</Button>
        <Button onPress={() => navigation.goBack()}>{t('common.close')}</Button>
      </View>
    );
  }
  if (loading || (!pendingReady && !loadFailed && !!itemId)) {
    return (
      <View style={[styles.center, { backgroundColor: theme.colors.background }]}>
        <ActivityIndicator size="large" accessibilityLabel={t('shot.loading')} />
      </View>
    );
  }

  if (!itemId || loadFailed) {
    return (
      <View style={[styles.center, { backgroundColor: theme.colors.background }]}>
        <Text accessibilityLiveRegion="polite">{t(itemId ? 'shot.loadFailed' : 'shot.missingFilm')}</Text>
        {!!itemId && <Button mode="contained" onPress={retryLoad}>{t('common.retry')}</Button>}
        <Button onPress={() => navigation.goBack()}>{t('common.close')}</Button>
      </View>
    );
  }

  const locked = saving || !!pendingEntry;
  const changeText = (setter: (value: string) => void) => (value: string) => {
    formDirty.current = true;
    setter(value);
  };
  const showMeter = () => {
    Keyboard.dismiss();
    setShowShotMode(true);
  };
  const setShotCount = (step: number) => {
    const current = Number(newShots);
    changeText(setNewShots)(String(Math.max(1, (Number.isSafeInteger(current) ? current : 0) + step)));
  };
  const rollContext = [cameraName, filmName, rollLabel || `#${itemId}`].filter(Boolean).join(' · ');
  const detailSummary = [newLens, newCaption].filter(Boolean).join(' · ');
  const changeAddress = (part: 'country' | 'city' | 'detail', value: string) => {
    if (value === ({ country: newCountry, city: newCity, detail: newDetail })[part]) return;
    formDirty.current = true;
    manualLocation.current = true;
    setNewLatitude(null);
    setNewLongitude(null);
    if (part === 'country') setNewCountry(value);
    if (part !== 'detail') setNewCity(part === 'city' ? value : '');
    setNewDetail(part === 'detail' ? value : '');
  };
  const countryChoices = countries.filter(country =>
    (country.country_name || '').toLowerCase().includes(newCountry.toLowerCase())).slice(0, 12);
  const cityChoices = cities.filter(city =>
    (city.city_name || '').toLowerCase().includes(newCity.toLowerCase())).slice(0, 12);

  return (
    <SafeAreaView edges={['bottom']} style={[styles.screen, { backgroundColor: theme.colors.background }]}>
      <KeyboardAvoidingView style={styles.screen} behavior="padding" keyboardVerticalOffset={headerHeight}
        enabled={Platform.OS !== 'android' || keyboardVisible}>
        <View style={[styles.top, { backgroundColor: theme.colors.surface, borderColor: theme.colors.outlineVariant }]}>
          <Text numberOfLines={2} accessibilityRole="header" style={[styles.rollName, { color: theme.colors.onSurface }]}>{rollContext}</Text>
          <SegmentedButtons value={tab} onValueChange={next => { Keyboard.dismiss(); setTab(next); }}
            buttons={[
              { value: 'entry', label: t('shot.addEntry'), testID: 'shot-entry-tab' },
              { value: 'history', label: t('shot.history'), testID: 'shot-history-tab' },
            ]} />
          {tab === 'history' && <Text variant="bodySmall" style={{ color: theme.colors.onSurfaceVariant }}>
            {t('shot.totalShots')} {t('shot.countUnit', { count: totalShots })} · {t('shot.daysLogged')} {t('shot.loggedDays', { count: daysLogged })}
          </Text>}
        </View>

        {tab === 'entry' ? (
          <ScrollView style={styles.screen} contentContainerStyle={styles.form} testID="shot-log-form"
            keyboardShouldPersistTaps="handled" automaticallyAdjustKeyboardInsets={false}>
            <View style={[styles.section, { backgroundColor: theme.colors.surface, borderColor: theme.colors.outlineVariant }]}>
              <View style={styles.inputRow}>
                <Text style={[styles.frame, { color: theme.colors.onSurface }]}>{t('roll.frame', { frame: totalShots + 1 })}</Text>
                <Button mode="contained-tonal" icon="camera-metering-center" compact
                  disabled={locked || !meterReady} onPress={showMeter}>{t('shot.quickMeter')}</Button>
              </View>
              <View style={styles.inputRow}>
                <TextInput mode="outlined" dense label={t('shot.count')} value={newShots} editable={!locked}
                  keyboardType="number-pad" onChangeText={changeText(setNewShots)} style={styles.field}
                  left={<TextInput.Icon icon="minus" accessibilityLabel={t('shot.decreaseCount')} forceTextInputFocus={false}
                    disabled={locked || !(Number(newShots) > 1)} onPress={() => setShotCount(-1)} />}
                  right={<TextInput.Icon icon="plus" accessibilityLabel={t('shot.increaseCount')} forceTextInputFocus={false}
                    disabled={locked} onPress={() => setShotCount(1)} />} />
              </View>
              <View style={styles.inputRow}>
                <TextInput mode="outlined" dense label={t('shot.aperture')} value={newAperture}
                  editable={!locked} keyboardType="decimal-pad" placeholder="2.8"
                  onChangeText={changeText(setNewAperture)} style={styles.field} />
                <TextInput mode="outlined" dense label={t('shot.shutter')} value={newShutter}
                  editable={!locked} placeholder="1/125" autoCapitalize="none"
                  onChangeText={changeText(setNewShutter)} style={styles.field} />
              </View>
              <View style={styles.inputRow}>
                <DatePickerField label={t('shot.date')} locale={getLanguage()} disabled={locked}
                  value={parseISODate(newDate) || new Date()} onChange={date => {
                    pinnedClock.current = true;
                    changeText(setNewDate)(toISODateString(date));
                  }} />
                <TextInput mode="outlined" dense label={t('shot.time')} value={newTime} editable={!locked}
                  placeholder="HH:MM" autoCapitalize="none" autoCorrect={false}
                  style={styles.time} onChangeText={value => {
                    pinnedClock.current = true;
                    changeText(setNewTime)(value);
                  }} />
              </View>
            </View>
            <View style={[styles.section, { backgroundColor: theme.colors.surface, borderColor: theme.colors.outlineVariant }]}>
              <View style={styles.inputRow}>
                <Button mode="text" icon="map-marker-outline" compact disabled={locked} onPress={() => { Keyboard.dismiss(); void handlePickLocation(); }}>
                  {t('shot.pickOnMap')}
                </Button>
                <Text variant="bodySmall" numberOfLines={2} style={[styles.field, { color: theme.colors.onSurfaceVariant }]}>
                  {[newCity || newCountry, newDetail].filter(Boolean).join(' · ')}
                </Text>
              </View>
              <Button icon={detailsOpen ? 'chevron-up' : 'chevron-down'} onPress={() => setDetailsOpen(value => !value)}
                accessibilityState={{ expanded: detailsOpen }} testID="shot-log-details" compact style={styles.leftButton}>
                {t('shot.moreDetails')}
              </Button>
              {!detailsOpen && !!detailSummary && <Text numberOfLines={2} variant="bodySmall" style={{ color: theme.colors.onSurfaceVariant }}>
                {detailSummary}
              </Text>}
              {detailsOpen && <>
                <TextInput mode="outlined" dense label={fixedLensInfo ? t('shot.lensFixed') : t('shot.lensLabel')}
                  value={newLens} disabled={!!fixedLensInfo} editable={!locked && !fixedLensInfo}
                  onChangeText={changeText(setNewLens)} />
                {!!fixedLensInfo && <Text variant="bodySmall" style={{ color: theme.colors.onSurfaceVariant }}>
                  {t('shot.lensAuto', { camera: cameraName || t('roll.camera') })}
                </Text>}
                {!fixedLensInfo && <Button compact mode="text" style={styles.leftButton} disabled={locked}
                  onPress={() => setShowLensOptions(value => !value)}>
                  {showLensOptions ? t('shot.hideLenses') : t('shot.pickLens', { count: nativeLenses.length + adaptedLenses.length || lensOptions.length })}
                </Button>}
                {!fixedLensInfo && showLensOptions && <>
                  {[
                    { label: [t('shot.nativeLenses'), cameraMount].filter(Boolean).join(' · '), lenses: nativeLenses, adapted: false },
                    { label: t('shot.adaptedLenses'), lenses: adaptedLenses, adapted: true },
                  ].filter(group => group.lenses.length > 0).map(group => (
                    <View key={group.label} style={styles.group}>
                      <Text variant="labelMedium">{group.label}</Text>
                      <View style={styles.choices}>
                        {group.lenses.map(lens => {
                          const name = lens.name || lens.displayName;
                          return (
                            <Button key={lens.id} compact disabled={locked} mode={name === newLens ? 'contained' : 'outlined'}
                              onPress={() => {
                                changeText(setNewLens)(name);
                                if (lens.focal_length_min && (!lens.focal_length_max || lens.focal_length_min === lens.focal_length_max)) {
                                  setNewFocalLength(String(lens.focal_length_min));
                                }
                                setShowLensOptions(false);
                              }}>
                              {group.adapted && lens.mount ? `${lens.displayName} [${lens.mount}]` : lens.displayName}
                            </Button>
                          );
                        })}
                      </View>
                    </View>
                  ))}
                  {!nativeLenses.length && !adaptedLenses.length && <View style={styles.choices}>
                    {lensOptions.map(lens => <Button key={lens} compact mode={lens === newLens ? 'contained' : 'outlined'}
                      disabled={locked} onPress={() => { changeText(setNewLens)(lens); setShowLensOptions(false); }}>{lens}</Button>)}
                  </View>}
                </>}
                <TextInput label={t('shot.focal')} mode="outlined" dense keyboardType="decimal-pad" value={newFocalLength}
                  editable={!locked && !fixedLensInfo?.focal_length} onChangeText={changeText(setNewFocalLength)} placeholder="50" />
                <View style={styles.inputRow}>
                  <TextInput label={t('shot.country')} mode="outlined" dense value={newCountry} editable={!locked}
                    onChangeText={value => changeAddress('country', value)} style={styles.field} />
                  <TextInput label={t('shot.city')} mode="outlined" dense value={newCity} editable={!locked}
                    onChangeText={value => changeAddress('city', value)} style={styles.field} />
                </View>
                <View style={styles.choices}>
                  <Button compact disabled={locked} onPress={() => setShowCountryOptions(value => !value)}>
                    {t(showCountryOptions ? 'shot.hideCountry' : 'shot.showCountry')}
                  </Button>
                  <Button compact disabled={locked || !countryCode} onPress={() => setShowCityOptions(value => !value)}>
                    {t(showCityOptions ? 'shot.hideCity' : 'shot.showCity')}
                  </Button>
                </View>
                {showCountryOptions && <View style={styles.choices}>
                  {countryChoices.map(country => <Button key={country.country_code || country.country_name} compact disabled={locked}
                    mode={newCountry === country.country_name ? 'contained' : 'outlined'} onPress={() => {
                      changeAddress('country', country.country_name);
                      setShowCountryOptions(false);
                      setShowCityOptions(true);
                    }}>{country.country_name}</Button>)}
                </View>}
                {showCityOptions && !!countryCode && <View style={styles.choices}>
                  {cityChoices.map(city => <Button key={city.id} compact disabled={locked}
                    mode={newCity === city.city_name ? 'contained' : 'outlined'} onPress={() => {
                      changeAddress('city', city.city_name);
                      setShowCityOptions(false);
                    }}>{city.city_name}</Button>)}
                </View>}
                <TextInput label={t('shot.detailLocation')} mode="outlined" dense value={newDetail}
                  editable={!locked} onChangeText={value => changeAddress('detail', value)} />
                {newLatitude != null && newLongitude != null && <Text variant="bodySmall" style={{ color: theme.colors.onSurfaceVariant }}>
                  GPS {Number(newLatitude).toFixed(5)}, {Number(newLongitude).toFixed(5)}
                </Text>}
                <TextInput label={t('shot.caption')} mode="outlined" multiline value={newCaption} editable={!locked}
                  onChangeText={changeText(setNewCaption)} placeholder={t('shot.captionHint')} />
              </>}
            </View>
          </ScrollView>
        ) : (
          <ShotHistoryList entries={entries} disabled={locked} onRemove={removeEntryAt} />
        )}

        <View style={[styles.actions, { borderTopColor: theme.colors.outlineVariant, backgroundColor: theme.colors.surface }]}>
          {!!(error || statusMessage) && <Text accessibilityLiveRegion="polite" variant="bodySmall"
            style={{ color: error ? theme.colors.error : theme.colors.onSurfaceVariant }}>{error || statusMessage}</Text>}
          {tab === 'entry' && !!pendingEntry && <Button compact onPress={discardPending} disabled={saving}>{t('shot.discardPending')}</Button>}
          <View style={styles.inputRow}>
            <Button mode="text" disabled={saving} onPress={() => navigation.goBack()}>{t('common.close')}</Button>
            {tab === 'entry' ? (
              <Button mode="contained" testID="shot-log-save" loading={saving} disabled={saving}
                style={styles.field} onPress={() => { Keyboard.dismiss(); void saveEntry(); }}>
                {pendingEntry ? t('common.retry') : t('shot.saveAndContinue')}
              </Button>
            ) : <Button mode="contained" style={styles.field} onPress={() => setTab('entry')}>{t('shot.addEntry')}</Button>}
          </View>
        </View>

        {showShotMode && <ShotModeModal visible onClose={() => setShowShotMode(false)} onUse={handleShotData}
          rollContext={rollContext} filmIso={filmIso} initialAperture={newAperture} initialShutter={newShutter}
          defaultMode={pointAndShoot ? 'ps' : 'av'} lensMaxAperture={fixedLensInfo?.max_aperture} />}
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: spacing.xl, gap: spacing.md },
  top: { borderBottomWidth: StyleSheet.hairlineWidth, paddingHorizontal: spacing.lg, paddingVertical: spacing.sm, gap: spacing.sm },
  form: { padding: spacing.md, gap: spacing.md },
  section: { borderWidth: StyleSheet.hairlineWidth, padding: spacing.md, borderRadius: radius.md, gap: spacing.sm },
  inputRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  field: { flex: 1, minWidth: 0 },
  time: { flex: 0.8 },
  frame: { flex: 1, fontFamily: 'serif', fontSize: 19, fontVariant: ['tabular-nums'] },
  rollName: { fontFamily: 'serif', fontSize: 18 },
  leftButton: { alignSelf: 'flex-start' },
  group: { gap: spacing.xs },
  choices: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.xs },
  actions: { paddingHorizontal: spacing.md, paddingVertical: spacing.sm, gap: spacing.xs, borderTopWidth: StyleSheet.hairlineWidth },
});
