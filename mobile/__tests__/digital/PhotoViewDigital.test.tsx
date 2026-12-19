import React from 'react';
import { View, Text } from 'react-native';
import { Provider as PaperProvider } from 'react-native-paper';
import TestRenderer, { act } from 'react-test-renderer';

let mockViewer: any;

jest.mock('react-native-gesture-handler', () => ({
  ...jest.requireActual('react-native-gesture-handler'),
  GestureDetector: ({ children }: { children: React.ReactNode }) => children,
}));

jest.mock('react-native-image-viewing', () => {
  const R = require('react');
  return function MockImageView(props: any) {
    mockViewer = props;
    return R.createElement(
      R.Fragment,
      null,
      props.HeaderComponent ? props.HeaderComponent() : null,
      props.FooterComponent ? props.FooterComponent() : null,
    );
  };
});

jest.mock('expo-file-system/legacy', () => ({
  cacheDirectory: 'file:///cache/', makeDirectoryAsync: jest.fn().mockResolvedValue(undefined),
  writeAsStringAsync: jest.fn().mockResolvedValue(undefined), deleteAsync: jest.fn().mockResolvedValue(undefined)
}));
jest.mock('expo-media-library', () => ({ getPermissionsAsync: jest.fn(), requestPermissionsAsync: jest.fn(), saveToLibraryAsync: jest.fn() }));
jest.mock('expo-image', () => {
  const R = require('react');
  const { View } = require('react-native');
  return { Image: function FakeImage() { return R.createElement(View, null); } };
});

jest.mock('../../src/api/client', () => ({
  api: {
    http: { get: jest.fn().mockResolvedValue([]), post: jest.fn().mockResolvedValue({}), put: jest.fn().mockResolvedValue({}), delete: jest.fn().mockResolvedValue({}) },
    photos: { delete: jest.fn().mockResolvedValue({}), getRandom: jest.fn() },
  },
  getAuthToken: () => null,
  getAuthRevision: jest.fn(() => 0),
  subscribeApiErrors: () => () => {},
}));

jest.mock('../../src/components/CachedImage', () => {
  const R = require('react');
  const { View } = require('react-native');
  return function FakeCachedImage() { return R.createElement(View, null); };
});
jest.mock('../../src/components/TagEditModal', () => () => null);
jest.mock('../../src/components/NoteEditModal', () => () => null);
jest.mock('../../src/components/digital/AlbumPickerSheet', () => () => null);
jest.mock('../../src/components/digital/ExifSheet', () => () => null);

// react-native Alert.alert — used by delete confirm. Stub to no-op.
jest.mock('react-native/Libraries/Alert/Alert', () => ({ alert: jest.fn() }), { virtual: true });

import { setQueryData, getQueryData } from '../../src/api/queryCache';
import PhotoGesturePage, { movePhoto, PagerGestureContext } from '../../src/screens/viewing/PhotoGesturePage';
import PhotoViewScreen from '../../src/screens/viewing/PhotoViewScreen';
import { Icon } from '../../src/components/ui';
import { ApiContext } from '../../src/context/ApiContext';

const BASE = 'http://test.local';

function renderScreen(routeParams: any) {
  return TestRenderer.create(
    React.createElement(
      PaperProvider,
      null,
      React.createElement(
        ApiContext.Provider,
        { value: { baseUrl: BASE } as any },
        React.createElement(PhotoViewScreen, { route: routeParams, navigation: { goBack: jest.fn(), push: jest.fn() } }),
      ),
    ),
  );
}

async function settle(r: any, ticks = 3) {
  for (let i = 0; i < ticks; i++) {
    await act(async () => { await new Promise<void>((res) => setImmediate(() => res())); });
  }
}

function findByAccessibilityLabel(r: any, label: string): any {
  // findAllByProps traverses descendants too — TouchableOpacity passes its
  // accessibilityLabel down to its internal Animated(View) child, so a single
  // labeled button can yield several matches. Use > 0 / === 0 as the
  // existence predicate instead of asserting exact counts.
  return r.root.findAllByProps({ accessibilityLabel: label });
}

function pressLabel(r: any, label: string) {
  const button = findByAccessibilityLabel(r, label).find((n: any) => typeof n.props.onPress === 'function');
  act(() => button.props.onPress());
}

function allText(r: any): string[] {
  return r.root.findAllByType('Text').map((n: any) => n.props?.children).filter((s: any) => typeof s === 'string') as string[];
}

