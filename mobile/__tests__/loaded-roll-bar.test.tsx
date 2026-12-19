import React from 'react';
import { Text } from 'react-native';
import { PaperProvider } from 'react-native-paper';
import { SafeAreaInsetsContext } from 'react-native-safe-area-context';
import AsyncStorage from '@react-native-async-storage/async-storage';
import TestRenderer, { act } from 'react-test-renderer';
import LoadedRollBar from '../src/components/metering/LoadedRollBar';
import { ApiContext } from '../src/context/ApiContext';
import { getFilmItems, getFilms } from '../src/api/filmItems';
import { t } from '../src/i18n';

const mockNavigate = jest.fn();
let mockFocus: () => void;
let mockRevision = 0;
const mockAuthListeners = new Set<() => void>();
jest.mock('@react-navigation/native', () => ({
  useNavigation: () => ({ navigate: mockNavigate }),
  useFocusEffect: (cb: () => void) => {
    mockFocus = cb;
    require('react').useEffect(cb, [cb]);
  },
}));
jest.mock('../src/api/client', () => ({
  getAuthToken: () => null,
  getAuthRevision: () => mockRevision,
  subscribeAuthChanges: (cb: () => void) => {
    mockAuthListeners.add(cb);
    return () => { mockAuthListeners.delete(cb); };
  },
}));
jest.mock('../src/api/filmItems', () => ({ getFilmItems: jest.fn(), getFilms: jest.fn() }));
jest.mock('../src/components/ui', () => ({ Icon: () => null }));

const first = { id: 1, loaded_camera: 'Rollei 35 S', film_name: 'Portra 400', iso: 400 };
const second = { id: 2, loaded_camera: 'Rollei 35 S', film_name: 'Portra 400', iso: 400 };
const third = { id: 3, loaded_camera: 'FM2', film_name: 'HP5', iso: 400 };
const inventory = getFilmItems as jest.Mock;
const openChange = jest.fn();
let tree: TestRenderer.ReactTestRenderer;
const screen = (baseUrl: string) => <ApiContext.Provider value={{ baseUrl } as any}>
  <PaperProvider><SafeAreaInsetsContext.Provider value={{ left: 0, right: 0, bottom: 18, top: 24 }}>
    <LoadedRollBar onOpenChange={openChange} />
  </SafeAreaInsetsContext.Provider></PaperProvider>
</ApiContext.Provider>;
async function mount() { await act(async () => { tree = TestRenderer.create(screen('test')); }); }
const byId = (id: string) => tree.root.findAllByProps({ testID: id }).find(node => typeof node.props.onPress === 'function')!;
const texts = () => tree.root.findAllByType(Text).map(node => node.props.children);
async function press(id: string) { await act(async () => { byId(id).props.onPress(); }); }

beforeEach(async () => {
  mockRevision = 0;
  jest.clearAllMocks();
  await AsyncStorage.clear();
  inventory.mockReset().mockResolvedValue({ items: [first, second, third] });
  (getFilms as jest.Mock).mockResolvedValue([]);
});
afterEach(async () => { if (tree) await act(async () => { tree.unmount(); }); });

test('restores the last camera, lets identical rolls be selected by ID, and opens the right shot log or meter', async () => {
  await AsyncStorage.setItem('lastLoadedRoll@test', '3');
  await mount();
  expect(texts()).toContain('FM2');
  await press('gallery-shoot-bar');
  await press('shoot-roll-picker');
  await press('shoot-roll-2');
  expect(await AsyncStorage.getItem('lastLoadedRoll@test')).toBe('2');
  await press('shoot-log');
  expect(mockNavigate).toHaveBeenLastCalledWith('ShotLog', { itemId: 2, filmName: 'Portra 400', autoOpenShotMode: false });
  await press('gallery-shoot-bar');
  await press('shoot-meter');
  expect(mockNavigate).toHaveBeenLastCalledWith('ShotLog', { itemId: 2, filmName: 'Portra 400', autoOpenShotMode: true });
});

test('revalidates the roll on opening and again after returning, including the last roll being unloaded', async () => {
  inventory.mockResolvedValueOnce([first]);
  await mount();
  let finish!: (value: any[]) => void;
  inventory.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  await press('gallery-shoot-bar');
  expect(byId('shoot-meter').props.disabled).toBe(true);
  await press('shoot-meter');
  expect(mockNavigate).not.toHaveBeenCalled();
  await act(async () => { finish([third]); });
  await press('shoot-meter');
  expect(mockNavigate).toHaveBeenCalledWith('ShotLog', { itemId: 3, filmName: 'HP5', autoOpenShotMode: true });
  inventory.mockResolvedValue([]);
  await act(async () => { mockFocus(); });
  expect(texts()).not.toContain('FM2');
  await press('gallery-shoot-bar');
  expect(texts()).toContain(t('shot.noLoaded'));
  expect(byId('shoot-log')).toBeUndefined();
});

test('a delayed preference cannot overwrite a manual selection in the open panel', async () => {
  await mount();
  let finish!: (id: string) => void;
  (AsyncStorage.getItem as jest.Mock).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  await press('gallery-shoot-bar');
  await press('shoot-roll-picker');
  await press('shoot-roll-3');
  await act(async () => { finish('1'); });
  await press('shoot-log');
  expect(mockNavigate).toHaveBeenCalledWith('ShotLog', { itemId: 3, filmName: 'HP5', autoOpenShotMode: false });
});

test.each(['server', 'account'])('drops a delayed old inventory after a %s change', async change => {
  let finish!: (value: any[]) => void;
  inventory.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; })).mockResolvedValue([third]);
  await mount();
  await act(async () => {
    if (change === 'server') tree.update(screen('new-server'));
    else { mockRevision++; mockAuthListeners.forEach(callback => callback()); }
  });
  await act(async () => { finish([first]); });
  expect(texts()).toContain('FM2');
  expect(texts()).not.toContain('Rollei 35 S');
});

test('closing or unmounting an open sheet releases the carousel', async () => {
  await mount();
  await press('gallery-shoot-bar');
  expect(openChange).toHaveBeenLastCalledWith(true);
  await press('shoot-log');
  expect(openChange).toHaveBeenLastCalledWith(false);
  await press('gallery-shoot-bar');
  expect(openChange).toHaveBeenLastCalledWith(true);
  await act(async () => { tree.update(screen('another-server')); });
  expect(openChange).toHaveBeenLastCalledWith(false);
});
