import React, { useEffect, useRef, useState } from 'react';
import { AppState, FlatList, Linking, Modal, Platform, Pressable, ScrollView, StyleSheet, useWindowDimensions, View } from 'react-native';
import { ActivityIndicator, Button, Text } from 'react-native-paper';
import Slider from '@react-native-community/slider';
import { Camera, useCameraDevice, useCameraPermission } from 'react-native-vision-camera';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { MaterialCommunityIcons } from '@expo/vector-icons';
import { useGalleryPalette } from '../theme/gallery';
import { useT } from '../i18n';
import MeterLocationBadge, { useMeterLocation, type MeterLocation } from './metering/MeterLocationBadge';
import { getBestFormat } from './camera/cameraUtils';
import { getTapCoordinates } from './camera/SpotMeteringHandler';
import { useExposureMonitor } from './camera/ExposureMonitor';
import { calculateExposure, lensApertureStops, STANDARD_APERTURES, STANDARD_SHUTTERS } from './camera/ExposureCalculations';

const isoSteps = [25, 50, 64, 100, 125, 160, 200, 250, 320, 400, 500, 640, 800, 1000, 1250, 1600, 2000, 2500, 3200, 4000, 5000, 6400, 8000, 12800];
const shutterSteps = STANDARD_SHUTTERS.map(step => step.display).reverse();
const modes = ['av', 'tv', 'ps'] as const;
type Mode = typeof modes[number];
type Picker = 'iso' | 'aperture' | 'shutter' | 'maxAperture';
type Point = { x: number; y: number };
type Reading = { ev: number; capturedAt: number; generation: number; location: MeterLocation | null };
const noop = () => {};

interface Props {
  visible: boolean;
  onClose: () => void;
  onUse: (data: any) => void;
  rollContext?: string;
  filmIso?: number;
  initialAperture?: string;
  initialShutter?: string;
  defaultMode?: Mode;
  lensMaxAperture?: number | null;
}

