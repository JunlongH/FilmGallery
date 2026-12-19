import React from 'react';
import { TouchableOpacity } from 'react-native';
import { act, create, ReactTestRenderer } from 'react-test-renderer';
import { Button, PaperProvider, TextInput } from 'react-native-paper';
import LocationPickerScreen from '../src/screens/location/LocationPickerScreen';
import LeafletMap from '../src/components/map/LeafletMap';
import { reverseGeocode, searchAddress } from '@filmgallery/shared/geocoding';
import { getCurrentPosition } from '../src/services/locationService.native';

const mockResolve = jest.fn();
const mockNavigation = { goBack: jest.fn(), addListener: jest.fn(() => () => {}) };
jest.mock('@react-navigation/native', () => ({ useNavigation: () => mockNavigation }));
jest.mock('react-native-safe-area-context', () => ({
  ...jest.requireActual('react-native-safe-area-context'),
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));
jest.mock('../src/context/LocationPickerContext', () => ({ useLocationPicker: () => ({ pending: null, resolvePick: mockResolve }) }));
jest.mock('../src/components/map/LeafletMap', () => () => null);
jest.mock('../src/services/locationService.native', () => ({ getCurrentPosition: jest.fn() }));
jest.mock('@filmgallery/shared/geocoding', () => ({ reverseGeocode: jest.fn(), searchAddress: jest.fn() }));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { resolve, promise };
}

test('a chosen search result stays selected when automatic GPS and an older reverse geocode finish', async () => {
  const gps = deferred<{ latitude: number; longitude: number }>();
  const address = deferred<Awaited<ReturnType<typeof reverseGeocode>>>();
  jest.mocked(getCurrentPosition).mockReturnValue(gps.promise);
  jest.mocked(reverseGeocode).mockReturnValue(address.promise);
  const picked = { latitude: 23, longitude: 110, displayName: 'River', country: '', city: '', state: '' };
  jest.mocked(searchAddress).mockResolvedValue([picked]);
  let screen!: ReactTestRenderer;
  await act(async () => { screen = create(<PaperProvider><LocationPickerScreen /></PaperProvider>); });
  await act(async () => { void screen.root.findByType(LeafletMap).props.onPick(40, 80); });
  const search = () => screen.root.findAllByType(TextInput).find(input => input.props.placeholder === '搜索地址')!;
  await act(async () => { search().props.onChangeText('River'); });
  await act(async () => { await search().props.onSubmitEditing(); });
  await act(async () => { screen.root.findAllByType(TouchableOpacity).find(row => row.props.children?.[0]?.props?.children === 'River')!.props.onPress(); });
  await act(async () => {
    gps.resolve({ latitude: 12, longitude: 100 });
    address.resolve({ ...picked, latitude: 40, longitude: 80, country: 'Old country', city: 'Old city' });
  });
  expect(screen.root.findByType(LeafletMap).props.centerOn).toMatchObject({ lat: 23, lng: 110 });
  await act(async () => { screen.root.findByType(LeafletMap).props.onSwitchTiles(); });
  expect(screen.root.findByType(LeafletMap).props).toMatchObject({ tileProvider: 'amap', initialLatLng: [23, 110], centerOn: null });
  expect(reverseGeocode).toHaveBeenCalledTimes(1);
  await act(async () => { screen.root.findByType(Button).props.onPress(); });
  expect(mockResolve).toHaveBeenCalledWith(expect.objectContaining({ latitude: 23, longitude: 110, detail_location: 'River', country: '', city: '' }));
  await act(async () => { screen.unmount(); });
});
