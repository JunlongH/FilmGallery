import React from 'react';
import { TouchableOpacity } from 'react-native';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { ApiContext } from '../src/context/ApiContext';
import { api } from '../src/api/client';
import { getQueryData } from '../src/api/queryCache';
import { t } from '../src/i18n';
import MapScreen from '../src/screens/map/MapScreen';
import LeafletMap from '../src/components/map/LeafletMap';
import CachedImage from '../src/components/CachedImage';

let mockMode: 'film' | 'digital' = 'film';
const mockNavigate = jest.fn();
jest.mock('../src/context/AppModeContext', () => ({ useAppMode: () => ({ mode: mockMode, hydrated: true }) }));
jest.mock('@react-navigation/native', () => ({ useNavigation: () => ({ navigate: mockNavigate }) }));
jest.mock('../src/components/map/LeafletMap', () => () => null);
jest.mock('../src/components/CachedImage', () => () => null);
jest.mock('../src/components/ui', () => ({ Icon: () => null }));
jest.mock('../src/api/client', () => ({ api: { http: { get: jest.fn() } }, getAuthRevision: () => 1, subscribeAuthChanges: () => () => {} }));

test('map overrides survive rerenders, reset on switching libraries and open the selected location in order', async () => {
  const get = api.http.get as jest.Mock;
  get.mockImplementation(async (_path, { mode }) => ({ photos: mode === 'digital' ? [
    { id: 9, latitude: 0, longitude: 1, city: 'Harbour', positive_thumb_rel_path: 'digital/thumb/new.jpg', full_rel_path: 'digital/full/new.jpg' },
    { id: 8, latitude: 0, longitude: 2, city: 'Harbour', full_rel_path: 'digital/full/old.jpg' },
  ] : [{ id: 1, latitude: 4, longitude: 5, city: 'Hill', roll_id: 1, filename: 'old.jpg' }] }));
  const render = () => <ApiContext.Provider value={{ baseUrl: 'http://maps', mapProvider: 'osm' } as any}><MapScreen /></ApiContext.Provider>;
  let screen!: ReactTestRenderer;
  await act(async () => { screen = create(render()); });
  expect(screen.root.findByType(LeafletMap).props.photos[0].thumbnailUrls).toEqual(['http://maps/uploads/rolls/1/thumb/old.jpg']);
  const buttons = () => screen.root.findAllByType(TouchableOpacity);
  const selected = () => buttons().filter(btn => btn.props.accessibilityState?.selected);
  await act(async () => { buttons()[2].props.onPress(); });
  await act(async () => { screen.update(render()); });
  expect(selected()[0].findAllByType('Text' as any)[0].props.children).toEqual(t('digital.modeAll'));
  mockMode = 'digital';
  await act(async () => { screen.update(render()); });
  expect(get).toHaveBeenLastCalledWith('/api/photos/geo', { mode: 'digital' });
  const map = screen.root.findByType(LeafletMap);
  expect(map.props.photos.map((p: any) => p.thumbnailUrls)).toEqual([
    ['http://maps/uploads/digital/thumb/new.jpg', 'http://maps/uploads/digital/full/new.jpg'], ['http://maps/uploads/digital/full/old.jpg'],
  ]);
  expect(map.props.region.bounds).toEqual([[0, 1], [0, 2]]);
  await act(async () => { map.props.onSwitchTiles(); });
  const alternateMap = screen.root.findByType(LeafletMap);
  expect(alternateMap.props.tileProvider).toBe('amap');
  expect(get).toHaveBeenCalledTimes(3);
  const preview = () => screen.root.findByType(CachedImage);
  await act(async () => { alternateMap.props.onMarkerPress(alternateMap.props.photos[0]); });
  expect(preview().props).toMatchObject({ uri: 'http://maps/uploads/digital/thumb/new.jpg', contentFit: 'contain' });
  await act(async () => { preview().props.onError(); });
  expect(preview().props.uri).toBe('http://maps/uploads/digital/full/new.jpg');
  await act(async () => { preview().props.onError(); });
  expect(screen.root.findAllByType(CachedImage)).toHaveLength(0);
  await act(async () => { alternateMap.props.onMarkerPress(alternateMap.props.photos[1]); });
  expect(preview().props.uri).toBe('http://maps/uploads/digital/full/old.jpg');
  const link = buttons().find(btn => btn.findAllByType('Text' as any).some(node => node.props.children === 'Harbour'));
  await act(async () => { link!.props.onPress(); });
  const [route, params] = mockNavigate.mock.calls[0];
  expect(route).toBe('PhotoView');
  expect(params).toMatchObject({ initialIndex: 1, photo: { id: 8, source_type: 'digital' } });
  expect(getQueryData<any[]>(params.photosKey)?.map(photo => photo.id)).toEqual([9, 8]);
  await act(async () => { screen.unmount(); });
});
