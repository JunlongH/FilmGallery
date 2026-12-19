import React from 'react';
import { FlatList, Modal } from 'react-native';
import TestRenderer, { act } from 'react-test-renderer';
import { Button, PaperProvider } from 'react-native-paper';
import { Camera } from 'react-native-vision-camera';
import ShotModeModal from '../src/components/ShotModeModal';
import { calculateExposure } from '../src/components/camera/ExposureCalculations';
import locationService from '../src/services/locationService.native';
import { t } from '../src/i18n';

const mockMeasure = jest.fn();
const mockFocus = jest.fn().mockResolvedValue(undefined);
const mockSpot = jest.fn();
let mockCameraPermission = true;
let mockPreviewEV = 13;
jest.mock('react-native-vision-camera', () => {
  const React = require('react');
  return {
    Camera: React.forwardRef((_: any, ref: any) => {
      React.useImperativeHandle(ref, () => ({ focus: mockFocus }));
      return null;
    }),
    useCameraDevice: () => ({ formats: [], minZoom: 1, maxZoom: 4, supportsFocus: true }),
    useCameraPermission: () => ({ hasPermission: mockCameraPermission, requestPermission: jest.fn() }),
  };
});
jest.mock('react-native-safe-area-context', () => ({
  ...jest.requireActual('react-native-safe-area-context'),
  useSafeAreaInsets: () => ({ top: 0, left: 0, bottom: 0, right: 0 }),
}));
jest.mock('../src/components/camera/ExposureMonitor', () => ({
  useExposureMonitor: () => ({ exposureData: { ev: mockPreviewEV }, triggerMeasurement: mockMeasure, setSpotPoint: mockSpot }),
}));
jest.mock('../src/services/locationService.native', () => ({
  getLocation: jest.fn().mockResolvedValue({ success: false }),
  openLocationSettings: jest.fn(),
  clearCache: jest.fn(),
}));
jest.mock('@react-native-community/slider', () => () => null);

test('using a locked EV of zero returns the measured exposure even when the preview changes', async () => {
  const onUse = jest.fn();
  const render = () => <PaperProvider><ShotModeModal visible onClose={jest.fn()} onUse={onUse} filmIso={400} /></PaperProvider>;
  mockMeasure.mockResolvedValue(0);
  let screen!: TestRenderer.ReactTestRenderer;
  await act(async () => { screen = TestRenderer.create(render()); });
  expect(screen.root.findAllByProps({ testID: 'shot-meter-measure' })[0].props.disabled).toBe(true);
  await act(async () => { screen.root.findByType(Camera).props.onStarted?.(); });
  await act(async () => { await screen.root.findAllByProps({ testID: 'shot-meter-measure' })[0].props.onPress(); });
  mockPreviewEV = 16;
  await act(async () => { screen.update(render()); });
  await act(async () => {
    screen.root.findAllByType(Button).find(b => b.props.testID === 'shot-meter-use')!.props.onPress();
  });
  const expected = calculateExposure(0, 400, 'av', 5.6);
  expect(onUse).toHaveBeenCalledWith(expect.objectContaining({ f: expected.targetAperture, s: expected.targetShutter, iso: 400 }));
  await act(async () => { screen.unmount(); });
});

test('spot sampling uses the selected preview coordinates, reuses the target and keeps the reading when switching exposure priority', async () => {
  mockMeasure.mockClear().mockResolvedValue(9);
  const onUse = jest.fn();
  let screen!: TestRenderer.ReactTestRenderer;
  await act(async () => {
    screen = TestRenderer.create(<PaperProvider><ShotModeModal visible onClose={jest.fn()} onUse={onUse} initialShutter="1/60" /></PaperProvider>);
  });
  const control = (id: string) => screen.root.findAllByProps({ testID: id })[0];
  await act(async () => {
    screen.root.findByType(Camera).props.onStarted?.();
    const preview = screen.root.findByType(Camera).parent!;
    preview.props.onLayout({ nativeEvent: { layout: { width: 320, height: 250 } } });
    control('meter-spot').props.onPress();
  });
  await act(async () => {
    control('meter-viewfinder').props.onPress({ nativeEvent: { locationX: 240, locationY: 75 } });
  });
  expect(mockFocus).not.toHaveBeenCalled();
  expect(mockMeasure).toHaveBeenCalledWith({ spotPoint: { x: 0.75, y: 0.3, viewWidth: 320, viewHeight: 250 } });
  await act(async () => { control('shot-meter-measure').props.onPress(); });
  expect(mockMeasure.mock.calls[1]).toEqual(mockMeasure.mock.calls[0]);
  await act(async () => { control('meter-mode-tv').props.onPress(); });
  await act(async () => { control('shot-meter-use').props.onPress(); });
  expect(mockMeasure).toHaveBeenCalledTimes(2);
  expect(onUse).toHaveBeenCalledWith(expect.objectContaining({ s: '1/60', capturedAt: expect.any(Number) }));
  expect(onUse.mock.calls[0][0]).not.toHaveProperty('focal_length');
  await act(async () => { screen.unmount(); });
});