export default function ShotModeModal({ visible, onClose, onUse, rollContext, filmIso = 400, initialAperture, initialShutter,
  defaultMode = 'av', lensMaxAperture = null }: Props) {
  const t = useT();
  const colors = useGalleryPalette();
  const styles = React.useMemo(() => createStyles(colors), [colors]);
  const insets = useSafeAreaInsets();
  const { height } = useWindowDimensions();
  const cameraRef = useRef<Camera>(null);
  const device = useCameraDevice('back');
  const { hasPermission, requestPermission } = useCameraPermission();
  const [deviceSearchExpired, setDeviceSearchExpired] = useState(false);
  const [denied, setDenied] = useState(false);
  const [foreground, setForeground] = useState(AppState.currentState !== 'background');
  const active = visible && foreground && hasPermission && !!device;
  const [started, setStarted] = useState(false);
  const [cameraError, setCameraError] = useState(false);
  const [cameraAttempt, setCameraAttempt] = useState(0);
  const [preview, setPreview] = useState({ width: 0, height: 0 });
  const meterLocation = useMeterLocation(visible && hasPermission && !!device);
  const [spot, setSpot] = useState(false);
  const supportsSpot = Platform.OS !== 'android' || !(Number(Platform.Version) < 28);
  const [target, setTarget] = useState<Point>({ x: 0.5, y: 0.5 });
  const [reading, setReading] = useState<Reading | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const capture = useRef(0);
  const inFlight = useRef(false);
  const [chosenMode, setMode] = useState<Mode | null>(null);
  const mode = chosenMode ?? defaultMode;
  const widest = Number(lensMaxAperture);
  const hasLensLimit = Number.isFinite(widest) && widest > 0;
  const [aperture, setAperture] = useState(Math.max(hasLensLimit ? widest : 0, Number(initialAperture) > 0 ? Number(initialAperture) : 5.6));
  const [shutter, setShutter] = useState(initialShutter || '1/125');
  const [iso, setIso] = useState(filmIso > 0 ? filmIso : 400);
  const [maxAperture, setMaxAperture] = useState(hasLensLimit ? widest : 2.8);
  const [flash, setFlash] = useState<'off' | 'auto' | 'on'>('off');
  const [picker, setPicker] = useState<Picker | null>(null);
  const normalZoom = device?.neutralZoom ?? 1;
  const minZoom = device?.minZoom ?? 1;
  const maxZoom = Math.min(device?.maxZoom ?? normalZoom, normalZoom * 8);
  const [zoom, setZoom] = useState(normalZoom);
  const format = React.useMemo(() => getBestFormat(device?.formats), [device?.formats]);
  const { frameProcessor, triggerMeasurement } = useExposureMonitor(noop, cameraRef, iso);
  const exposure = reading && calculateExposure(reading.ev, iso, mode, mode === 'av' ? aperture : shutter,
    { maxAperture: mode === 'ps' ? maxAperture : lensMaxAperture, flashMode: flash });
  const captureFix = reading && meterLocation.fixForReading(reading.generation, reading.capturedAt);
  useEffect(() => {
    if (captureFix && reading && reading.location !== captureFix) {
      setReading(previous => previous === reading ? { ...previous, location: captureFix } : previous);
    }
  }, [captureFix, reading]);

  useEffect(() => {
    const subscription = AppState.addEventListener('change', state => setForeground(state === 'active'));
    return () => subscription.remove();
  }, []);
  useEffect(() => {
    if (!active) { setStarted(false); setBusy(false); }
    return () => { capture.current++; inFlight.current = false; };
  }, [active, cameraAttempt]);
  useEffect(() => { setZoom(normalZoom); }, [normalZoom]);
  useEffect(() => {
    setDeviceSearchExpired(false);
    if (!visible || !foreground || !hasPermission || device) return;
    const timeout = setTimeout(() => setDeviceSearchExpired(true), 8000);
    return () => clearTimeout(timeout);
  }, [visible, foreground, hasPermission, device?.id]);

  async function measure(point = target) {
    if (!active || !started || cameraError || !cameraRef.current || inFlight.current || (spot && !preview.width)) return;
    setMode(mode);
    const sequence = ++capture.current;
    const capturedAt = Date.now();
    const generation = meterLocation.beginReading(capturedAt);
    const location = meterLocation.fixForReading(generation, capturedAt);
    inFlight.current = true;
    setBusy(true);
    setFailed(false);
    setReading(null);
    try {
      const spotPoint = spot ? { ...point, viewWidth: preview.width, viewHeight: preview.height } : null;
      const ev = await triggerMeasurement(spotPoint ? { spotPoint } : {});
      if (sequence !== capture.current) return;
      if (typeof ev === 'number' && Number.isFinite(ev)) setReading({ ev, capturedAt, generation, location });
      else setFailed(true);
    } catch {
      if (sequence === capture.current) setFailed(true);
    } finally {
      if (sequence === capture.current) {
        inFlight.current = false;
        setBusy(false);
      }
    }
  }

  function selectSpot(next: boolean) {
    if (next === spot || busy) return;
    setMode(mode);
    setSpot(next);
    setFailed(false);
    setReading(null);
  }

  const apertureSteps = picker === 'aperture' ? lensApertureStops(widest) : STANDARD_APERTURES;
  const pickValues = picker === 'iso' ? isoSteps.map(String) : picker === 'shutter' ? shutterSteps : apertureSteps.map(String);
  const selectedValue = String(picker === 'iso' ? iso : picker === 'shutter' ? shutter : picker === 'maxAperture' ? maxAperture : aperture);
  const pickerTitle = t(picker === 'iso' ? 'meter.selectIso' : picker === 'shutter' ? 'meter.selectShutter' : picker === 'maxAperture' ? 'meter.maxAperture' : 'meter.selectAperture');
  function openPicker(field: Picker) {
    setMode(mode);
    setPicker(field);
  }
  function selectValue(value: string) {
    if (picker === 'iso') setIso(Number(value));
    if (picker === 'shutter') setShutter(value);
    if (picker === 'aperture') setAperture(Number(value));
    if (picker === 'maxAperture') setMaxAperture(Number(value));
    setPicker(null);
  }
  function close() { capture.current++; onClose(); }

  return (
    <Modal visible={visible} animationType="slide" onRequestClose={close}>
      {!hasPermission || !device ? (
        <View style={styles.permission}>
          {hasPermission && !deviceSearchExpired ? <ActivityIndicator color={colors.accent} /> : <MaterialCommunityIcons name="camera-outline" color={colors.accent} size={36} />}
          <Text style={styles.permissionText}>{t(!hasPermission ? 'meter.permission' : deviceSearchExpired ? 'meter.noCamera' : 'meter.starting')}</Text>
          {!hasPermission && <Button mode="contained" buttonColor={colors.accent} textColor={colors.onAccent} onPress={async () => {
            if (denied) { await Linking.openSettings(); return; }
            try { setDenied(!(await requestPermission())); } catch { setDenied(true); }
          }}>{t(denied ? 'meter.cameraSettings' : 'meter.allowCamera')}</Button>}
          <Button textColor={colors.text} onPress={close}>{t('common.close')}</Button>
        </View>
      ) : (
        <View style={styles.screen}>
          <View style={[styles.preview, { height: height * (height < 550 ? 0.38 : 0.47) }]}
            onLayout={({ nativeEvent: { layout } }) => setPreview({ width: layout.width, height: layout.height })}>
            <Camera ref={cameraRef} key={cameraAttempt} style={StyleSheet.absoluteFill} device={device} format={format}
              photo photoQualityBalance="speed" isActive={active} zoom={zoom} resizeMode="cover" outputOrientation="preview"
              enableBufferCompression={false} pixelFormat={Platform.OS === 'ios' ? 'rgb' : 'yuv'} frameProcessor={frameProcessor}
              onStarted={() => { setStarted(true); setCameraError(false); }} onStopped={() => setStarted(false)}
              onError={() => { capture.current++; inFlight.current = false; setBusy(false); setStarted(false); setReading(null); setCameraError(true); }} />
            <Pressable style={StyleSheet.absoluteFill} testID="meter-viewfinder" accessibilityRole="button"
              accessibilityLabel={t(spot ? 'meter.spotPrompt' : 'meter.take')} disabled={!started || busy || !!picker || !preview.width}
              onPress={event => {
                const point = getTapCoordinates(event, preview.width, preview.height);
                if (spot) setTarget(point);
                void measure(spot ? point : undefined);
              }}>
              {spot && preview.width > 0 && <View pointerEvents="none" style={[styles.reticle, {
                left: target.x * preview.width - 17, top: target.y * preview.height - 17,
              }]} />}
            </Pressable>
            <View pointerEvents="box-none" style={[styles.topBar, { top: Math.max(8, insets.top + 4) }]}>
              <Pressable accessibilityRole="button" accessibilityLabel={t('common.close')} style={styles.close} onPress={close}>
                <MaterialCommunityIcons name="close" size={24} color="white" />
              </Pressable>
              <MeterLocationBadge state={meterLocation} />
            </View>
          </View>
          {rollContext ? <Text numberOfLines={1} style={styles.rollContext}>{rollContext}</Text> : null}
          <View style={styles.previewTools}>
            <View style={styles.switchRow}>
              {[false, true].map(value => <Pressable key={String(value)} testID={value ? 'meter-spot' : 'meter-average'} accessibilityRole="button"
                accessibilityState={{ selected: spot === value, disabled: busy || (value && !supportsSpot) }} disabled={busy || (value && !supportsSpot)}
                style={[styles.segment, spot === value && styles.selectedSegment, value && !supportsSpot && styles.muted]} onPress={() => selectSpot(value)}>
                <Text style={[styles.segmentText, spot === value && styles.selectedText]}>{t(value ? 'meter.spot' : 'meter.average')}</Text>
              </Pressable>)}
            </View>
            {maxZoom > minZoom && <View style={styles.zoom}>
              <Text style={styles.segmentText}>{Number((zoom / normalZoom).toFixed(1))}×</Text>
              <Slider style={styles.slider} accessibilityLabel={t('meter.zoom')} minimumValue={minZoom} maximumValue={maxZoom}
                disabled={busy} value={zoom} onValueChange={value => { setMode(mode); setZoom(value); setReading(null); setFailed(false); }}
                minimumTrackTintColor={colors.accent} maximumTrackTintColor={colors.border} thumbTintColor={colors.accent} />
            </View>}
          </View>
          <ScrollView contentContainerStyle={styles.controls} keyboardShouldPersistTaps="handled">
            <View style={styles.settings}>
              <View style={styles.switchRow}>{modes.map(value => (
                <Pressable key={value} accessibilityRole="button" accessibilityLabel={t(value === 'av' ? 'meter.av' : value === 'tv' ? 'meter.tv' : 'meter.ps')}
                  accessibilityState={{ selected: mode === value }} testID={'meter-mode-' + value}
                  style={[styles.segment, mode === value && styles.selectedSegment]}
                  onPress={() => setMode(value)}>
                  <Text style={[styles.segmentText, mode === value && styles.selectedText]}>{value === 'ps' ? 'P&S' : value === 'av' ? 'Av' : 'Tv'}</Text>
                </Pressable>))}</View>
              <Pressable testID="meter-iso" accessibilityRole="button" style={styles.iso} onPress={() => openPicker('iso')}>
                <Text style={styles.segmentText}>ISO {iso} ▾</Text>
              </Pressable>
            </View>
            <View style={styles.values}>
              {(['aperture', 'shutter'] as const).map((field, index) => {
                const editable = mode === (index ? 'tv' : 'av');
                const value = index ? (exposure?.targetShutter ?? (editable ? shutter : '—'))
                  : (exposure?.targetAperture ?? (editable ? aperture : null));
                return <Pressable key={field} testID={'meter-' + field} accessibilityRole={editable ? 'button' : undefined}
                  disabled={!editable} onPress={() => openPicker(field)} style={[styles.valueBox, index === 1 && styles.secondValue]}>
                  <Text style={styles.small}>{t(index ? 'shot.shutter' : 'shot.aperture')}{editable ? '  ▾' : ''}</Text>
                  <Text adjustsFontSizeToFit numberOfLines={1} style={[styles.value, editable && styles.editable]}>
                    {index ? value : value == null ? '—' : 'f/' + value}
                  </Text>
                </Pressable>;
              })}
            </View>
            {mode === 'ps' && <View style={styles.settings}>
              <Button compact textColor={colors.accent} disabled={hasLensLimit} onPress={() => openPicker('maxAperture')}>{t('meter.maxLabel')} f/{maxAperture}</Button>
              <Button compact textColor={colors.accent} onPress={() => { setMode(mode); setFlash(flash === 'off' ? 'auto' : flash === 'auto' ? 'on' : 'off'); }}>
                {t('meter.flash')} · {t(flash === 'on' ? 'meter.flashOn' : flash === 'auto' ? 'meter.flashAuto' : 'meter.flashOff')}
              </Button>
            </View>}
            {exposure?.useFlash && <Text style={styles.status}>{t('meter.suggestFlash')}</Text>}
            {!supportsSpot && <Text style={styles.status}>{t('meter.spotUnsupported')}</Text>}
          </ScrollView>
          <View style={[styles.footer, { paddingBottom: Math.max(10, insets.bottom + 6) }]}>
            {exposure && Math.abs(exposure.deviationStops) >= 0.3 && <Text accessibilityLiveRegion="polite" style={[styles.status, styles.editable]}>
              {t(exposure.deviationStops > 0 ? 'meter.underLimit' : 'meter.overLimit', { stops: Math.abs(exposure.deviationStops).toFixed(1) })}
            </Text>}
            <Text accessibilityLiveRegion="polite" style={styles.status}>
              {cameraError ? t('meter.cameraError') : busy ? t('meter.reading') : failed ? t('meter.unavailable')
                : reading ? [t('meter.locked', { ev: reading.ev.toFixed(1) }), t((captureFix || reading.location) ? 'meter.withPlace' : 'meter.withoutPlace')].join(' · ') : !started ? t('meter.starting')
                : t(spot ? 'meter.spotPrompt' : 'meter.measurePrompt')}
            </Text>
            <View style={styles.actions}>
              <Button mode={reading ? 'outlined' : 'contained'} testID="shot-meter-measure" style={styles.action}
                buttonColor={reading ? undefined : colors.accent} textColor={reading ? colors.text : colors.onAccent} loading={busy}
                disabled={!cameraError && (!started || busy)} onPress={() => {
                  if (cameraError) { setCameraError(false); setCameraAttempt(a => a + 1); }
                  else void measure();
                }}>{t(cameraError ? 'common.retry' : reading ? 'meter.again' : 'meter.take')}</Button>
              {reading && exposure?.isValid && <Button mode="contained" testID="shot-meter-use" style={styles.action}
                buttonColor={colors.accent} textColor={colors.onAccent} onPress={() => onUse({ f: exposure.targetAperture,
                  s: exposure.targetShutter, iso, location: captureFix ?? reading.location, capturedAt: reading.capturedAt })}>
                {t('meter.use')}
              </Button>}
            </View>
          </View>
        </View>
      )}
      {picker && <Modal visible transparent animationType="fade" onRequestClose={() => setPicker(null)}>
        <View style={styles.backdrop}>
          <Pressable accessibilityLabel={t('common.close')} style={StyleSheet.absoluteFill} onPress={() => setPicker(null)} />
          <View style={styles.picker}>
            <View style={styles.settings}><Text style={styles.pickerTitle}>{pickerTitle}</Text>
              <Button textColor={colors.accent} onPress={() => setPicker(null)}>{t('common.close')}</Button></View>
            <FlatList data={pickValues} keyExtractor={item => item} initialScrollIndex={Math.max(0, pickValues.indexOf(selectedValue) - 2)}
              getItemLayout={(_, index) => ({ length: 46, offset: 46 * index, index })}
              renderItem={({ item }) => <Pressable accessibilityRole="button" accessibilityState={{ selected: selectedValue === item }}
                style={styles.option} onPress={() => selectValue(item)}>
                <Text style={[styles.optionText, selectedValue === item && styles.editable]}>{item}</Text>
                {item === selectedValue && <MaterialCommunityIcons name="check" size={18} color={colors.accent} />}
              </Pressable>} />
          </View>
        </View>
      </Modal>}
    </Modal>
  );
}