describe('PhotoViewScreen digital branch (C-12)', () => {
  test('map paging waits for each full record before enabling favorites and notes', async () => {
    const { api } = require('../../src/api/client');
    const note = require('../../src/components/NoteEditModal');
    const rows = [{ id: 94, source_type: 'film' }, { id: 95, source_type: 'film' }];
    setQueryData('map-test-place', rows);
    let finishFirst!: (value: any) => void;
    let finishSecond!: (value: any) => void;
    api.http.get.mockImplementationOnce(() => new Promise(resolve => { finishFirst = resolve; }))
      .mockImplementationOnce(() => new Promise(resolve => { finishSecond = resolve; }));
    let r: any;
    await act(async () => { r = renderScreen({ params: { photo: rows[0], photosKey: 'map-test-place', hydrateDetails: true } }); });
    expect(findByAccessibilityLabel(r, '收藏')).toHaveLength(0);
    await act(async () => { mockViewer.onImageIndexChange(1); });
    await act(async () => { finishFirst({ id: 94, rating: 0, caption: 'Old' }); });
    expect(findByAccessibilityLabel(r, '收藏')).toHaveLength(0);
    await act(async () => { finishSecond({ id: 95, rating: 1, caption: 'Keep this note', tags: ['coast'] }); });
    expect(api.http.get).toHaveBeenCalledWith('/api/photos/single/95');
    expect(findByAccessibilityLabel(r, '收藏')[0].props.accessibilityState.selected).toBe(true);
    expect(r.root.findByType(note).props.initialValue).toBe('Keep this note');
    expect(mockViewer.images.map((image: any) => image.id)).toEqual([94, 95]);
    await act(async () => { r.unmount(); });
  });
  test('opening a linked album keeps the active viewer on the navigation stack', async () => {
    const { api } = require('../../src/api/client');
    api.http.get.mockResolvedValueOnce([{ id: 47, title: 'Harbour' }]);
    let r: any;
    await act(async () => {
      r = renderScreen({ params: { photo: { id: 8 }, source_type: 'digital' } });
    });
    pressLabel(r, '信息');
    await settle(r);
    pressLabel(r, 'Harbour');
    expect(r.root.findByType(PhotoViewScreen).props.navigation.push)
      .toHaveBeenCalledWith('DigitalAlbumDetail', { id: 47, title: 'Harbour' });
    await act(async () => r.unmount());
  });

  test('digital photo: no negative-toggle button, has add/delete buttons', async () => {
    const digitalPhoto = {
      id: 1,
      source_type: 'digital',
      positive_rel_path: 'p1.jpg',
      camera: 'Fujifilm X-T5',
      lens: 'XF 35mm f/1.4',
      focal_length: 35,
      aperture: '1.4',
      shutter_speed: '1/500',
      iso: 200,
      date_taken: '2024-05-01T10:00:00Z',
    };
    let r: any;
    await act(async () => {
      r = renderScreen({ params: { photo: digitalPhoto, photosKey: 'test', initialIndex: 0 } });
    });
    await settle(r);

    expect(findByAccessibilityLabel(r, '加入相册')).toHaveLength(0);
    expect(findByAccessibilityLabel(r, '下载').length).toBeGreaterThan(0);
    act(() => mockViewer.onSingleTap());
    for (const label of ['收藏', '信息', '下载', '更多', '返回']) expect(findByAccessibilityLabel(r, label)).toHaveLength(0);
    act(() => mockViewer.onSingleTap());
    pressLabel(r, '更多');
    expect(findByAccessibilityLabel(r, '加入相册').length).toBeGreaterThan(0);
    expect(findByAccessibilityLabel(r, '删除照片').length).toBeGreaterThan(0);

    const iconNames = r.root.findAllByType(Icon).map((n: any) => n.props?.name);
    expect(iconNames).not.toContain('contrast');
    expect(iconNames).not.toContain('palette');
  });

  test('digital photo: renders EXIF summary line with camera + iso', async () => {
    const digitalPhoto = {
      id: 2,
      source_type: 'digital',
      positive_rel_path: 'p2.jpg',
      camera: 'Sony A7R V',
      iso: 800,
      focal_length: 85,
      aperture: '2.8',
      shutter_speed: '1/125',
    };
    let r: any;
    await act(async () => {
      r = renderScreen({ params: { photo: digitalPhoto, photosKey: 'test', initialIndex: 0 } });
    });
    await settle(r);

    expect(allText(r).some(s => s.includes('Sony A7R V'))).toBe(false);
    pressLabel(r, '信息');
    const texts = allText(r);
    // exifSummary joins parts with ' · '. Camera and ISO must appear.
    const exifLine = texts.find((s) => s.includes('Sony A7R V') && s.includes('ISO 800'));
    expect(exifLine).toBeTruthy();
    expect(exifLine).toContain('85mm');
    expect(exifLine).toContain('f/2.8');
  });

  test('saves the server-selected file type and Unicode name to the device library', async () => {
    const fs = require('expo-file-system/legacy');
    const media = require('expo-media-library');
    media.getPermissionsAsync.mockResolvedValue({ granted: true });
    const name = '影集 甲.tif';
    const fetch = jest.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true, blob: async () => ({ type: 'image/tiff' }),
      headers: { get: (key: string) => key === 'content-type' ? 'image/tiff' :
        "attachment; filename=fallback.tif; filename*=UTF-8''" + encodeURIComponent(name) },
    } as Response);
    const originalReader = globalThis.FileReader;
    globalThis.FileReader = class {
      result = 'data:image/tiff;base64,AAAA';
      onload: (() => void) | null = null;
      readAsDataURL() { this.onload?.(); }
    } as any;
    let r: any;
    try {
      await act(async () => { r = renderScreen({ params: { photo: { id: 7, source_type: 'digital', filename: '影集 甲.ARW' } } }); });
      await settle(r);
      let button = r.root.findAllByType(Icon).find((icon: any) => icon.props.name === 'download');
      while (button && typeof button.props.onPress !== 'function') button = button.parent;
      await act(async () => { await button.props.onPress(); });
      const savedUri = media.saveToLibraryAsync.mock.calls[0][0];
      expect(decodeURIComponent(savedUri)).toMatch(/影集 甲\.tif$/);
      expect(fs.deleteAsync).toHaveBeenCalledWith(savedUri.slice(0, savedUri.lastIndexOf('/') + 1), { idempotent: true });
    } finally {
      fetch.mockRestore();
      globalThis.FileReader = originalReader;
      await act(async () => { r?.unmount(); });
    }
  });

  test('regression: film photo with negative renders the negative-toggle button', async () => {
    const filmPhoto = {
      id: 3,
      source_type: 'film',
      positive_rel_path: 'p3.jpg',
      negative_rel_path: 'n3.jpg',
      roll_id: 11,
      filename: 'frame_03.jpg',
    };
    let r: any;
    const unscanned = { id: 4, source_type: 'film', positive_rel_path: 'p4.jpg' };
    setQueryData('test-film-variants', [filmPhoto, unscanned]);
    await act(async () => {
      r = renderScreen({ params: { photo: filmPhoto, photosKey: 'test-film-variants', initialIndex: 0 } });
    });
    await settle(r);

    pressLabel(r, '更多');
    const iconNames = r.root.findAllByType(Icon).map((n: any) => n.props?.name);
    expect(iconNames).toContain('contrast');

    pressLabel(r, '查看底片');
    expect(mockViewer.images[0].uri).toBe(BASE + '/uploads/n3.jpg');
    pressLabel(r, '更多');
    expect(findByAccessibilityLabel(r, '加入相册')).toHaveLength(0);
    expect(findByAccessibilityLabel(r, '删除照片')).toHaveLength(0);
    pressLabel(r, '关闭');
    await act(async () => mockViewer.onImageIndexChange(1));
    pressLabel(r, '更多');
    expect(findByAccessibilityLabel(r, '查看正片')).toHaveLength(0);
    expect(findByAccessibilityLabel(r, '查看底片')).toHaveLength(0);
  });
});

