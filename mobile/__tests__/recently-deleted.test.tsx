import React from 'react';
import { FlatList, StyleSheet, TouchableOpacity } from 'react-native';
import { Button, MD3LightTheme, Provider as PaperProvider } from 'react-native-paper';
import TestRenderer, { act } from 'react-test-renderer';

const mockGetDeletedPhotos = jest.fn();
const mockRestorePhotos = jest.fn();
let mockMode: 'film' | 'digital' = 'film';
let mockAuthToken: string | null = 'account-a';
let mockAuthRevision = 0;
let mockFocused = true;
jest.mock('../src/api/client', () => ({
  getDeletedPhotos: (...args: any[]) => mockGetDeletedPhotos(...args),
  restorePhotos: (...args: any[]) => mockRestorePhotos(...args),
  getAuthToken: () => mockAuthToken,
  getAuthRevision: () => mockAuthRevision,
}));
jest.mock('../src/context/AppModeContext', () => ({ useAppMode: () => ({ mode: mockMode }) }));
jest.mock('@react-navigation/native', () => ({
  useFocusEffect: (callback: () => void | (() => void)) => {
    const ReactRuntime = require('react');
    const focused = mockFocused;
    ReactRuntime.useEffect(() => focused ? callback() : undefined, [callback, focused]);
  },
}));
jest.mock('../src/components/CachedImage', () => {
  const ReactRuntime = require('react');
  const { View } = require('react-native');
  return (props: any) => ReactRuntime.createElement(View, { testID: 'trash-photo-image', ...props });
});
jest.mock('../src/components/ui', () => ({
  Icon: () => null,
}));
jest.mock('../src/api/queryCache', () => {
  const actual = jest.requireActual('../src/api/queryCache');
  return { ...actual, invalidateQueries: jest.fn(actual.invalidateQueries) };
});

import RecentlyDeletedScreen from '../src/screens/library/RecentlyDeletedScreen';
import { ApiContext } from '../src/context/ApiContext';
import { getQueryData, invalidateQueries, setQueryData } from '../src/api/queryCache';
import { setLanguage } from '../src/i18n';

function photo(id: number) { return { id, deleted_at: '2026-01-01', filename: `${id}.jpg`, roll_id: 1 }; }
function page(ids: number[], hasMore = false) { return { data: ids.map(photo), hasMore }; }
let renderer: TestRenderer.ReactTestRenderer;

async function render(baseUrl = 'http://nas-a') {
  await act(async () => {
    renderer = TestRenderer.create(
      <ApiContext.Provider value={{ baseUrl } as any}>
        <PaperProvider><RecentlyDeletedScreen route={{ params: { mode: mockMode } }} /></PaperProvider>
      </ApiContext.Provider>,
    );
  });
  await flush();
  return renderer;
}

async function flush() {
  await act(async () => { await new Promise<void>((resolve) => setImmediate(resolve)); });
}
function nodeText(r: TestRenderer.ReactTestRenderer, testID: string) {
  const children = r.root.findByProps({ testID }).props.children;
  return (Array.isArray(children) ? children : [children]).join('');
}

async function press(r: TestRenderer.ReactTestRenderer, testID: string, index = 0) {
  if (testID === 'Restore selected') {
    await act(async () => { await r.root.findByType(Button).props.onPress(); });
    return;
  }
  const node = r.root.findAllByProps({ testID })[index];
  if (!node) throw new Error(`Missing ${testID}`);
  const button = node.type === TouchableOpacity ? node : node.findAllByType(TouchableOpacity)[0];
  await act(async () => { await button.props.onPress(); });
}

beforeEach(async () => {
  await setLanguage('en');
  mockMode = 'film';
  mockAuthToken = 'account-a';
  mockAuthRevision = 0;
  mockFocused = true;
  mockGetDeletedPhotos.mockReset();
  mockRestorePhotos.mockReset();
});
afterEach(() => {
  if (renderer) { act(() => renderer.unmount()); }
  invalidateQueries();
  jest.clearAllMocks();
});