const createStyles = (colors: ReturnType<typeof useGalleryPalette>) => StyleSheet.create({
  rollContext: { fontSize: 13, fontWeight: '600', paddingHorizontal: 16, paddingTop: 8, color: colors.text, backgroundColor: colors.surface },
  screen: { flex: 1, backgroundColor: colors.background },
  permission: { flex: 1, backgroundColor: colors.background, alignItems: 'center', justifyContent: 'center', gap: 14, padding: 28 },
  permissionText: { color: colors.text, textAlign: 'center', fontSize: 16, lineHeight: 24 },
  preview: { backgroundColor: '#090b0a', overflow: 'hidden' },
  topBar: { position: 'absolute', left: 12, right: 12, flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-start', gap: 10 },
  close: { width: 44, height: 44, borderRadius: 22, alignItems: 'center', justifyContent: 'center', backgroundColor: '#171918cf' },
  reticle: { position: 'absolute', width: 34, height: 34, borderRadius: 17, borderWidth: 2, borderColor: '#FFD36A', backgroundColor: '#0002' },
  previewTools: { paddingVertical: 5, paddingHorizontal: 12, backgroundColor: colors.surface, flexDirection: 'row', alignItems: 'center', gap: 10 },
  switchRow: { flexDirection: 'row', alignItems: 'center', backgroundColor: colors.mutedSurface, borderRadius: 10, padding: 2 },
  segment: { minHeight: 44, minWidth: 40, paddingHorizontal: 10, borderRadius: 8, alignItems: 'center', justifyContent: 'center' },
  selectedSegment: { backgroundColor: colors.accent },
  segmentText: { color: colors.text, fontSize: 14, fontWeight: '600' },
  selectedText: { color: colors.onAccent },
  muted: { opacity: 0.35 },
  zoom: { flex: 1, flexDirection: 'row', alignItems: 'center', backgroundColor: colors.mutedSurface, paddingHorizontal: 10, borderRadius: 10 },
  slider: { flex: 1, height: 44 },
  controls: { flexGrow: 1, justifyContent: 'center', paddingHorizontal: 16, paddingVertical: 12, gap: 10 },
  settings: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 6 },
  iso: { minHeight: 44, paddingHorizontal: 14, justifyContent: 'center', backgroundColor: colors.mutedSurface, borderRadius: 10 },
  values: { flexDirection: 'row', paddingVertical: 12, backgroundColor: colors.surface, borderRadius: 12 },
  valueBox: { flex: 1, minWidth: 0, justifyContent: 'center', paddingHorizontal: 16, minHeight: 54 },
  secondValue: { borderLeftWidth: StyleSheet.hairlineWidth, borderColor: colors.border },
  small: { fontSize: 13, color: colors.secondary },
  value: { fontSize: 28, fontWeight: '500', color: colors.text, fontVariant: ['tabular-nums'] },
  editable: { color: colors.accent },
  footer: { gap: 6, paddingHorizontal: 16, paddingTop: 6, backgroundColor: colors.background },
  status: { color: colors.secondary, fontSize: 13, textAlign: 'center' },
  actions: { flexDirection: 'row', gap: 8 },
  action: { flex: 1 },
  backdrop: { flex: 1, backgroundColor: '#0009', alignItems: 'center', justifyContent: 'center', padding: 24 },
  picker: { borderRadius: 16, padding: 16, backgroundColor: colors.surface, maxHeight: '75%', width: '100%', maxWidth: 380, flexShrink: 1 },
  pickerTitle: { color: colors.text, fontSize: 18, fontWeight: '600' },
  option: { height: 46, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 12 },
  optionText: { color: colors.text, fontSize: 15, fontVariant: ['tabular-nums'] },
});