describe('PhotoViewScreen page identity and geometry', () => {
  const rows = [
    { id: 41, source_type: 'digital', camera: 'Camera A', positive_rel_path: '41.jpg', rating: 0 },
    { id: 42, source_type: 'digital', camera: 'Camera B', full_rel_path: '42.jpg', rating: 0 },
  ];

  test('a queued dismiss and a close-button tap leave the viewer only once', async () => {
    let r: any;
    await act(async () => { r = renderScreen({ params: { photo: rows[0] } }); });
    const goBack = r.root.findByType(PhotoViewScreen).props.navigation.goBack;
    const button = findByAccessibilityLabel(r, '返回').find((node: any) => typeof node.props.onPress === 'function');
    act(() => { mockViewer.onRequestClose(); button.props.onPress(); });
    expect(goBack).toHaveBeenCalledTimes(1);
    await act(async () => r.unmount());
  });

  test('a delayed rating applies to its original photo after a swipe and keeps later cache edits', async () => {
    const key = 'delayed-viewer';
    setQueryData(key, rows);
    const put = require('../../src/api/client').api.http.put;
    let finish!: () => void;
    put.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
    let r: any;
    await act(async () => { r = renderScreen({ params: { photo: rows[0], photosKey: key } }); });
    let button = r.root.findAllByType(Icon).find((n: any) => n.props.name === 'heart');
    while (!button.props.onPress) button = button.parent;
    const putCount = put.mock.calls.length;
    await act(async () => { void button.props.onPress(); void button.props.onPress(); mockViewer.onImageIndexChange(1); });
    expect(put.mock.calls).toHaveLength(putCount + 1);
    await act(async () => { setQueryData(key, [rows[0], { ...rows[1], caption: 'edited B' }]); finish(); });
    expect(put).toHaveBeenCalledWith('/api/photos/41', { rating: 1 });
    expect(getQueryData<any[]>(key)?.map(p => [p.id, p.rating, p.caption])).toEqual([[41, 1, undefined], [42, 0, 'edited B']]);
    pressLabel(r, '信息');
    expect(allText(r)).toContain('Camera B');
    expect(r.root.findAllByType(Icon).find((n: any) => n.props.name === 'heart').props.fill).toBe('transparent');
    await act(async () => r.unmount());
  });

  test('opens the requested photo in reversed album order and keeps legacy full-path resolution', async () => {
    setQueryData('reversed-viewer', rows);
    let r: any;
    await act(async () => { r = renderScreen({ params: { photosKey: 'reversed-viewer', photo: rows[1], initialIndex: 0, reversed: true } }); });
    expect(mockViewer.images.map((s: any) => s.id)).toEqual([42, 41]);
    expect(mockViewer.images[0].uri).toBe(BASE + '/uploads/42.jpg');
    pressLabel(r, '信息');
    expect(allText(r)).toContain('Camera B');
    await act(async () => r.unmount());
  });

  test('liking a film negative updates its cached roll, film tag and favorites without switching the viewer', async () => {
    const negative = `negatives@${BASE}`;
    const roll = `rollPhotos:4@${BASE}`;
    const tag = `tagPhotos:6@${BASE}#film`;
    const favorites = `favorites@${BASE}#film`;
    const film = { ...rows[0], source_type: 'film', roll_id: 4, negative_rel_path: '41-negative.jpg' };
    for (const key of [negative, roll, tag]) setQueryData(key, [film]);
    setQueryData(favorites, []);
    let r: any;
    await act(async () => { r = renderScreen({ params: { photosKey: negative, photo: film, viewMode: 'negative' } }); });
    let heart = r.root.findAllByType(Icon).find((node: any) => node.props.name === 'heart');
    while (!heart.props.onPress) heart = heart.parent;
    await act(async () => { await heart.props.onPress(); });
    for (const key of [negative, roll, tag, favorites]) expect(getQueryData(key)).toEqual([{ ...film, rating: 1 }]);
    expect(mockViewer.images[0].uri).toBe(BASE + '/uploads/41-negative.jpg');
    await act(async () => r.unmount());
  });

  test('unliking a photo preserves the loaded favorites grid and the active paging session', async () => {
    const key = `favorites@${BASE}#digital`;
    const favorites = rows.map(row => ({ ...row, rating: 1 }));
    setQueryData(key, favorites);
    const album = `digitalAlbumPhotos@${BASE}.8.recursive`;
    const tag = `tagPhotos:9@${BASE}#digital`;
    const otherAlbum = `digitalAlbumPhotos@${BASE}.other.8`;
    for (const list of [album, tag, otherAlbum]) setQueryData(list, favorites);
    let r: any;
    await act(async () => { r = renderScreen({ params: { photosKey: key, photo: favorites[1], initialIndex: 1 } }); });
    const pressHeart = () => {
      let button = r.root.findAllByType(Icon).find((node: any) => node.props.name === 'heart');
      while (!button.props.onPress) button = button.parent;
      return button.props.onPress();
    };
    await act(async () => { await pressHeart(); });
    expect(getQueryData<any[]>(key)?.map(row => row.id)).toEqual([41]);
    for (const list of [album, tag]) expect(getQueryData<any[]>(list)?.map(p => p.rating)).toEqual([1, 0]);
    expect(getQueryData(otherAlbum)).toBe(favorites);
    expect(mockViewer.images.map((row: any) => row.id)).toEqual([41, 42]);
    pressLabel(r, '信息');
    expect(allText(r)).toContain('Camera B');
    pressLabel(r, '关闭');
    await act(async () => { await pressHeart(); });
    expect(getQueryData<any[]>(key)?.map(row => row.id).sort()).toEqual([41, 42]);
    for (const list of [album, tag]) expect(getQueryData<any[]>(list)?.map(p => p.rating)).toEqual([1, 1]);
    await act(async () => r.unmount());
  });

  test('a late rating response leaves a new account’s favorites untouched', async () => {
    const key = `favorites@${BASE}#digital`;
    const client = require('../../src/api/client');
    let finish!: () => void;
    client.api.http.put.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
    const previous = { ...rows[1], rating: 1 };
    setQueryData(key, [previous]);
    let r: any;
    await act(async () => { r = renderScreen({ params: { photosKey: key, photo: previous } }); });
    let button = r.root.findAllByType(Icon).find((node: any) => node.props.name === 'heart');
    while (!button.props.onPress) button = button.parent;
    const replacement = [{ ...rows[0], rating: 1 }];
    await act(async () => {
      const pending = button.props.onPress();
      client.getAuthRevision.mockReturnValueOnce(1);
      setQueryData(key, replacement);
      finish();
      await pending;
    });
    expect(getQueryData(key)).toBe(replacement);
    await act(async () => r.unmount());
  });

  test.each([
    ['Portra', [11, 13], 13],
    ['未知', [14], 14],
    [null, [11, 12, 13, 14], 14],
  ] as const)('negative film filter %s determines the entire paging session', async (negativeFilm, ids, target) => {
    const negatives = [
      { id: 11, film_name: 'Portra' }, { id: 12, film_name: 'HP5' },
      { id: 13, film_type: 'Portra' }, { id: 14 },
    ].map(p => ({ ...p, negative_rel_path: p.id + '.jpg' }));
    const key = 'negative-film-viewer';
    setQueryData(key, negatives);
    let r: any;
    await act(async () => { r = renderScreen({ params: {
      photo: negatives.find(p => p.id === target), photosKey: key, viewMode: 'negative', negativeFilm,
    } }); });
    expect(mockViewer.images.map((p: any) => p.id)).toEqual(ids);
    expect(mockViewer.imageIndex).toBe(ids.length - 1);
    await act(async () => { setQueryData(key, [...negatives].reverse()); });
    expect(mockViewer.images.map((p: any) => p.id)).toEqual(ids);
    await act(async () => r.unmount());
  });

  test.each([
    ['desc', [42, 41, 43], 0],
    ['asc', [41, 42, 43], 1],
  ])('album %s order opens the requested ID and pages in the same order as the grid', async (direction, ids, at) => {
    const key = 'chronological-viewer';
    const albumRows = [
      { ...rows[0], effective_date_taken: '2025-10-01' },
      { ...rows[1], effective_date_taken: '2025-10-02' },
      { ...rows[0], id: 43, camera: 'Undated', effective_date_taken: null },
    ];
    setQueryData(key, albumRows);
    let r: any;
    await act(async () => { r = renderScreen({ params: { photosKey: key, photo: albumRows[1], albumDateOrder: direction } }); });
    expect(mockViewer.images.map((s: any) => s.id)).toEqual(ids);
    expect(mockViewer.imageIndex).toBe(at);
    await act(async () => { mockViewer.onImageIndexChange(2); });
    pressLabel(r, '信息');
    expect(allText(r)).toContain('Undated');
    await act(async () => r.unmount());
  });

  test('delete confirmation stays with its photo and a late response cannot close the next screen', async () => {
    const recentKey = `overview@${BASE}#digital/recent`;
    setQueryData(recentKey, rows);
    setQueryData('delete-viewer', rows);
    const remove = require('../../src/api/client').api.photos.delete;
    const alert = jest.spyOn(require('react-native').Alert, 'alert').mockImplementation(() => {});
    let finish!: () => void;
    remove.mockClear().mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
    let r: any;
    await act(async () => { r = renderScreen({ params: { photosKey: 'delete-viewer', photo: rows[0] } }); });
    const goBack = r.root.findByType(PhotoViewScreen).props.navigation.goBack;
    function confirmDelete() {
      pressLabel(r, '更多');
      const button = findByAccessibilityLabel(r, '删除照片').find((node: any) => typeof node.props.onPress === 'function');
      act(() => button.props.onPress());
      const actions = alert.mock.calls[alert.mock.calls.length - 1][2] as any[];
      return actions.find(action => action.style === 'destructive').onPress;
    }
    const confirmFirst = confirmDelete();
    await act(async () => mockViewer.onImageIndexChange(1));
    await act(async () => confirmFirst());
    expect(remove).not.toHaveBeenCalled();
    expect(getQueryData(recentKey)).toEqual(rows);

    const confirmSecond = confirmDelete();
    let pending!: Promise<void>;
    act(() => { pending = confirmSecond(); });
    expect(remove).toHaveBeenCalledWith(42);
    await act(async () => r.unmount());
    await act(async () => { finish(); await pending; });
    expect(goBack).not.toHaveBeenCalled();
    expect(getQueryData(recentKey)).toBeUndefined();
    alert.mockRestore();
  });

  test('direct ID route loads a single usable page and negative mode uses only negative pixels', async () => {
    const film = { id: 43, negative_rel_path: 'source.jpg', negative_thumb_rel_path: 'negative.jpg', positive_thumb_rel_path: 'positive.jpg' };
    require('../../src/api/client').api.http.get.mockResolvedValueOnce(film);
    let r: any;
    await act(async () => { r = renderScreen({ params: { photoId: 43, viewMode: 'negative' } }); });
    expect(mockViewer.images).toHaveLength(1);
    expect(mockViewer.images[0]).toMatchObject({ id: 43, thumbUri: BASE + '/uploads/negative.jpg', uri: BASE + '/uploads/source.jpg' });
    await act(async () => r.unmount());
  });

  test.each(['tiff', 'DNG'])('legacy %s negative requests a JPEG preview and never substitutes a positive thumbnail', async ext => {
    let r: any;
    const film = { id: 44, negative_rel_path: 'scans/scan.' + ext, positive_thumb_rel_path: 'positive.jpg' };
    await act(async () => { r = renderScreen({ params: { photo: film, viewMode: 'negative' } }); });
    expect(mockViewer.images[0]).toMatchObject({ uri: BASE + '/api/filmlab/negative-preview/44', thumbUri: undefined });
    await act(async () => r.unmount());
  });

  test('a failed full image keeps the thumbnail on screen while retrying', async () => {
    const { Gesture } = require('react-native-gesture-handler');
    const { Image } = require('expo-image');
    const source = { id: 43, uri: 'negative.jpg', thumbUri: 'thumb.jpg', headers: { Authorization: 'Bearer viewer' } };
    jest.useFakeTimers();
    let r: any;
    try {
      await act(async () => {
        r = TestRenderer.create(
          <PagerGestureContext.Provider value={Gesture.Native()}>
            <PhotoGesturePage active imageSrc={source} viewport={{ width: 400, height: 700 }}
              onSingleTap={jest.fn()} onRequestClose={jest.fn()} />
          </PagerGestureContext.Provider>,
        );
      });
      const images = () => r.root.findAllByType(Image);
      const thumb = images()[0];
      expect(thumb.props.source).toEqual({ uri: source.thumbUri, headers: source.headers });
      act(() => { thumb.props.onLoad({ source: { width: 400, height: 300 } }); jest.advanceTimersByTime(120); });
      expect(images()[1].props.source).toEqual({ uri: source.uri, headers: source.headers });
      act(() => images()[1].props.onError());
      expect(images()).toEqual([thumb]);
      const retry = r.root.findAllByProps({ accessibilityRole: 'button' }).find((n: any) => n.props.onPress);
      act(() => retry.props.onPress());
      expect(images()[0]).toBe(thumb);
      act(() => images()[1].props.onLoad({ source: { width: 3200, height: 2400 } }));
      expect(images()).toHaveLength(2);
    } finally {
      await act(async () => r?.unmount());
      jest.useRealTimers();
    }
  });

  test('portrait pinch keeps the original off-centre detail when the fitted margin disappears', () => {
    const viewport = { width: 400, height: 700 };
    const start = { scale: 1, x: 0, y: 0 };
    expect(movePhoto(start, 1.4, 215, 350, 215, 350, viewport, 0.4).x).toBeCloseTo(0);
    const end = movePhoto(start, 2, 215, 350, 215, 350, viewport, 0.4);
    expect(end.x).toBe(-15);
    expect(movePhoto(end, 2, 170, 300, 182, 300, viewport, 0.4).x).toBe(-3);
  });
});
