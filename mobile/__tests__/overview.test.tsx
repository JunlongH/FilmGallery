import React from 'react';
import { FlatList, RefreshControl } from 'react-native';
import { Button, Provider as PaperProvider } from 'react-native-paper';
import AsyncStorage from '@react-native-async-storage/async-storage';
import TestRenderer, { act } from 'react-test-renderer';

const mockGet = jest.fn();
const mockNavigate = jest.fn();
jest.mock('@react-navigation/native', () => {
  const R = require('react');
  return {
    useNavigation: () => ({ navigate: mockNavigate, goBack: jest.fn() }),
    useRoute: () => ({ params: undefined }),
    useFocusEffect: (cb: () => void | (() => void)) => {
      R.useEffect(() => {
        const cleanup = cb();
        return typeof cleanup === 'function' ? cleanup : undefined;
      }, []);
    },
  };
});

jest.mock('../src/api/client', () => ({
  api: { http: { get: (...a: any[]) => mockGet(...a) } },
  subscribeApiErrors: () => () => {},
}));

jest.mock('../src/components/metering/LoadedRollBar', () => () => null);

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

import OverviewScreen from '../src/screens/overview/OverviewScreen';
import LoadedRollBar from '../src/components/metering/LoadedRollBar';
import HeroCarousel from '../src/components/overview/HeroCarousel';
import { t } from '../src/i18n';
import { ApiContext } from '../src/context/ApiContext';
import { AppModeProvider, useAppMode } from '../src/context/AppModeContext';
import { getQueryData, invalidateQueries } from '../src/api/queryCache';

const BASE = 'http://test.local';

function filmPhoto(id: number) {
  return {
    id,
    positive_rel_path: `p${id}.jpg`,
    positive_thumb_rel_path: `t${id}.jpg`,
    source_type: 'film',
    roll_id: 1,
    date_taken: '2024-01-15T10:00:00Z',
    camera: 'Leica M6',
    caption: `Photo ${id}`,
  };
}

function digitalPhoto(id: number) {
  return {
    id,
    positive_rel_path: `d${id}.jpg`,
    positive_thumb_rel_path: `dt${id}.jpg`,
    source_type: 'digital',
    date_taken: '2024-02-15T10:00:00Z',
    camera: 'Fujifilm X-T5',
    caption: `Digital ${id}`,
  };
}

function defaultResponder(url: string, params?: any) {
  if (url === '/api/photos/random') return Array.from({ length: 12 }, (_, i) =>
    params?.mode === 'digital' ? digitalPhoto(i + 1) : filmPhoto(i + 1));
  if (url === '/api/rolls') return [{ id: 7, title: 'Summer', coverPath: '/uploads/7.jpg' }];
  if (url === '/api/albums') return [
    { id: 3, title: 'Empty', total_photo_count: 0 },
    { id: 4, title: 'Travel', photo_count: 5 },
    { id: 5, title: 'Sea', cover_thumb: 'sea.jpg', photo_count: 3 },
  ];
  if (url === '/api/photos' && params?.album_id === 4) return { data: [digitalPhoto(68)] };
  throw Error('Unexpected request: ' + url);
}

beforeEach(async () => {
  await AsyncStorage.clear();
  mockNavigate.mockClear();
  mockGet.mockReset();
  mockGet.mockImplementation(async (url: string, params: any) => defaultResponder(url, params));
  modeSetter = null;
  // Clear any cached query data leaked from a previous test (useApiQuery
  // reads from a module-level store).
  invalidateQueries();
});

afterEach(() => {
  // Unmount any renderer the test forgot to tear down, so query-cache
  // subscribers from the previous test don't leak into the next one and
  // trigger spurious refetches / act warnings.
  if (lastRenderer) {
    try {
      lastRenderer.unmount();
    } catch {
      /* already unmounted */
    }
    lastRenderer = null;
  }
});

let lastRenderer: any = null;

