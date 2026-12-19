// N5: LibraryScreen ("More" tab) tests.
//
// Covers:
//   1. Film mode renders the 7 film entries (Favorites / Collections / Stats /
//      Films / Equipment / Inventory / ShotLog) in the new mode-aware list.
//   2. Digital mode renders the 4 digital entries (Favorites / Stats /
//      Sessions / Map) after switching AppMode to 'digital'.
//   3. Tapping a row calls navigation.navigate with the entry's target +
//      params (verifies the wire-up rather than just label rendering).
//
// Mocks: api/client (not used by LibraryScreen itself, but AppModeProvider /
// nested contexts may pull it in via the tree), navigation (jest fn capture),
// lucide + expo icons (stub heavy native deps).

import React from 'react';
import { Provider as PaperProvider } from 'react-native-paper';
import TestRenderer, { act } from 'react-test-renderer';

const mockNavigate = jest.fn();
jest.mock('@react-navigation/native', () => ({
  useNavigation: () => ({ navigate: mockNavigate, setOptions: jest.fn() }),
  useRoute: () => ({ params: undefined }),
  useFocusEffect: (cb: () => void | (() => void)) => {
    const R = require('react');
    R.useEffect(() => {
      const cleanup = cb();
      return typeof cleanup === 'function' ? cleanup : undefined;
    }, []);
  },
}));

jest.mock('../src/api/client', () => ({
  api: { http: { get: jest.fn() } },
  subscribeAuthChanges: () => () => {},
  getAuthRevision: () => 0,
  getAuthToken: () => null,
  subscribeApiErrors: () => () => {},
}));

jest.mock('../src/api/filmItems', () => ({
  getFilmItems: jest.fn(),
  getFilms: jest.fn(),
}));

jest.mock('../src/components/CachedImage', () => {
  const R = require('react');
  const { View: V } = require('react-native');
  return function FakeCachedImage(props: any) {
    return R.createElement(V, { testID: props.testID || 'cached-image' });
  };
});

jest.mock('@expo/vector-icons/MaterialCommunityIcons', () => {
  const R = require('react');
  const { View: V } = require('react-native');
  return function FakeIcon() {
    return R.createElement(V, { testID: 'mc-icon' });
  };
});

jest.mock('lucide-react-native', () => {
  const R = require('react');
  const { View: V } = require('react-native');
  return new Proxy(
    {},
    {
      get: () => (props: any) => R.createElement(V, { testID: props.testID || 'lucide-icon' }),
    },
  );
});

import LibraryScreen from '../src/screens/library/LibraryScreen';
import { ApiContext } from '../src/context/ApiContext';
import { AppModeProvider, useAppMode } from '../src/context/AppModeContext';
import { getFilmItems, getFilms } from '../src/api/filmItems';
import QuickMeterSheet from '../src/components/metering/QuickMeterSheet';
import { FlatList, TouchableOpacity } from 'react-native';
import { Button } from 'react-native-paper';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { t } from '../src/i18n';

const BASE = 'http://test.local';

let lastRenderer: any = null;
let modeSetter: ((m: 'film' | 'digital') => void) | null = null;

function ModeSetterProbe() {
  const { setMode } = useAppMode();
  React.useEffect(() => {
    modeSetter = setMode;
  });
  return null;
}

function renderLibrary() {
  const r = TestRenderer.create(
    React.createElement(
      ApiContext.Provider,
      { value: { baseUrl: BASE } as any },
      React.createElement(
        AppModeProvider,
        null,
        React.createElement(
          PaperProvider,
          null,
          React.createElement(
            React.Fragment,
            null,
            React.createElement(ModeSetterProbe, null),
            React.createElement(LibraryScreen, null),
          ),
        ),
      ),
    ),
  );
  lastRenderer = r;
  return r;
}

async function settle(ticks = 4) {
  for (let i = 0; i < ticks; i++) {
    await act(async () => {
      await new Promise<void>((res) => setImmediate(() => res()));
    });
  }
}

function allText(r: any): string[] {
  return r.root
    .findAllByType('Text')
    .map((n: any) => n.props?.children)
    .filter((s: any) => typeof s === 'string') as string[];
}

function pressEntry(r: any, testID: string) {
  const matches = r.root.findAllByProps({ testID });
  if (matches.length === 0) throw new Error(`no node with testID=${testID}`);
  // TouchableOpacity forwards onPress to a nested responder; fire the prop
  // directly to simulate the row tap.
  const target = matches[0];
  const onPress = target.props.onPress;
  if (typeof onPress !== 'function') {
    throw new Error(`node with testID=${testID} has no onPress prop`);
  }
  onPress();
}

