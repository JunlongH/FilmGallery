import React from 'react';
import { Alert } from 'react-native';
import { act, create } from 'react-test-renderer';
import { Button, PaperProvider, SegmentedButtons, TextInput } from 'react-native-paper';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { uuid } from 'expo-modules-core';
import ShotLogScreen from '../src/screens/shooting/ShotLogScreen';
import ShotHistoryList from '../src/screens/shooting/ShotHistoryList';
import ShotModeModal from '../src/components/ShotModeModal';
import DatePickerField from '../src/components/DatePickerField';
import { getCamera, getCompatibleLenses } from '../src/api/equipment';
import { pendingShotKey } from '../src/screens/shooting/pendingShot';
import { t } from '../src/i18n';

const mockGet = jest.fn();
const mockAppend = jest.fn();
const mockUpdate = jest.fn();
const mockNav = { setOptions: jest.fn(), goBack: jest.fn(), dispatch: jest.fn(), addListener: jest.fn((_name: string, _cb: any) => () => {}) };
jest.mock('../src/api/filmItems', () => ({
  getFilmItem: (...args: any[]) => mockGet(...args),
  appendShotLog: (...args: any[]) => mockAppend(...args),
  updateFilmItem: (...args: any[]) => mockUpdate(...args),
  getCountries: jest.fn().mockResolvedValue([]), searchLocations: jest.fn().mockResolvedValue([]), getFilms: jest.fn().mockResolvedValue([]),
}));
jest.mock('../src/api/equipment', () => ({
  getLenses: jest.fn().mockResolvedValue([]), getCompatibleLenses: jest.fn(), getCamera: jest.fn().mockResolvedValue({}),
}));
jest.mock('../src/context/LocationPickerContext', () => ({ useLocationPicker: () => ({ pickLocation: jest.fn() }) }));
jest.mock('../src/components/ShotModeModal', () => () => null);
jest.mock('../src/components/DatePickerField', () => () => null);

let tree: any;
let nextId = 0;
let logs: any[];
beforeAll(() => {
  jest.spyOn(uuid, 'v5').mockImplementation((name: string) => require('crypto').createHash('sha256').update(name).digest('hex'));
  jest.spyOn(uuid, 'v4').mockImplementation(() => 'shot-' + ++nextId);
  jest.spyOn(Alert, 'alert').mockImplementation(() => {});
});
beforeEach(async () => {
  jest.clearAllMocks();
  await AsyncStorage.clear();
  logs = [];
  mockGet.mockImplementation(async () => ({ shot_logs: JSON.stringify(logs) }));
  mockAppend.mockImplementation(async (_, entry) => {
    if (!logs.some(row => row._id === entry._id)) logs.push(entry);
    return { shot_logs: JSON.stringify(logs) };
  });
});
afterEach(async () => { if (tree) await act(async () => tree.unmount()); tree = null; });
afterAll(() => jest.restoreAllMocks());

async function open(id = 1, autoOpenShotMode = false) {
  await act(async () => { tree = create(<PaperProvider><ShotLogScreen route={{ params: { itemId: id, autoOpenShotMode } }} navigation={mockNav} /></PaperProvider>); });
}
const input = (key: 'shot.count' | 'shot.time' | 'shot.aperture') =>
  tree.root.findAllByType(TextInput).find((node: any) => node.props.label === t(key));
const saveButton = () => tree.root.findAllByType(Button).find((node: any) => node.props.testID === 'shot-log-save');
async function clickSave() { await act(async () => { saveButton().props.onPress(); }); }
async function setInput(key: 'shot.count' | 'shot.time' | 'shot.aperture', value: string) {
  await act(async () => input(key).props.onChangeText(value));
}
function back() {
  const event = { preventDefault: jest.fn(), data: { action: {} } };
  mockNav.addListener.mock.calls.at(-1)![1](event);
  return event;
}

test('unreadable history can be retried and the latest legacy capture supplies the defaults', async () => {
  mockGet.mockResolvedValueOnce({ shot_logs: '{broken' }).mockResolvedValueOnce({ shot_logs: JSON.stringify([
    { date: '2026-12-01', shot_time: '14:10', count: 1, aperture: 8, shutter_speed: 2 },
    null,
    { date: '2026-12-01', shot_time: '8:20', count: 1, aperture: 4 },
  ]) });
  await open();
  expect(saveButton()).toBeUndefined();
  const retry = tree.root.findAllByType(Button).find((node: any) => node.props.children === t('common.retry'));
  await act(async () => { retry.props.onPress(); });
  expect(input('shot.aperture').props.value).toBe('8');
  await clickSave();
  expect(mockAppend.mock.calls[0][1].shutter_speed).toBe('2');
});

