import { useCallback, useEffect, useRef, useState } from 'react';
import { Platform } from 'react-native';
import { useFrameProcessor, runAtTargetFps } from 'react-native-vision-camera';
import { useRunOnJS, useSharedValue } from 'react-native-worklets-core';
import * as FileSystem from 'expo-file-system/legacy';
import { meanLuma, sensorPoint, type MeterPoint } from './meterFrame';
import { exposureFromExif, readJpegExif } from './meterPhoto';

interface FrameSample {
  capturedAt: number;
  avgBrightness: number;
  spotBrightness: number | null;
  point: MeterPoint | null;
}

function matches(sample: FrameSample | null, point: MeterPoint, since: number) {
  return !!sample?.point && sample.capturedAt >= since && sample.spotBrightness != null &&
    sample.point.x === point.x && sample.point.y === point.y &&
    sample.point.viewWidth === point.viewWidth && sample.point.viewHeight === point.viewHeight;
}

async function photoExposure(camera: any) {
  const photo = await camera.takePhoto({ flash: 'off', enableShutterSound: false });
  const uri = photo.path ? (photo.path.startsWith('file://') ? photo.path : `file://${photo.path}`) : null;
  try {
    const embedded = exposureFromExif(photo.metadata?.['{Exif}'] ?? photo.metadata);
    if (embedded || !uri) return embedded;
    const exif = await readJpegExif(async (position, length) => {
      const block = await FileSystem.readAsStringAsync(uri, { encoding: 'base64', position, length });
      return Uint8Array.from(atob(block), c => c.charCodeAt(0));
    });
    return exposureFromExif(exif);
  } finally {
    if (uri) await FileSystem.deleteAsync(uri, { idempotent: true }).catch(() => {});
  }
}

export function useExposureMonitor(onExposureUpdate: (data: any) => void, cameraRef: any, _filmIso = 100) {
  const [exposureData, setExposureData] = useState<any>(null);
  const callbackRef = useRef(onExposureUpdate);
  const lastSample = useRef<FrameSample | null>(null);
  const pendingSample = useRef<((sample: FrameSample | null) => void) | null>(null);
  const busy = useRef(false);
  const mounted = useRef(true);
  const spotPointRef = useSharedValue<MeterPoint | null>(null);
  const ios = Platform.OS === 'ios';

  useEffect(() => { callbackRef.current = onExposureUpdate; }, [onExposureUpdate]);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      pendingSample.current?.(null);
    };
  }, []);

  const onFrame = useRunOnJS((sample: FrameSample) => {
    if (!mounted.current) return;
    lastSample.current = sample;
    pendingSample.current?.(sample);
    callbackRef.current({ frameNumber: sample.capturedAt, brightness: sample.spotBrightness ?? sample.avgBrightness, fpActive: true });
  }, []);
  const frameProcessor = useFrameProcessor(frame => {
    'worklet';
    if (!spotPointRef.value) return;
    runAtTargetFps(5, () => {
      'worklet';
      try {
        const bgra = ios && frame.pixelFormat === 'rgb';
        if (!bgra && frame.pixelFormat !== 'yuv') return;
        const { width, height, bytesPerRow } = frame;
        const data = new Uint8Array(frame.toArrayBuffer());
        const avgBrightness = meanLuma(data, width, height, bytesPerRow, bgra);
        if (avgBrightness == null) return;
        const point = spotPointRef.value;
        let spotBrightness = null;
        if (point && point.viewWidth > 0 && point.viewHeight > 0) {
          const sensor = sensorPoint(point, width, height, frame.orientation, frame.isMirrored, ios);
          spotBrightness = meanLuma(data, width, height, bytesPerRow, bgra, sensor);
        }
        onFrame({ capturedAt: Date.now(), avgBrightness, spotBrightness, point });
      } catch {}
    });
  }, [ios, onFrame, spotPointRef]);

  const setSpotPoint = useCallback((point: MeterPoint | null) => { spotPointRef.value = point; }, [spotPointRef]);
  const triggerMeasurement = useCallback(async (options: { spotPoint?: MeterPoint } = {}) => {
    const camera = cameraRef.current;
    if (!camera || busy.current) return null;
    busy.current = true;
    try {
      const point = options.spotPoint;
      let sample = lastSample.current;
      if (point) {
        const since = Date.now();
        setSpotPoint(point);
        sample = await new Promise<FrameSample | null>(resolve => {
          const finish = (value: FrameSample | null) => {
            clearTimeout(timer);
            pendingSample.current = null;
            resolve(value);
          };
          const timer = setTimeout(() => finish(null), 1200);
          pendingSample.current = value => {
            if (!value || matches(value, point, since)) finish(value);
          };
        });
        if (!sample || sample.spotBrightness == null || sample.spotBrightness <= 0 || sample.avgBrightness <= 0) return null;
      }
      const reading = await photoExposure(camera);
      if (!reading || !mounted.current) return null;
      const adjustment = point && sample?.spotBrightness ? Math.log2(sample.spotBrightness / sample.avgBrightness) : 0;
      const ev = reading.ev + adjustment;
      const data = { ...reading, ev, source: point ? 'spot' : 'exif',
        frameNumber: Date.now(), brightness: sample?.spotBrightness ?? sample?.avgBrightness, fpActive: true };
      setExposureData(data);
      callbackRef.current(data);
      return ev;
    } catch (error) {
      if (__DEV__) console.warn('[ExposureMonitor] Measurement failed:', error);
      return null;
    } finally {
      setSpotPoint(null);
      busy.current = false;
    }
  }, [cameraRef, setSpotPoint]);

  return { frameProcessor, exposureData, currentEV: exposureData?.ev ?? null, triggerMeasurement, spotPointRef, setSpotPoint };
}

/**
 * Format exposure parameters for display
 */
export function formatExposureParams(params: any) {
  if (!params) return null;

  const { iso, shutterSpeed, aperture, ev, brightness } = params;

  let shutterDisplay = '--';
  if (shutterSpeed && shutterSpeed < 1) {
    const denominator = Math.round(1 / shutterSpeed);
    shutterDisplay = `1/${denominator}`;
  } else if (shutterSpeed) {
    shutterDisplay = `${shutterSpeed.toFixed(1)}s`;
  }

  return {
    iso: iso ? `ISO ${Math.round(iso)}` : 'ISO --',
    shutter: shutterDisplay,
    aperture: aperture ? `f/${aperture.toFixed(1)}` : 'f/--',
    ev: ev !== null && ev !== undefined ? `EV ${ev.toFixed(1)}` : 'EV --',
    brightness: brightness !== undefined ? `Lum ${brightness.toFixed(0)}` : ''
  };
}
