import React from 'react';
import { ScrollView } from 'react-native';
import TestRenderer, { act } from 'react-test-renderer';
import { Button, IconButton, PaperProvider, SegmentedButtons, TextInput } from 'react-native-paper';
import ShotLogScreen from '../src/screens/shooting/ShotLogScreen';
import ShotHistoryList from '../src/screens/shooting/ShotHistoryList';
import DatePickerField from '../src/components/DatePickerField';
import { getLanguage, t } from '../src/i18n';

const mockPickLocation = jest.fn();
jest.mock('../src/api/filmItems', () => ({
  getFilmItem: jest.fn().mockResolvedValue({ shot_logs: null }),
  getCountries: jest.fn().mockResolvedValue([]),
  searchLocations: jest.fn().mockResolvedValue([]),
}));
jest.mock('../src/api/equipment', () => ({ getLenses: jest.fn().mockResolvedValue([]) }));
jest.mock('../src/context/LocationPickerContext', () => ({ useLocationPicker: () => ({ pickLocation: mockPickLocation }) }));
jest.mock('../src/components/ShotModeModal', () => () => null);
jest.mock('../src/components/DatePickerField', () => jest.fn(() => null));

const navigation = { setOptions: jest.fn(), goBack: jest.fn(), addListener: jest.fn(() => () => {}) };

test('the form scrolls separately from the save controls and retains input across detail and history toggles', async () => {
  let screen!: TestRenderer.ReactTestRenderer;
  await act(async () => {
    screen = TestRenderer.create(<PaperProvider><ShotLogScreen route={{ params: { itemId: 8 } }} navigation={navigation} /></PaperProvider>);
  });
  const inputs = () => screen.root.findAllByType(TextInput);
  const details = () => screen.root.findByType(ScrollView).findAllByType(Button).find(b => b.props.testID === 'shot-log-details')!;
  const form = screen.root.findByType(ScrollView);
  expect(form.props.keyboardShouldPersistTaps).toBe('handled');
  expect(form.findAllByProps({ testID: 'shot-log-save' })).toHaveLength(0);
  expect(screen.root.findByType(DatePickerField).props.locale).toBe(getLanguage());
  expect(inputs().some(i => i.props.label === t('shot.caption'))).toBe(false);
  await act(async () => { details().props.onPress(); });
  await act(async () => { inputs().find(i => i.props.label === t('shot.caption'))!.props.onChangeText('Last light'); });
  await act(async () => { details().props.onPress(); });
  await act(async () => { screen.root.findByType(SegmentedButtons).props.onValueChange('history'); });
  expect(screen.root.findByType(ShotHistoryList)).toBeTruthy();
  await act(async () => { screen.root.findByType(SegmentedButtons).props.onValueChange('entry'); });
  await act(async () => { details().props.onPress(); });
  expect(inputs().find(i => i.props.label === t('shot.caption'))!.props.value).toBe('Last light');
  await act(async () => { screen.unmount(); });
});

test('history shows the latest capture first and deletes by the original entry index', async () => {
  const onRemove = jest.fn();
  const entries = [
    { date: '2026-12-01', shot_time: '8:05', count: 3 },
    { date: '2026-12-01', shot_time: '14:05', count: 1, latitude: '0', longitude: '2.2' },
    { date: '2026-11-30', shot_time: '17:20', count: 2 },
  ];
  let screen!: TestRenderer.ReactTestRenderer;
  await act(async () => {
    screen = TestRenderer.create(<PaperProvider><ShotHistoryList entries={entries} disabled={false} onRemove={onRemove} /></PaperProvider>);
  });
  const buttons = screen.root.findAllByType(IconButton);
  expect(buttons.map(button => button.props.accessibilityLabel)).toEqual([1, 0, 2].map(i =>
    t('shot.deleteEntryLabel', { date: entries[i].date, time: entries[i].shot_time })
  ));
  await act(async () => { buttons[0].props.onPress(); });
  expect(onRemove).toHaveBeenCalledWith(1);
  await act(async () => { screen.unmount(); });
});

test('editing a mapped address clears obsolete coordinates and subordinate place names', async () => {
  mockPickLocation.mockResolvedValue({ country: 'China', city: 'Shenzhen', detail_location: 'Park', latitude: 0, longitude: 2 });
  let screen!: TestRenderer.ReactTestRenderer;
  await act(async () => {
    screen = TestRenderer.create(<PaperProvider><ShotLogScreen route={{ params: { itemId: 9 } }} navigation={navigation} /></PaperProvider>);
  });
  const button = (text: string) => screen.root.findAllByType(Button).find(b => b.props.children === text)!;
  const field = (label: string) => screen.root.findAllByType(TextInput).find(i => i.props.label === label)!;
  await act(async () => { button(t('shot.moreDetails')).props.onPress(); });
  await act(async () => { button(t('shot.pickOnMap')).props.onPress(); });
  expect(field(t('shot.detailLocation')).props.value).toBe('Park');
  await act(async () => { field(t('shot.city')).props.onChangeText('Shanghai'); });
  expect(field(t('shot.detailLocation')).props.value).toBe('');
  expect(field(t('shot.country')).props.value).toBe('China');
  await act(async () => { button(t('shot.pickOnMap')).props.onPress(); });
  expect(mockPickLocation).toHaveBeenLastCalledWith(null);
  await act(async () => { field(t('shot.country')).props.onChangeText('Japan'); });
  expect(field(t('shot.city')).props.value).toBe('');
  expect(field(t('shot.detailLocation')).props.value).toBe('');
  await act(async () => { button(t('shot.pickOnMap')).props.onPress(); });
  expect(mockPickLocation).toHaveBeenLastCalledWith(null);
  await act(async () => { screen.unmount(); });
});