test('validates counts, clock and aperture, protects unsubmitted input, then records a single entry', async () => {
  await open();
  expect(back().preventDefault).not.toHaveBeenCalled();
  await setInput('shot.count', '-1');
  expect(back().preventDefault).toHaveBeenCalled();
  await clickSave();
  await setInput('shot.count', '2');
  await setInput('shot.time', '25:10');
  await clickSave();
  await setInput('shot.time', '08:15');
  await setInput('shot.aperture', '0');
  await clickSave();
  expect(mockAppend).not.toHaveBeenCalled();
  await setInput('shot.aperture', '2.8');
  await act(async () => { saveButton().props.onPress(); saveButton().props.onPress(); });
  expect(mockAppend).toHaveBeenCalledTimes(1);
  expect(logs[0]).toMatchObject({ count: 2, shot_time: '08:15', aperture: 2.8 });
  expect(input('shot.count').props.value).toBe('1');
  expect(back().preventDefault).not.toHaveBeenCalled();
  expect(mockUpdate).not.toHaveBeenCalled();
});

test('idle defaults follow local midnight, while a hand-entered date and a meter reading retain their capture time', async () => {
  jest.useFakeTimers({ now: new Date(2026, 3, 5, 23, 59, 55), doNotFake: ['nextTick', 'setImmediate'] });
  try {
    await open();
    await act(async () => { jest.advanceTimersByTime(66_000); });
    expect(input('shot.time').props.value).toBe('00:01');
    await clickSave();
    expect(logs[0]).toMatchObject({ date: '2026-04-06', shot_time: '00:01' });
    await act(async () => tree.root.findByType(DatePickerField).props.onChange(new Date(2025, 8, 22)));
    await setInput('shot.time', '04:32');
    await act(async () => { jest.advanceTimersByTime(60_000); });
    await clickSave();
    expect(logs[1]).toMatchObject({ date: '2025-09-22', shot_time: '04:32' });
    const meter = tree.root.findAllByType(Button).find((b: any) => b.props.children === t('shot.quickMeter'));
    await act(async () => meter.props.onPress());
    await act(async () => tree.root.findByType(ShotModeModal).props.onUse({ f: 2.8, iso: 800, capturedAt: new Date(2026, 3, 6, 0, 0, 12).getTime() }));
    await act(async () => { jest.advanceTimersByTime(60_000); });
    await clickSave();
    expect(logs[2]).toMatchObject({ date: '2026-04-06', shot_time: '00:00', iso: 800 });
  } finally {
    if (tree) await act(async () => tree.unmount());
    tree = null;
    jest.useRealTimers();
  }
});

test('restores an interrupted submission for the same roll and retries the identical payload', async () => {
  mockAppend.mockRejectedValueOnce(new Error('offline'));
  await open();
  await setInput('shot.count', '3');
  await clickSave();
  const attempted = mockAppend.mock.calls[0][1];
  expect(input('shot.count').props.editable).toBe(false);
  expect(back().preventDefault).not.toHaveBeenCalled();
  await act(async () => tree.unmount());
  await open(2);
  expect(input('shot.count').props.value).toBe('1');
  await act(async () => tree.unmount());
  await open();
  expect(input('shot.count').props.value).toBe('3');
  await clickSave();
  expect(mockAppend.mock.calls[1][1]).toEqual(attempted);
  expect(await AsyncStorage.getItem(pendingShotKey('', null, 1))).toBeNull();
});

test('reconciles a lost response after reopening instead of adding the same shot again', async () => {
  mockAppend.mockImplementationOnce(async (_, entry) => { logs.push(entry); throw new Error('timeout'); });
  await open();
  await clickSave();
  await act(async () => tree.unmount());
  await open();
  expect(mockAppend).toHaveBeenCalledTimes(1);
  expect(input('shot.count').props.editable).toBe(true);
  expect(await AsyncStorage.getItem(pendingShotKey('', null, 1))).toBeNull();
  await clickSave();
  expect(logs).toHaveLength(2);
  expect(logs[0]._id).not.toBe(logs[1]._id);
});

