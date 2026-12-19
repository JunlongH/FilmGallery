import React from 'react';
import { act, create } from 'react-test-renderer';
import * as FileSystem from 'expo-file-system/legacy';
import { calculateExposure } from '../src/components/camera/ExposureCalculations';
import { useExposureMonitor } from '../src/components/camera/ExposureMonitor';
import { meanLuma, sensorPoint } from '../src/components/camera/meterFrame';
import { exposureFromExif, readJpegExif } from '../src/components/camera/meterPhoto';

jest.mock('react-native-vision-camera', () => ({
  useFrameProcessor: (cb: any) => cb,
  runAtTargetFps: (_fps: number, cb: any) => cb(),
}));
jest.mock('react-native-worklets-core', () => ({
  useRunOnJS: (cb: any) => require('react').useCallback(cb, []),
  useSharedValue: (value: any) => require('react').useRef({ value }).current,
}));
jest.mock('expo-file-system/legacy', () => ({
  readAsStringAsync: jest.fn(),
  deleteAsync: jest.fn().mockResolvedValue(undefined),
}));

test('Exif supplies scene EV at ISO 100 and the film ISO is applied exactly once', () => {
  const ev = exposureFromExif({ ApertureValue: 4, ExposureTime: 1 / 128, ISOSpeedRatings: [200] });
  expect(ev).toEqual({ aperture: 4, iso: 200, shutterSpeed: 1 / 128, ev: 10 });
  expect(exposureFromExif({ ExposureTime: 1 / 125, ISO: 100 })).toBeNull();
  expect(calculateExposure(ev!.ev, 100, 'av', 4).shutter).toBeCloseTo(1 / 60);
  expect(calculateExposure(ev!.ev, 200, 'av', 4).shutter).toBeCloseTo(1 / 125);
});

test('manual fractional shutter values and fixed-lens program constraints survive display and logging', () => {
  expect(calculateExposure(8, 100, 'tv', '0.6').targetShutter).toBe('0.6"');
  expect(calculateExposure(8, 100, 'tv', '1.6').targetShutter).toBe('1.6"');
  expect(calculateExposure(8, 100, 'tv', '1/125 s').targetShutter).toBe('1/125');
  const flash = calculateExposure(4, 100, 'ps', null, { flashMode: 'auto', maxAperture: 6.3 });
  expect(flash).toMatchObject({ useFlash: true, aperture: 6.3, targetShutter: '1/60' });
  expect(calculateExposure(2, 100, 'ps', null, { flashMode: 'off', maxAperture: 4 }))
    .toMatchObject({ useFlash: false, aperture: 4, shutter: 4 });
});

test('spot readings map cover-cropped, rotated preview coordinates back to sensor pixels', () => {
  const point = { x: 0.25, y: 0, viewWidth: 200, viewHeight: 200 };
  const expected = { x: expect.closeTo(1 / 8), y: 0.75 };
  expect(sensorPoint(point, 400, 300, 'landscape-right', false, false)).toEqual(expected);
  expect(sensorPoint(point, 400, 300, 'landscape-left', false, true)).toEqual(expected);
  expect(sensorPoint(point, 400, 300, 'landscape-right', true, false)).toEqual({ x: expect.closeTo(1 / 8), y: 0.25 });
  expect(sensorPoint(point, 400, 300, 'landscape-left', false, false)).toEqual({ x: expect.closeTo(7 / 8), y: 0.25 });
});

test('limited shutter and aperture ranges report the exposure error in stops', () => {
  const dark = calculateExposure(0, 100, 'av', 16);
  expect(dark.shutter).toBe(30);
  expect(dark.deviationStops).toBeCloseTo(Math.log2(256 / 30));
  expect(calculateExposure(10, 100, 'tv', '1"').targetAperture).toBe(32);
  expect(calculateExposure(12, 100, 'tv', '1"').deviationStops).toBeCloseTo(-2);
  const limited = calculateExposure(5, 100, 'tv', '1/32', { maxAperture: 3.8 });
  expect(limited.targetAperture).toBe(3.8);
  expect(limited.deviationStops).toBeCloseTo(Math.log2(3.8 ** 2));
  expect(calculateExposure(5, 100, 'tv', '1/32').targetAperture).toBe(1);
});