beforeEach(async () => {
  mockNavigate.mockReset();
  modeSetter = null;
  (getFilmItems as jest.Mock).mockReset();
  (getFilms as jest.Mock).mockReset().mockResolvedValue([]);
  // AppModeProvider reads `library_mode@<baseUrl>` from AsyncStorage on mount.
  // The jest mock is an in-memory store that persists across tests, so a
  // 'digital' written by an earlier mode-switch test would leak in and start
  // the next test in digital mode (hiding the film-only ShotLog entry). Clear
  // it before each test.
  const AsyncStorage = require('@react-native-async-storage/async-storage');
  await AsyncStorage.clear();
});

afterEach(() => {
  if (lastRenderer) {
    try {
      lastRenderer.unmount();
    } catch {
      /* already unmounted */
    }
    lastRenderer = null;
  }
});

describe('LibraryScreen / "More" tab (N5)', () => {
  test('film mode renders localized entries and opens the scanned negative library', async () => {
    let r: any;
    await act(async () => {
      r = renderLibrary();
    });
    await settle();

    const texts = allText(r);
    // Default locale in tests is zh.
    const expected = [
      '收藏',
      t('library.allNegatives'),
      t('library.collections'),
      t('library.browse'),
      t('library.shooting'),
      t('library.resources'),
      '统计',
      '胶卷目录',
      '器材',
      '库存',
      '拍摄记录',
    ];
    for (const label of expected) {
      expect(texts.some((s) => s === label)).toBe(true);
    }
    act(() => pressEntry(r, 'entry-negatives'));
    expect(mockNavigate).toHaveBeenCalledWith('Negatives', undefined);
    // Sanity: digital-only labels must NOT render in film mode.
    expect(texts.some((s) => s === '地图')).toBe(false);
  });

  test('film entry tap navigates with mode=film (Favorites)', async () => {
    let r: any;
    await act(async () => {
      r = renderLibrary();
    });
    await settle();

    act(() => {
      pressEntry(r, 'entry-favorites');
    });
    expect(mockNavigate).toHaveBeenCalledWith('Favorites', { mode: 'film' });
  });

  test('digital mode renders 3 entries after switching mode', async () => {
    let r: any;
    await act(async () => {
      r = renderLibrary();
    });
    await settle();

    await act(async () => {
      modeSetter!('digital');
    });
    await settle();

    const texts = allText(r);
    const expected = ['收藏', '统计', '地图'];
    for (const label of expected) {
      expect(texts.some((s) => s === label)).toBe(true);
    }
    // Film-only entries must NOT render in digital mode.
    expect(texts.some((s) => s === '胶卷目录' || s === '器材' || s === '库存')).toBe(false);
  });

  test('digital Map entry navigates cross-tab to Map', async () => {
    let r: any;
    await act(async () => {
      r = renderLibrary();
    });
    await settle();

    await act(async () => {
      modeSetter!('digital');
    });
    await settle();

    act(() => {
      pressEntry(r, 'entry-map');
    });
    expect(mockNavigate).toHaveBeenCalledWith('Map', undefined);
  });

  test('recently deleted is discoverable with the active mode filter', async () => {
    let r: any;
    await act(async () => { r = renderLibrary(); });
    await settle();
    expect(allText(r)).toContain('最近删除');
    act(() => pressEntry(r, 'entry-recentlyDeleted'));
    expect(mockNavigate).toHaveBeenCalledWith('RecentlyDeleted', { mode: 'film' });

    mockNavigate.mockReset();
    await act(async () => { modeSetter!('digital'); });
    await settle();
    act(() => pressEntry(r, 'entry-recentlyDeleted'));
    expect(mockNavigate).toHaveBeenCalledWith('RecentlyDeleted', { mode: 'digital' });
  });

  describe('Shot log and meter entry', () => {
    async function openLibraryLog() {
      let screen: any;
      await act(async () => { screen = renderLibrary(); });
      await act(async () => { pressEntry(screen, 'entry-shotlog'); });
      return screen;
    }

    test('empty inventory explains how to load a roll and opens the Inventory tab screen', async () => {
      (getFilmItems as jest.Mock).mockResolvedValue({ items: [] });
      const screen = await openLibraryLog();
      expect(allText(screen)).toContain(t('shot.noLoaded'));
      const manage = screen.root.findAllByType(TouchableOpacity).find((node: any) =>
        node.findAllByType('Text').some((label: any) => label.props.children === t('common.manageInventory')));
      await act(async () => { manage.props.onPress(); });
      expect(mockNavigate).toHaveBeenCalledWith('Library', { screen: 'Inventory' });
    });

    test('one loaded roll goes straight to its log, including older servers returning an array', async () => {
      (getFilmItems as jest.Mock).mockResolvedValue([{ id: 42, film_name: 'Portra 400' }]);
      await openLibraryLog();
      expect(mockNavigate).toHaveBeenCalledTimes(1);
      expect(mockNavigate).toHaveBeenCalledWith('ShotLog', { itemId: 42, filmName: 'Portra 400' });
      expect(getFilms).not.toHaveBeenCalled();
    });

    test('multiple rolls use one inventory request and show the previously selected loaded roll first', async () => {
      await AsyncStorage.setItem(`lastLoadedRoll@${BASE}`, '2');
      (getFilmItems as jest.Mock).mockResolvedValue({ items: [
        { id: 1, film_name: 'Portra', film_id: 4, iso: 400 },
        { id: 2, film_name: 'Ektar', film_id: 5, iso: 100, loaded_camera: 'FM2' },
      ] });
      const screen = await openLibraryLog();
      const list = screen.root.findByType(FlatList);
      expect(list.props.data.map((item: any) => item.id)).toEqual([2, 1]);
      expect(allText(screen)).toContain(t('shot.pickLoadedRoll'));
      expect(getFilmItems).toHaveBeenCalledTimes(1);
      expect(getFilms).not.toHaveBeenCalled();
      const row = list.props.renderItem({ item: list.props.data[1] });
      await act(async () => { row.props.onPress(); row.props.onPress(); });
      expect(mockNavigate).toHaveBeenCalledTimes(1);
      expect(mockNavigate).toHaveBeenCalledWith('ShotLog', { itemId: 1, filmName: 'Portra' });
      expect(await AsyncStorage.getItem(`lastLoadedRoll@${BASE}`)).toBe('1');
    });

    test('a failed inventory request can be retried inside the picker', async () => {
      (getFilmItems as jest.Mock).mockRejectedValueOnce(new Error('offline'))
        .mockResolvedValueOnce({ items: [{ id: 7, film_type: 'Tri-X' }] });
      const screen = await openLibraryLog();
      expect(allText(screen)).toContain(t('shot.loadedRollsFailed'));
      expect(allText(screen)).not.toContain(t('shot.noLoaded'));
      const retry = screen.root.findByType(Button);
      await act(async () => { retry.props.onPress(); });
      expect(mockNavigate).toHaveBeenCalledWith('ShotLog', { itemId: 7, filmName: 'Tri-X' });
    });

    test('a roll on a later inventory page remains selectable', async () => {
      const rolls = Array.from({ length: 50 }, (_, i) => ({ id: i + 1, film_name: 'Gold' }));
      (getFilmItems as jest.Mock).mockResolvedValueOnce({ items: rolls })
        .mockResolvedValueOnce({ items: [{ id: 51, film_name: 'HP5' }] });
      const screen = await openLibraryLog();
      expect(getFilmItems).toHaveBeenNthCalledWith(2, { status: 'loaded', limit: 50, offset: 50 });
      const list = screen.root.findByType(FlatList);
      await act(async () => { list.props.renderItem({ item: list.props.data[50] }).props.onPress(); });
      expect(mockNavigate).toHaveBeenCalledWith('ShotLog', { itemId: 51, filmName: 'HP5' });
    });

    test('catalog failure leaves loaded rolls selectable and does not assume ISO 400', async () => {
      (getFilmItems as jest.Mock).mockResolvedValue({ items: [{ id: 1, film_id: 8 }, { id: 2, film_name: 'Gold' }] });
      (getFilms as jest.Mock).mockRejectedValue(new Error('no catalog'));
      const screen = await openLibraryLog();
      const list = screen.root.findByType(FlatList);
      expect(allText(screen)).not.toContain(t('shot.loadedRollsFailed'));
      expect(list.props.data).toHaveLength(2);
      expect(screen.root.findAllByType('Text').some((node: any) =>
        Array.isArray(node.props.children) && node.props.children.includes('ISO '))).toBe(false);
      await act(async () => { list.props.renderItem({ item: list.props.data[0] }).props.onPress(); });
      expect(mockNavigate).toHaveBeenCalledWith('ShotLog', { itemId: 1, filmName: t('home.rollFallback', { id: 1 }) });
    });

    test('quick meter opens metering for a single roll and ignores late responses from a previous server', async () => {
      let resolveOld: (items: any) => void = () => {};
      (getFilmItems as jest.Mock)
        .mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve; }))
        .mockResolvedValueOnce({ items: [{ id: 3, film_name: 'Pan F' }] });
      const onClose = jest.fn();
      const sheet = (baseUrl: string) => <ApiContext.Provider value={{ baseUrl } as any}>
        <PaperProvider><QuickMeterSheet visible onClose={onClose} /></PaperProvider>
      </ApiContext.Provider>;
      let screen: any;
      await act(async () => { screen = TestRenderer.create(sheet('http://old')); });
      lastRenderer = screen;
      await act(async () => { screen.update(sheet('http://new')); });
      await act(async () => { resolveOld({ items: [{ id: 99 }] }); });
      expect(mockNavigate).toHaveBeenCalledTimes(1);
      expect(mockNavigate).toHaveBeenCalledWith('ShotLog', { itemId: 3, filmName: 'Pan F', autoOpenShotMode: true });
      expect(onClose).toHaveBeenCalledTimes(1);
    });
  });
});