describe('RecentlyDeletedScreen', () => {

  test('retains loaded pages and selection while refreshing on return', async () => {
    const first = page(Array.from({ length: 40 }, (_, i) => i + 1), true);
    mockGetDeletedPhotos.mockResolvedValueOnce(first).mockResolvedValueOnce(page([41, 42]));
    const r = await render();
    const end = () => r.root.findByType(FlatList).props.onEndReached();
    await act(async () => { await Promise.all([end(), end()]); });
    expect(mockGetDeletedPhotos).toHaveBeenCalledTimes(2);
    await press(r, 'trash-photo-42');
    const focus = async (on: boolean) => {
      mockFocused = on;
      await act(async () => r.update(<ApiContext.Provider value={{ baseUrl: 'http://nas-a' } as any}><PaperProvider><RecentlyDeletedScreen route={{ params: { mode: 'film' } }} /></PaperProvider></ApiContext.Provider>));
    };
    await focus(false);
    let resolveFirst!: (value: typeof first) => void;
    mockGetDeletedPhotos.mockReturnValueOnce(new Promise(resolve => { resolveFirst = resolve; })).mockResolvedValueOnce(page([42, 43]));
    await focus(true);
    expect(r.root.findByType(FlatList).props.data).toHaveLength(42);
    expect(nodeText(r, 'trash-selected-count')).toBe('1 selected');
    await act(async () => { resolveFirst(first); });
    expect(r.root.findByType(FlatList).props.data.slice(-2).map((p: any) => p.id)).toEqual([42, 43]);
    expect(nodeText(r, 'trash-selected-count')).toBe('1 selected');
  });

  test('retries the failed page without skipping photos or clearing earlier pages', async () => {
    mockGetDeletedPhotos.mockRejectedValueOnce(new Error('offline'));
    const r = await render();
    const retry = () => r.root.findByProps({ testID: 'trash-retry' }).props.onPress();
    mockGetDeletedPhotos.mockResolvedValueOnce(page([1, 2], true));
    await act(async () => { await retry(); });
    expect(mockGetDeletedPhotos).toHaveBeenLastCalledWith('film', 1, 40);
    mockGetDeletedPhotos.mockRejectedValueOnce(new Error('offline'));
    await act(async () => { await r.root.findByType(FlatList).props.onEndReached(); });
    expect(r.root.findByType(FlatList).props.data.map((p: any) => p.id)).toEqual([1, 2]);
    mockGetDeletedPhotos.mockResolvedValueOnce(page([2, 3]));
    await act(async () => { await retry(); });
    expect(mockGetDeletedPhotos).toHaveBeenLastCalledWith('film', 2, 40);
    expect(r.root.findByType(FlatList).props.data.map((p: any) => p.id)).toEqual([1, 2, 3]);
  });

  test('keeps a partial row at three-column size while the last photos are restored', async () => {
    mockGetDeletedPhotos.mockResolvedValueOnce(page([1, 2])).mockResolvedValueOnce(page([2])).mockResolvedValueOnce(page([]));
    mockRestorePhotos.mockImplementation(async (ids: number[]) => ({ ok: true, restored_ids: ids, already_active_ids: [], unavailable_ids: [] }));
    const r = await render();
    const size = () => StyleSheet.flatten(r.root.findByProps({ testID: 'trash-photo-2' }).props.style);
    expect(size()).toMatchObject({ width: '33.333333%', aspectRatio: 1 });
    await press(r, 'trash-photo-2');
    const restoreFirst = r.root.findByProps({ testID: 'restore-photo-1' }).props.onPress;
    await act(async () => { await Promise.all([restoreFirst(), restoreFirst()]); });
    expect(mockRestorePhotos).toHaveBeenCalledTimes(1);
    expect(size()).toMatchObject({ width: '33.333333%', aspectRatio: 1 });
    expect(nodeText(r, 'trash-selected-count')).toBe('1 selected');
    await press(r, 'Restore selected');
    expect(r.root.findByType(FlatList).props.data).toHaveLength(0);
  });

  test('localizes photo controls and announces the photo name', async () => {
    await setLanguage('zh');
    mockGetDeletedPhotos.mockResolvedValue(page([7]));
    const r = await render();
    expect(r.root.findByProps({ accessibilityLabel: '选择 7.jpg' }).props.accessibilityState.checked).toBe(false);
    expect(r.root.findByProps({ accessibilityLabel: '恢复 7.jpg' }).props.accessibilityRole).toBe('button');
    await press(r, 'trash-photo-7');
    expect(nodeText(r, 'trash-selected-count')).toBe('已选择 1 张');
    expect(r.root.findByProps({ accessibilityLabel: '选择 7.jpg' }).props.accessibilityState.checked).toBe(true);
  });

  test('preserves selection across pages and batch restores selected IDs', async () => {
    mockGetDeletedPhotos.mockResolvedValueOnce(page(Array.from({ length: 40 }, (_, i) => i + 1), true)).mockResolvedValueOnce(page([41, 42]));
    const r = await render();
    await press(r, 'trash-photo-1');
    const list = r.root.findByType(FlatList);
    await act(async () => { await list.props.onEndReached(); });
    expect(mockGetDeletedPhotos).toHaveBeenCalledTimes(2);
    await press(r, 'trash-photo-41');
    expect(nodeText(r, 'trash-selected-count')).toBe('2 selected');
    expect(mockGetDeletedPhotos).toHaveBeenNthCalledWith(2, 'film', 2, 40);

    mockRestorePhotos.mockResolvedValue({ ok: true, restored_ids: [1, 41], already_active_ids: [], unavailable_ids: [] });
    // Refresh all loaded offsets after the restore.
    mockGetDeletedPhotos.mockResolvedValueOnce(page([2, ...Array.from({ length: 39 }, (_, i) => i + 3)], true)).mockResolvedValueOnce(page([42]));
    await press(r, 'Restore selected');
    expect(mockRestorePhotos).toHaveBeenCalledWith([1, 41]);
    expect(r.root.findAllByProps({ testID: 'trash-photo-42' }).length).toBeGreaterThan(0);
    expect(nodeText(r, 'trash-status')).toBe('Restored: 2 · Already in gallery: 0 · Unavailable: 0');
  });

  test('partial restore keeps only unavailable IDs selected for retry', async () => {
    mockGetDeletedPhotos.mockResolvedValue(page([1, 2]));
    const r = await render();
    await press(r, 'trash-photo-1');
    await press(r, 'trash-photo-2');
    mockRestorePhotos.mockResolvedValueOnce({ ok: true, restored_ids: [1], already_active_ids: [], unavailable_ids: [2] });
    mockGetDeletedPhotos.mockResolvedValueOnce(page([2]));
    await press(r, 'Restore selected');
    expect(nodeText(r, 'trash-status')).toBe('Restored: 1 · Already in gallery: 0 · Unavailable: 1');
    expect(nodeText(r, 'trash-selected-count')).toBe('1 selected');
    mockRestorePhotos.mockResolvedValueOnce({ ok: true, restored_ids: [2], already_active_ids: [], unavailable_ids: [] });
    mockGetDeletedPhotos.mockResolvedValueOnce(page([]));
    await press(r, 'Restore selected');
    expect(mockRestorePhotos).toHaveBeenNthCalledWith(2, [2]);
  });

  test('single restore invalidates gallery and favorites caches', async () => {
    mockGetDeletedPhotos.mockResolvedValueOnce(page([7])).mockResolvedValueOnce(page([]));
    mockRestorePhotos.mockResolvedValue({ ok: true, restored_ids: [7], already_active_ids: [], unavailable_ids: [] });
    const r = await render();
    await press(r, 'restore-photo-7');
    expect(mockRestorePhotos).toHaveBeenCalledWith([7]);
    expect(invalidateQueries).toHaveBeenCalledWith('overview@http://nas-a#film/');
    expect(invalidateQueries).toHaveBeenCalledWith('favorites@http://nas-a#film');
    expect(invalidateQueries).not.toHaveBeenCalledWith('digitalPhotos@http://nas-a?');
  });

  describe.each(['film', 'digital'] as const)('%s cache', mode => {
    test.each(['blur', 'unmount', 'other-server', 'other-account', 'invalid-response'])('late restore after %s only refreshes the initiating gallery', async (transition) => {
      mockMode = mode;
      const origin = 'http://nas-a';
      const other = 'http://nas-a.example';
      const keys = (url: string, cachedMode: typeof mode) => [
        `overview@${url}#${cachedMode}/data`, `favorites@${url}#${cachedMode}`,
        `tags@${url}#${cachedMode}`, `tagPhotos:3@${url}#${cachedMode}`,
        ...(cachedMode === 'film' ? [`negatives@${url}`, `rollPhotos:99@${url}`] : [
          `digitalPhotos@${url}?year=&month=`, `digitalFacets@${url}`, `digitalAlbums@${url}`,
          `digitalAlbumPhotos@${url}.19`, `digitalAlbumPhotos@${url}.29.recursive`,
        ]),
      ];
      const untouched = [...keys(origin, mode === 'film' ? 'digital' : 'film'), ...keys(other, 'film'), ...keys(other, 'digital')];
      for (const key of [...keys(origin, mode), ...untouched]) setQueryData(key, 'cached');
      mockGetDeletedPhotos.mockResolvedValueOnce(page([7])).mockResolvedValue(page([9]));
      let resolveRestore!: (result: any) => void;
      mockRestorePhotos.mockReturnValueOnce(new Promise(resolve => { resolveRestore = resolve; }));
      const r = await render(origin);
      let operation!: Promise<void>;
      await act(async () => { operation = r.root.findByProps({ testID: 'restore-photo-7' }).props.onPress(); });
      mockFocused = transition === 'other-server' || transition === 'other-account';
      if (transition === 'other-account') { mockAuthRevision++; mockAuthToken = 'account-b'; }
      await act(async () => r.update(transition === 'unmount' ? <></> :
        <ApiContext.Provider value={{ baseUrl: transition === 'other-server' ? other : origin } as any}>
          <PaperProvider><RecentlyDeletedScreen route={{ params: { mode } }} /></PaperProvider>
        </ApiContext.Provider>));
      const before = mockGetDeletedPhotos.mock.calls.length;
      await act(async () => {
        resolveRestore({ ok: true, restored_ids: transition === 'invalid-response' ? [] : [7], already_active_ids: [], unavailable_ids: [] });
        await operation;
      });
      const invalidateOrigin = !['other-account', 'invalid-response'].includes(transition);
      for (const key of keys(origin, mode)) expect(getQueryData(key)).toBe(invalidateOrigin ? undefined : 'cached');
      for (const key of untouched) expect(getQueryData(key)).toBe('cached');
      expect(mockGetDeletedPhotos).toHaveBeenCalledTimes(before);
    });
  });

  test('invalid or incomplete restore responses do not look successful', async () => {
    mockGetDeletedPhotos.mockResolvedValue(page([8]));
    const r = await render();
    await press(r, 'trash-photo-8');
    mockRestorePhotos.mockResolvedValue({ ok: true, restored_ids: [8], already_active_ids: [], unavailable_ids: [8] });
    await press(r, 'Restore selected');
    expect(nodeText(r, 'trash-status')).toContain('incomplete restore result');
    expect(r.root.findByProps({ testID: 'trash-status' }).props.style[1].color).toBe(MD3LightTheme.colors.error);
  });

  test('after list refresh fails, next pagination retries from page one', async () => {
    mockGetDeletedPhotos.mockResolvedValueOnce(page(Array.from({ length: 40 }, (_, i) => i + 1), true));
    const r = await render();
    await press(r, 'trash-photo-1');
    mockRestorePhotos.mockResolvedValue({ ok: true, restored_ids: [1], already_active_ids: [], unavailable_ids: [] });
    mockGetDeletedPhotos.mockRejectedValueOnce(new Error('refresh failed'));
    await press(r, 'Restore selected');
    expect(nodeText(r, 'trash-status')).toContain('could not be refreshed');
    mockGetDeletedPhotos.mockResolvedValueOnce(page(Array.from({ length: 40 }, (_, i) => i + 2), true));
    await act(async () => { await r.root.findByType(FlatList).props.onEndReached(); });
    expect(mockGetDeletedPhotos).toHaveBeenLastCalledWith('film', 1, 40);
  });

  test('filters old-server active rows and reports request errors', async () => {
    mockGetDeletedPhotos.mockResolvedValueOnce({ data: [{ id: 1 }] });
    const r = await render();
    expect(r.root.findAllByProps({ testID: 'trash-photo-1' })).toHaveLength(0);
    expect(nodeText(r, 'trash-status')).toContain('does not support recently deleted');

    mockGetDeletedPhotos.mockRejectedValueOnce(new Error('offline'));
    // Focus effect is re-established by replacing the route/mode scope.
    mockMode = 'digital';
    await act(async () => r.update(<ApiContext.Provider value={{ baseUrl: 'http://nas-a' } as any}><PaperProvider><RecentlyDeletedScreen route={{ params: { mode: mockMode } }} /></PaperProvider></ApiContext.Provider>));
    await flush();
    expect(nodeText(r, 'trash-status')).toContain('offline');
  });

  test('ignores a late response after switching NAS', async () => {
    let resolveOld!: (value: any) => void;
    mockGetDeletedPhotos.mockReturnValueOnce(new Promise((resolve) => { resolveOld = resolve; })).mockResolvedValueOnce(page([90]));
    const r = await render('http://nas-a');
    await act(async () => r.update(<ApiContext.Provider value={{ baseUrl: 'http://nas-b' } as any}><PaperProvider><RecentlyDeletedScreen route={{ params: { mode: 'film' } }} /></PaperProvider></ApiContext.Provider>));
    await flush();
    await act(async () => { resolveOld(page([1])); await flush(); });
    expect(r.root.findAllByProps({ testID: 'trash-photo-90' }).length).toBeGreaterThan(0);
    expect(r.root.findAllByProps({ testID: 'trash-photo-1' })).toHaveLength(0);
  });

  test('ignores a late response after switching accounts on the same NAS', async () => {
    let resolveOld!: (value: any) => void;
    mockGetDeletedPhotos.mockReturnValueOnce(new Promise((resolve) => { resolveOld = resolve; })).mockResolvedValueOnce(page([91]));
    const r = await render('http://nas-a');
    mockAuthToken = 'account-b';
    await act(async () => r.update(<ApiContext.Provider value={{ baseUrl: 'http://nas-a' } as any}><PaperProvider><RecentlyDeletedScreen route={{ params: { mode: 'film' } }} /></PaperProvider></ApiContext.Provider>));
    await flush();
    await act(async () => { resolveOld(page([1])); await flush(); });
    expect(r.root.findAllByProps({ testID: 'trash-photo-91' }).length).toBeGreaterThan(0);
    expect(r.root.findAllByProps({ testID: 'trash-photo-1' })).toHaveLength(0);
  });
});