test.each([
  ['Rangefinder', 'av'], ['P&S', 'ps'], ['Point-and-Shoot', 'ps'], [undefined, 'av'],
])('fixed-lens camera type %s supplies the %s meter default', async (type, expected) => {
  mockGet.mockResolvedValueOnce({ shot_logs: null, camera_equip_id: 8 });
  jest.mocked(getCamera).mockResolvedValueOnce({ id: 8, type });
  jest.mocked(getCompatibleLenses).mockResolvedValueOnce({ fixed_lens: true, focal_length: 40, max_aperture: 2.8 });
  await open(1, true);
  expect(tree.root.findByType(ShotModeModal).props).toMatchObject({ defaultMode: expected, lensMaxAperture: 2.8 });
});

test('an unavailable camera type never blocks opening the meter', async () => {
  mockGet.mockResolvedValueOnce({ shot_logs: null, camera_equip_id: 8 });
  let fail!: (error: Error) => void;
  jest.mocked(getCamera).mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }));
  jest.mocked(getCompatibleLenses).mockResolvedValueOnce({ fixed_lens: true, focal_length: 40, max_aperture: 2.8 });
  await open(1, true);
  expect(tree.root.findByType(ShotModeModal).props.defaultMode).toBe('av');
  await act(async () => fail(new Error('offline')));
  expect(tree.root.findByType(ShotModeModal).props.lensMaxAperture).toBe(2.8);
});

test('opening the quick meter with a pending shot keeps its original lens when equipment arrives late', async () => {
  const pending = {
    _id: 'pending', count: 3, date: '2026-04-05', shot_time: '08:00', lens: 'Original lens',
    aperture: 4, focal_length: 28, shutter_speed: '1/125', country: '', city: '',
    detail_location: '', caption: 'trip', latitude: null, longitude: null,
  };
  await AsyncStorage.setItem(pendingShotKey('', null, 1), JSON.stringify(pending));
  mockGet.mockResolvedValueOnce({ shot_logs: null, camera_equip_id: 8 });
  let resolveCamera!: (camera: any) => void;
  (getCompatibleLenses as jest.Mock).mockImplementationOnce(() => new Promise(resolve => { resolveCamera = resolve; }));
  await open(1, true);
  await act(async () => resolveCamera({ fixed_lens: true, focal_length: 42 }));
  expect(tree.root.findAllByType(ShotModeModal)).toHaveLength(0);
  const details = tree.root.findAllByType(Button).find((b: any) => b.props.testID === 'shot-log-details');
  await act(async () => details.props.onPress());
  const lens = tree.root.findAllByType(TextInput).find((b: any) => b.props.label === t('shot.lensFixed'));
  expect(lens.props.value).toBe('Original lens');
  await clickSave();
  expect(mockAppend).toHaveBeenCalledWith(1, pending);
  expect(tree.root.findAllByType(ShotModeModal)).toHaveLength(0);
});

test('a local persistence failure does not send an untracked entry', async () => {
  await open();
  (AsyncStorage.setItem as jest.Mock).mockRejectedValueOnce(new Error('disk full'));
  await setInput('shot.count', '4');
  await clickSave();
  expect(mockAppend).not.toHaveBeenCalled();
  expect(input('shot.count').props.value).toBe('4');
  await clickSave();
  expect(logs[0].count).toBe(4);
});

test('deletion requires confirmation and version match and preserves hidden or legacy records', async () => {
  logs = [{ date: '2025-01-30', count: 0, old: true }, { date: '2025-02-01', shots: 2, source: 'watch' }, { date: '2025-02-02', count: 1 }];
  const initial = JSON.stringify(logs);
  await open();
  await act(async () => tree.root.findByType(SegmentedButtons).props.onValueChange('history'));
  const remove = () => tree.root.findByType(ShotHistoryList).props.onRemove(0);
  const confirm = () => (Alert.alert as jest.Mock).mock.calls.at(-1)[2].find((b: any) => b.style === 'destructive').onPress();
  remove();
  expect(mockUpdate).not.toHaveBeenCalled();
  const otherShot = { _id: 'watch2', date: '2025-02-03', count: 1 };
  logs.push(otherShot);
  mockUpdate.mockRejectedValueOnce(Object.assign(new Error('changed'), { status: 409 }));
  await act(async () => { await confirm(); });
  expect(mockUpdate.mock.calls[0][1].shot_logs_expected).toBe(initial);
  expect(tree.root.findByType(ShotHistoryList).props.entries).toHaveLength(3);
  remove();
  mockUpdate.mockImplementationOnce(async (_, patch) => ({ shot_logs: patch.shot_logs }));
  await act(async () => { await confirm(); });
  const patch = mockUpdate.mock.calls[1][1];
  expect(patch.shot_logs_expected).toBe(JSON.stringify(logs));
  expect(JSON.parse(patch.shot_logs)).toEqual([logs[0], logs[2], otherShot]);
});