test('a fixed lens allows all three modes and limits Av choices and Tv readings to its widest aperture', async () => {
  mockMeasure.mockResolvedValue(4);
  const onUse = jest.fn();
  let screen!: TestRenderer.ReactTestRenderer;
  await act(async () => {
    screen = TestRenderer.create(<PaperProvider><ShotModeModal visible onClose={jest.fn()} onUse={onUse}
      initialAperture="1.4" initialShutter="1/125" lensMaxAperture={2.8} /></PaperProvider>);
  });
  const control = (id: string) => screen.root.findAllByProps({ testID: id })[0];
  const press = (id: string) => act(async () => { control(id).props.onPress(); });
  expect(control('meter-mode-av').props.accessibilityState.selected).toBe(true);
  await press('meter-aperture');
  expect(screen.root.findByType(FlatList).props.data[0]).toBe('2.8');
  await act(async () => { screen.root.findAllByType(Modal).at(-1)!.props.onRequestClose(); });
  await act(async () => { screen.root.findByType(Camera).props.onStarted?.(); });
  await press('shot-meter-measure');
  await press('shot-meter-use');
  expect(onUse).toHaveBeenLastCalledWith(expect.objectContaining({ f: 2.8 }));
  for (const mode of ['ps', 'tv']) {
    expect(control('meter-mode-' + mode).props.disabled).toBeFalsy();
    await press('meter-mode-' + mode);
    expect(control('meter-mode-' + mode).props.accessibilityState.selected).toBe(true);
  }
  await press('shot-meter-use');
  expect(onUse).toHaveBeenLastCalledWith(expect.objectContaining({ f: 2.8, s: '1/125' }));
  await act(async () => { screen.unmount(); });
});

test.each([
  [null, 'ps'], ['meter-mode-tv', 'tv'], ['meter-aperture', 'av'], ['shot-meter-measure', 'av'],
])('late P&S metadata respects meter interaction %s and selects %s', async (action, expectedMode) => {
  const render = (defaultMode: 'ps' | 'av') => <PaperProvider><ShotModeModal visible onClose={jest.fn()}
    onUse={jest.fn()} defaultMode={defaultMode} /></PaperProvider>;
  let screen!: TestRenderer.ReactTestRenderer;
  await act(async () => { screen = TestRenderer.create(render('av')); });
  const control = (id: string) => screen.root.findAllByProps({ testID: id })[0];
  await act(async () => { screen.root.findByType(Camera).props.onStarted?.(); });
  if (action) await act(async () => { control(action).props.onPress(); });
  await act(async () => { screen.update(render('ps')); });
  expect(control('meter-mode-' + expectedMode).props.accessibilityState.selected).toBe(true);
  await act(async () => { screen.unmount(); });
});

test('the camera permission screen allows system Back without requesting a location', async () => {
  mockCameraPermission = false;
  jest.mocked(locationService.getLocation).mockClear();
  const onClose = jest.fn();
  let screen!: TestRenderer.ReactTestRenderer;
  await act(async () => {
    screen = TestRenderer.create(<PaperProvider><ShotModeModal visible onClose={onClose} onUse={jest.fn()} /></PaperProvider>);
  });
  expect(locationService.getLocation).not.toHaveBeenCalled();
  screen.root.findByType(Modal).props.onRequestClose();
  expect(onClose).toHaveBeenCalledTimes(1);
  await act(async () => { screen.unmount(); });
  mockCameraPermission = true;
});

test('refreshing GPS after locking a reading keeps the captured coordinates until the next measurement', async () => {
  const timestamp = Date.now();
  for (const latitude of [22.3, 23.1]) {
    jest.mocked(locationService.getLocation).mockResolvedValueOnce({
      success: true, precision: 'precise', source: 'native', timestamp,
      coords: { latitude, longitude: 114.1, accuracy: 8, altitude: null },
      geocode: undefined,
    });
  }
  mockMeasure.mockResolvedValue(12);
  const onUse = jest.fn();
  let screen!: TestRenderer.ReactTestRenderer;
  await act(async () => {
    screen = TestRenderer.create(<PaperProvider><ShotModeModal visible onClose={jest.fn()} onUse={onUse} /></PaperProvider>);
  });
  const press = (id: string) => act(async () => { screen.root.findAllByProps({ testID: id })[0].props.onPress(); });
  await act(async () => { screen.root.findByType(Camera).props.onStarted?.(); });
  await press('shot-meter-measure');
  await act(async () => {
    screen.root.findAllByProps({ accessibilityLabel: t('meter.refreshLocation') })[0].props.onPress();
  });
  await press('shot-meter-use');
  expect(onUse.mock.calls[0][0].location.latitude).toBe(22.3);
  await press('shot-meter-measure');
  await press('shot-meter-use');
  expect(onUse.mock.calls[1][0].location.latitude).toBe(23.1);
  await act(async () => { screen.unmount(); });
});