let modeSetter: ((m: 'film' | 'digital') => void) | null = null;
function ModeSetterProbe() {
  const { setMode } = useAppMode();
  React.useEffect(() => {
    modeSetter = setMode;
  });
  return null;
}

function renderOverview() {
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
            React.createElement(OverviewScreen, null),
          ),
        ),
      ),
    ),
  );
  lastRenderer = r;
  return r;
}

function allText(r: any): string[] {
  return r.root
    .findAllByType('Text')
    .map((n: any) => n.props?.children)
    .filter((s: any) => typeof s === 'string') as string[];
}

function callsContaining(substr: string): any[] {
  return mockGet.mock.calls.filter((c: any[]) => typeof c[0] === 'string' && c[0].includes(substr));
}

describe('Overview gallery', () => {
  test('hero autoplay crosses the last slide forwards and waits until a manual drag ends', () => {
    jest.useFakeTimers();
    const scroll = jest.spyOn(FlatList.prototype, 'scrollToIndex').mockImplementation(() => {});
    let r!: TestRenderer.ReactTestRenderer;
    try {
      act(() => { r = TestRenderer.create(<HeroCarousel photos={[filmPhoto(1), filmPhoto(2), filmPhoto(3)]}
        loading={false} active mode="film" />); });
      const list = r.root.findByType(FlatList);
      const landed = (i: number) => list.props.onMomentumScrollEnd({
        nativeEvent: { contentOffset: { x: list.props.getItemLayout(null, i).offset } },
      });
      scroll.mockClear();
      for (const position of [2, 3, 4]) {
        act(() => jest.advanceTimersByTime(4000));
        expect(scroll).toHaveBeenLastCalledWith({ index: position, animated: true });
        act(() => landed(position));
      }
      expect(scroll).toHaveBeenLastCalledWith({ index: 1, animated: false });
      act(() => list.props.onScrollBeginDrag());
      scroll.mockClear();
      act(() => jest.advanceTimersByTime(16000));
      expect(scroll).not.toHaveBeenCalled();
      act(() => { list.props.onScrollEndDrag(); landed(2); });
      act(() => jest.advanceTimersByTime(8000));
      expect(scroll).not.toHaveBeenCalled();
      act(() => jest.advanceTimersByTime(4000));
      expect(scroll).toHaveBeenLastCalledWith({ index: 3, animated: true });
    } finally {
      if (r) act(() => r.unmount());
      scroll.mockRestore();
      jest.useRealTimers();
    }
  });

  test('film opens recent rolls and pages through the same ten random photos', async () => {
    let r: any;
    await act(async () => { r = renderOverview(); });
    expect(r.root.findAllByType(LoadedRollBar)).toHaveLength(1);
    expect(r.root.findByType(HeroCarousel).props.photos).toHaveLength(10);
    expect(mockGet).toHaveBeenCalledWith('/api/photos/random', { mode: 'film', limit: 10 });
    expect(mockGet).toHaveBeenCalledWith('/api/rolls');
    expect(mockGet).toHaveBeenCalledTimes(2);
    act(() => r.root.findAllByProps({ testID: 'overview-cover-7' })[0].props.onPress());
    expect(mockNavigate).toHaveBeenLastCalledWith('RollDetail', { rollId: 7, rollName: 'Summer' });
    const pager = r.root.findByType(FlatList);
    const lastSlide = pager.props.renderItem({ index: 10, item: pager.props.data[10] });
    act(() => lastSlide.props.onPress());
    const [, route] = mockNavigate.mock.calls.at(-1)!;
    expect(route.initialIndex).toBe(9);
    expect(getQueryData<any[]>(route.photosKey)?.[9].id).toBe(route.photo.id);
  });

  test('digital selects nonempty albums with covers first and fetches one thumbnail for a missing cover', async () => {
    let r: any;
    await act(async () => { r = renderOverview(); });
    await act(async () => modeSetter!('digital'));
    expect(mockGet).toHaveBeenCalledWith('/api/photos/random', { mode: 'digital', limit: 10 });
    expect(r.root.findAllByType(LoadedRollBar)).toHaveLength(0);
    const text = allText(r);
    expect(text.indexOf('Sea')).toBeGreaterThan(-1);
    expect(text.indexOf('Sea')).toBeLessThan(text.indexOf('Travel'));
    expect(text).not.toContain('Empty');
    expect(mockGet).toHaveBeenCalledWith('/api/photos', { mode: 'digital', album_id: 4, page: 1, pageSize: 1 });
    act(() => r.root.findAllByProps({ testID: 'overview-cover-5' })[0].props.onPress());
    expect(mockNavigate).toHaveBeenLastCalledWith('DigitalAlbumDetail', { id: 5, title: 'Sea' });
  });

  test('keeps shooting available before any photos have been scanned', async () => {
    mockGet.mockResolvedValue([]);
    let r: any;
    await act(async () => { r = renderOverview(); });
    expect(allText(r)).toContain(t('overview.emptyTitle'));
    expect(r.root.findAllByType(LoadedRollBar)).toHaveLength(1);
  });

  test('pauses the carousel while shooting and opens the list root in either mode', async () => {
    let r: any;
    await act(async () => { r = renderOverview(); });
    const onOpen = r.root.findByType(LoadedRollBar).props.onOpenChange;
    const carouselActive = () => r.root.findByType(HeroCarousel).props.active;
    expect(carouselActive()).toBe(true);
    act(() => onOpen(true));
    expect(carouselActive()).toBe(false);
    act(() => onOpen(false));
    expect(carouselActive()).toBe(true);
    const seeAll = () => r.root.findAllByProps({ testID: 'overview-see-all' })[0].props.onPress();
    act(seeAll);
    expect(mockNavigate).toHaveBeenLastCalledWith('Timeline', { screen: 'TimelineHome' });
    await act(async () => modeSetter!('digital'));
    act(seeAll);
    expect(mockNavigate).toHaveBeenLastCalledWith('Albums', { screen: 'AlbumsHome' });
  });

  test('restores digital mode before requesting content', async () => {
    await AsyncStorage.setItem(`library_mode@${BASE}`, 'digital');
    await act(async () => { renderOverview(); });
    expect(callsContaining('/api/photos/random').map(call => call[1].mode)).toEqual(['digital']);
    expect(callsContaining('/api/rolls')).toHaveLength(0);
  });

  test('cold connection failure offers settings and retry, failed refresh retains visible work', async () => {
    mockGet.mockRejectedValue(new Error('offline'));
    let r: any;
    await act(async () => { r = renderOverview(); });
    const button = (label: string) => r.root.findAllByType(Button).find((node: any) => node.props.children === label);
    expect(allText(r)).toContain(t('home.error'));
    act(() => button(t('gallery.serverSettings')).props.onPress());
    expect(mockNavigate).toHaveBeenCalledWith('Settings');
    mockGet.mockImplementation(async (url, params) => defaultResponder(url, params));
    await act(async () => button(t('common.retry')).props.onPress());
    expect(allText(r)).toContain('Summer');
    mockGet.mockRejectedValue(new Error('offline again'));
    await act(async () => r.root.findByType(RefreshControl).props.onRefresh());
    expect(allText(r)).toContain('Summer');
    expect(allText(r)).toContain(t('gallery.refreshFailed'));
  });

  test('an older random response cannot replace a refreshed carousel', async () => {
    let finish!: (value: any[]) => void;
    let pending = true;
    mockGet.mockImplementation(async (url, params) => {
      if (url === '/api/photos/random' && pending) {
        pending = false;
        return new Promise(resolve => { finish = resolve; });
      }
      return defaultResponder(url, params);
    });
    let r: any;
    await act(async () => { r = renderOverview(); });
    await act(async () => invalidateQueries(`overview@${BASE}#film/`));
    await act(async () => finish([filmPhoto(99)]));
    expect(r.root.findByType(HeroCarousel).props.photos[0].id).toBe(1);
  });
});