test('samples visible luma only for padded YUV rows and BGRA pixels', () => {
  expect(meanLuma(Uint8Array.of(10, 20, 255, 255, 30, 40, 255, 255), 2, 2, 4, false)).toBe(25);
  expect(meanLuma(Uint8Array.of(0, 0, 255, 255, 0, 0, 0, 0), 1, 1, 8, true)).toBeCloseTo(54.213);
  expect(meanLuma(new Uint8Array(2), 2, 2, 4, false)).toBeNull();
});

test('JPEG parsing skips other metadata without reading the compressed image', async () => {
  const bytes = new Uint8Array(1024 * 1024);
  bytes.set([0xff, 0xd8, 0xff, 0xe2, 0xff, 0xfd]);
  const next = 65537;
  bytes.set([0xff, 0xe1, 0, 86, 69, 120, 105, 102, 0, 0], next);
  const tiff = new DataView(bytes.buffer, next + 10);
  tiff.setUint16(0, 0x4d4d); tiff.setUint16(2, 42); tiff.setUint32(4, 8);
  tiff.setUint16(8, 1); tiff.setUint16(10, 0x8769); tiff.setUint16(12, 4); tiff.setUint32(18, 24);
  tiff.setUint16(24, 3);
  for (const [at, tag, type, value] of [[26, 0x829a, 5, 62], [38, 0x829d, 5, 70], [50, 0x8827, 3, 100]]) {
    tiff.setUint16(at, tag); tiff.setUint16(at + 2, type); tiff.setUint32(at + 4, 1);
    if (type === 3) tiff.setUint16(at + 8, value); else tiff.setUint32(at + 8, value);
  }
  tiff.setUint32(62, 1); tiff.setUint32(66, 128); tiff.setUint32(70, 4); tiff.setUint32(74, 1);
  const read = jest.fn(async (at: number, length: number) => bytes.subarray(at, at + length));
  expect(exposureFromExif(await readJpegExif(read))?.ev).toBe(11);
  expect(read.mock.calls).toEqual([[0, 65536], [next, 65536]]);
});

test('a fresh sample for the selected point is required before a single capture, and its file is deleted', async () => {
  const camera = { current: { takePhoto: jest.fn().mockResolvedValue({
    path: '/tmp/reading.jpg', metadata: { '{Exif}': { ISO: 100, FNumber: 2, ExposureTime: 1 / 64 } },
  }) } };
  let monitor!: ReturnType<typeof useExposureMonitor>;
  let tree!: ReturnType<typeof create>;
  function Probe() { monitor = useExposureMonitor(jest.fn(), camera); return null; }
  await act(async () => { tree = create(<Probe />); });
  const point = { x: 0.8, y: 0.5, viewWidth: 16, viewHeight: 16 };
  const pixels = Uint8Array.from({ length: 256 }, (_, i) => i % 16 >= 8 ? 150 : 50);
  const frame = { orientation: 'portrait', width: 16, height: 16, bytesPerRow: 16, pixelFormat: 'yuv', toArrayBuffer: () => pixels.buffer };
  const processFrame = monitor.frameProcessor as unknown as (f: typeof frame) => void;
  const readBuffer = jest.spyOn(frame, 'toArrayBuffer');
  processFrame(frame);
  expect(readBuffer).not.toHaveBeenCalled();
  let result: Promise<number | null>;
  await act(async () => {
    result = monitor.triggerMeasurement({ spotPoint: point });
    monitor.setSpotPoint({ ...point, x: 0.1 });
    processFrame(frame);
    expect(await monitor.triggerMeasurement()).toBeNull();
    expect(camera.current.takePhoto).not.toHaveBeenCalled();
    monitor.setSpotPoint(point);
    processFrame(frame);
    expect(await result).toBeCloseTo(8 + Math.log2(1.5));
  });
  expect(camera.current.takePhoto).toHaveBeenCalledTimes(1);
  expect(FileSystem.deleteAsync).toHaveBeenCalledWith('file:///tmp/reading.jpg', { idempotent: true });
  await act(async () => { tree.unmount(); });
});
