import React from 'react';
import { FlatList, Text, TouchableOpacity } from 'react-native';
import { Button, Menu, PaperProvider, SegmentedButtons } from 'react-native-paper';
import AsyncStorage from '@react-native-async-storage/async-storage';
import TestRenderer, { act } from 'react-test-renderer';
import DigitalTimelineScreen from '../src/screens/timeline/DigitalTimelineScreen';
import { ApiContext } from '../src/context/ApiContext';
import { getQueryData, invalidateQueries } from '../src/api/queryCache';
import { patchDigitalTimelinePhoto } from '../src/api/digitalTimeline';
import GridCell from '../src/components/digital/GridCell';
import { t } from '../src/i18n';

const mockGet = jest.fn();
const mockNavigate = jest.fn();
const mockFocusCallbacks = new Set<() => void>();
jest.mock('../src/api/client', () => ({
  getAuthRevision: () => 0, subscribeAuthChanges: () => () => {},
  api: { http: { get: (...args: any[]) => mockGet(...args) } },
}));
jest.mock('@react-navigation/native', () => ({
  ...jest.requireActual('@react-navigation/native'),
  useNavigation: () => ({ navigate: mockNavigate }),
  useFocusEffect: (callback: () => void) => require('react').useEffect(() => {
    mockFocusCallbacks.add(callback);
    callback();
    return () => { mockFocusCallbacks.delete(callback); };
  }, [callback]),
}));
jest.mock('../src/components/digital/GridCell', () => () => null);
jest.mock('../src/components/ui', () => ({ Icon: () => null }));

const baseUrl = 'https://timeline.test';
const facets = { years: [{ year: '2017', months: [{ month: '02', count: 2 }] }] };
let tree: TestRenderer.ReactTestRenderer;
function renderScreen() {
  return <PaperProvider><ApiContext.Provider value={{ baseUrl } as any}>
    <DigitalTimelineScreen />
  </ApiContext.Provider></PaperProvider>;
}
async function mount() {
  await act(async () => { tree = TestRenderer.create(renderScreen()); });
}
function photoCalls() { return mockGet.mock.calls.filter(([url]) => url === '/api/photos'); }
function list() { return tree.root.findByType(FlatList); }
function ids() {
  return list().props.data.flatMap((section: any) => section.type === 'row' ? section.photos.map((p: any) => p.id) : []);
}
function button(label: string) {
  return tree.root.findAllByType(Button).find(b => b.props.children === label)!;
}
async function pressChip(label: string) {
  if (/^\d{4}$/.test(label)) {
    const menu = tree.root.findByType(Menu);
    await act(async () => { menu.props.anchor.props.onPress(); });
    const option = menu.props.children.find((c: React.ReactElement<any>) => c.props.title === label);
    await act(async () => { option.props.onPress(); });
    return;
  }
  const chip = tree.root.findAllByType(TouchableOpacity).find(node =>
    node.findAllByType(Text).some(text => text.props.children === label));
  expect(chip).toBeDefined();
  await act(async () => { chip!.props.onPress(); });
}

beforeEach(() => {
  invalidateQueries();
  mockGet.mockReset();
  mockNavigate.mockReset();
});
afterEach(async () => {
  if (tree) await act(async () => { tree.unmount(); });
});

test('filtered pages use server dates, and grid and viewer share a chronological sequence', async () => {
  const landscape = (id: number, date_taken: string) => ({ id, date_taken, width: 300, height: 200, rating: 0 });
  mockGet.mockImplementation(async (url, args) => {
    if (url.endsWith('/facets')) return facets;
    if (!args.ym) return { data: [{ id: 90, date_taken: '2026-12-05' }], hasMore: false };
    if (args.page === 2) return { data: [landscape(5, '2017-02-10')], hasMore: false };
    return { data: [landscape(1, '2017-02-01'), landscape(2, '2017-02-27')], hasMore: true };
  });
  await mount();
  await pressChip('2017');
  expect(photoCalls().at(-1)?.[1]).toMatchObject({ year: '2017', page: 1 });
  const monthName = new Intl.DateTimeFormat('zh', { month: 'short' }).format(new Date(2000, 1, 1));
  await pressChip(monthName);
  expect(photoCalls().at(-1)?.[1]).toMatchObject({ ym: '2017-02', page: 1 });
  await act(async () => { list().props.onEndReached({ distanceFromEnd: 1 }); });
  expect(photoCalls().at(-1)?.[1]).toMatchObject({ ym: '2017-02', page: 2 });
  expect(ids()).toEqual([2, 5, 1]);
  const cell = tree.root.findAllByType(GridCell).find(it => it.props.photo.id === 5)!;
  const count = photoCalls().length;
  await act(async () => { cell.props.onPress(cell.props.photo); });
  const [route, params] = mockNavigate.mock.calls[0];
  expect(route).toBe('PhotoView');
  expect(params.initialIndex).toBe(1);
  expect(getQueryData<any[]>(params.photosKey)?.map(photo => photo.id)).toEqual(ids());
  await act(async () => { mockFocusCallbacks.forEach(focus => focus()); });
  expect(photoCalls()).toHaveLength(count);
  const originalRow = list().props.data.find((row: any) => row.photos?.some((photo: any) => photo.id === 5));
  await act(async () => { patchDigitalTimelinePhoto(baseUrl, 5, { rating: 1 }); });
  expect(tree.root.findAllByType(GridCell).find(it => it.props.photo.id === 5)?.props.photo.rating).toBe(1);
  const favoriteRow = list().props.data.find((row: any) => row.photos?.some((photo: any) => photo.id === 5));
  expect(favoriteRow.photos.map((photo: any) => photo.id)).toEqual([2, 5, 1]);
  const [first, favorite, last] = favoriteRow.frames;
  expect(favorite.width / originalRow.widths[1]).toBeCloseTo(2, 1);
  expect(favorite.height / first.height).toBeCloseTo(2, 1);
  expect(first.x).toBeCloseTo(last.x);
  expect(first.y).toBeLessThan(last.y);
  expect(ids()).toEqual([2, 5, 1]);
  const lowerTile = tree.root.findAllByType(GridCell).find(it => it.props.photo.id === 1)!;
  await act(async () => { lowerTile.props.onPress(lowerTile.props.photo); });
  expect(mockNavigate).toHaveBeenLastCalledWith('PhotoView', expect.objectContaining({
    initialIndex: 2, photo: expect.objectContaining({ id: 1 }),
  }));
  await act(async () => { patchDigitalTimelinePhoto(baseUrl, 5, { rating: 0 }); });
  expect(list().props.data.find((row: any) => row.photos?.some((photo: any) => photo.id === 5))).toEqual(originalRow);
  expect(photoCalls()).toHaveLength(count);
  await act(async () => { invalidateQueries('digitalPhotos@'); });
  expect(photoCalls()).toHaveLength(count + 1);
  expect(photoCalls().at(-1)?.[1]).toMatchObject({ ym: '2017-02', page: 1 });
});

test('mixed timeline portraits remain readable and open at their capture-order index', async () => {
  const portrait = 2 / 3, wide = 2.35, landscape = 1.5;
  const ratios = [portrait, portrait, landscape, portrait, portrait, wide, wide, landscape,
    wide, landscape, portrait, portrait, landscape, landscape];
  const photos = ratios.map((ratio, i) => ({
    id: 100 - i, date_taken: '2026-12-01', width: Math.round(600 * ratio), height: 600,
    rating: [0, 6, 7].includes(i) ? 1 : 0,
  }));
  mockGet.mockImplementation(async url => url.endsWith('/facets') ? facets : { data: photos, hasMore: false });
  await mount();
  act(() => { list().props.onLayout({ nativeEvent: { layout: { width: 360 } } }); });
  for (const index of [3, 4, 10, 11]) {
    const target = tree.root.findAllByType(GridCell).find(cell => cell.props.photo.id === photos[index].id)!;
    expect(target.props.width).toBeGreaterThanOrEqual(70);
    await act(async () => { target.props.onPress(target.props.photo); });
    expect(mockNavigate).toHaveBeenLastCalledWith('PhotoView', expect.objectContaining({
      initialIndex: index, photo: expect.objectContaining({ id: photos[index].id }),
    }));
  }
});

test('first-page failure can retry or open settings; failed refresh retains loaded photos', async () => {
  let offline = true;
  mockGet.mockImplementation(async (url) => {
    if (url.endsWith('/facets')) return facets;
    if (offline) throw new Error('offline');
    return { data: [{ id: 4, taken_at: '2026-07-01' }], hasMore: false };
  });
  await mount();
  expect(button(t('common.retry'))).toBeDefined();
  await act(async () => { button(t('gallery.serverSettings')).props.onPress(); });
  expect(mockNavigate).toHaveBeenCalledWith('Settings');
  offline = false;
  await act(async () => { button(t('common.retry')).props.onPress(); });
  expect(ids()).toEqual([4]);
  offline = true;
  await act(async () => { list().props.onRefresh(); });
  expect(ids()).toEqual([4]);
  expect(tree.root.findAllByType(Text).some(text => text.props.children === t('gallery.refreshFailed'))).toBe(true);
});

test('switching filters during an older request keeps each result in its own feed', async () => {
  let finishYear!: (response: unknown) => void;
  mockGet.mockImplementation(async (url, args) => {
    if (url.endsWith('/facets')) return facets;
    if (args.ym) return { data: [{ id: 7, taken_at: '2017-02-01' }], hasMore: false };
    if (args.year) return new Promise(resolve => { finishYear = resolve; });
    return { data: [{ id: 11 }], hasMore: false };
  });
  await mount();
  await pressChip('2017');
  const monthName = new Intl.DateTimeFormat('zh', { month: 'short' }).format(new Date(2000, 1, 1));
  await pressChip(monthName);
  expect(ids()).toEqual([7]);
  await act(async () => { finishYear({ data: [{ id: 8 }], hasMore: false }); });
  expect(ids()).toEqual([7]);
  await pressChip('2017');
  expect(ids()).toEqual([8]);
  expect(photoCalls()).toHaveLength(3);
});

test('changing day/month grouping keeps the visible photo at the same height', async () => {
  const photos = Array.from({ length: 28 }, (_, i) => ({ id: i + 1, date_taken: `2026-09-${String(28 - i).padStart(2, '0')}` }));
  mockGet.mockImplementation(async url => url.endsWith('/facets') ? facets : { data: photos, hasMore: false });
  const read = jest.spyOn(AsyncStorage, 'getItem').mockResolvedValue('month');
  const scroll = jest.spyOn(FlatList.prototype, 'scrollToOffset').mockImplementation(() => {});
  try {
    await mount();
    const rowIndex = 5;
    const anchorId = list().props.data[rowIndex].photos[0].id;
    const offset = list().props.getItemLayout(null, rowIndex).offset + 10;
    act(() => list().props.onScroll({ nativeEvent: { contentOffset: { y: offset } } }));
    await act(async () => { tree.root.findByType(SegmentedButtons).props.onValueChange('day'); });
    const index = list().props.data.findIndex((row: any) => row.photos?.some((p: any) => p.id === anchorId));
    expect(index).toBeGreaterThan(rowIndex);
    expect(scroll).toHaveBeenLastCalledWith({ offset: list().props.getItemLayout(null, index).offset + 10, animated: false });
    await act(async () => { tree.root.findByType(SegmentedButtons).props.onValueChange('month'); });
    expect(scroll).toHaveBeenLastCalledWith({ offset, animated: false });
  } finally {
    scroll.mockRestore();
    read.mockRestore();
  }
});

test('a delayed grouping preference preserves a newer tap', async () => {
  let finish!: (value: string) => void;
  const read = jest.spyOn(AsyncStorage, 'getItem').mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  mockGet.mockImplementation(async url => url.endsWith('/facets') ? facets : { data: [], hasMore: false });
  try {
    await mount();
    await act(async () => { tree.root.findByType(SegmentedButtons).props.onValueChange('day'); });
    await act(async () => { finish('month'); });
    expect(tree.root.findByType(SegmentedButtons).props.value).toBe('day');
  } finally {
    read.mockRestore();
  }
});
