import React from 'react';
import { Dimensions, FlatList, Text } from 'react-native';
import TestRenderer, { act } from 'react-test-renderer';
import { SafeAreaInsetsContext } from 'react-native-safe-area-context';
import { BottomTabBarHeightContext } from '@react-navigation/bottom-tabs';
import { Chip } from 'react-native-paper';
import DigitalPhotoGrid from '../src/components/digital/DigitalPhotoGrid';
import FavoritesScreen from '../src/screens/library/FavoritesScreen';
import NegativeScreen from '../src/screens/library/NegativeScreen';
import TagDetailScreen from '../src/screens/library/TagDetailScreen';
import { anchorAt, anchorOffset, buildPhotoRows, PHOTO_GAP, PHOTO_INSET } from '../src/utils/photoRows';

const mockPhotos = Array.from({ length: 301 }, (_, index) => ({ id: index + 1, film_name: index % 2 ? 'HP5' : 'Portra',
  width: [400, 160, 240, 800][index % 4], height: 240 }));
jest.mock('../src/hooks/useApiQuery', () => ({
  useApiQuery: () => ({ data: mockPhotos, loading: false, refreshing: false, refresh: jest.fn() }),
}));
jest.mock('@react-navigation/native', () => ({
  ...jest.requireActual('@react-navigation/native'),
  useRoute: () => ({ params: {} }),
}));
jest.mock('../src/components/CachedImage', () => () => null);
const navigation = { setOptions: jest.fn(), navigate: jest.fn() };
let tree: TestRenderer.ReactTestRenderer;
afterEach(() => { if (tree) act(() => tree.unmount()); });

function verifyRows(top: number) {
  const { data, getItemLayout } = tree.root.findByType(FlatList).props;
  expect(data.flatMap((r: any) => r.photos)).toEqual(mockPhotos);
  let offset = top;
  const width = Dimensions.get('window').width - PHOTO_INSET * 2;
  for (let i = 0; i < data.length; i++) {
    const row = data[i];
    expect(row.height).toBeGreaterThan(0);
    expect(row.frames ? Math.max(...row.frames.map((f: any) => f.x + f.width)) :
      row.widths.reduce((a: number, b: number) => a + b, 0) + (row.photos.length - 1) * PHOTO_GAP)
      .toBeLessThanOrEqual(width + 0.001);
    const layout = getItemLayout(data, i);
    expect(layout.offset).toBeCloseTo(offset);
    expect(layout.length).toBe(row.height + PHOTO_GAP);
    offset += layout.length;
  }
}

test('anchors the visible leftmost tile when packing changes the visual order', () => {
  const row = { photos: ['lower', 'upper', 'liked'], height: 161, frames: [
    { x: 241, y: 81, width: 119, height: 80 },
    { x: 241, y: 0, width: 119, height: 80 },
    { x: 0, y: 0, width: 240, height: 161 },
  ] };
  expect(anchorAt(row, 7)).toEqual({ photo: 'liked', distance: 7 });
  expect(anchorAt(row, -20)).toEqual({ photo: 'liked', distance: -20 });
  expect(anchorAt(row, 80.5)).toEqual({ photo: 'liked', distance: 80.5 });
  expect(anchorAt(row, 89)).toEqual({ photo: 'lower', distance: 8 });
  expect(anchorOffset(row, 0, 8)).toBe(89);
});

test('mixed photos retain aspect and order, panoramas are isolated and a final portrait stays small', () => {
  const ratios = [1.5, 2 / 3, 1, 3.2, 2 / 3];
  const rows = buildPhotoRows(ratios, 366, ratio => ratio);
  expect(rows.flatMap(r => r.photos)).toEqual(ratios);
  expect(rows.find(row => row.photos.includes(3.2))?.widths).toEqual([366]);
  rows.forEach(row => row.photos.forEach((ratio, i) => expect(row.widths[i] / row.height).toBeCloseTo(ratio)));
  expect(rows.at(-1)!.widths[0]).toBeLessThan(366 / 3);
});

test('portraits before a panorama get room alongside landscapes without moving a published row', () => {
  const ratios = [2 / 3, 1.5, 1.5, 2 / 3, 2.85];
  const rows = buildPhotoRows(ratios, 396, p => p);
  expect(rows.map(r => r.photos)).toEqual([ratios.slice(0, 2), ratios.slice(2, 4), [2.85]]);
  expect(rows[0].widths[0]).toBeGreaterThanOrEqual(396 / 5);
  expect(rows[1].widths[1]).toBeGreaterThanOrEqual(396 / 5);
  const first = ratios.slice(0, 3);
  const sealed = buildPhotoRows(ratios.map((ratio, i) => ({ ratio, i })), 396, p => p.ratio, p => p.i === 2);
  expect(sealed[0].photos.map(p => p.ratio)).toEqual(first);
  expect(buildPhotoRows(first, 396, p => p, undefined, true)).toEqual([]);
});

test.each([1.5, 4 / 3, 399 / 300, 16 / 9])('phone rows fit three landscapes edge to edge (aspect ratio %s)', ratio => {
  for (const width of [360, 393, 430]) {
    const rows = buildPhotoRows(Array(6).fill(ratio), width, p => p);
    expect(rows.map(row => row.photos.length)).toEqual([3, 3]);
    for (const row of rows) {
      expect(row.widths[0] + row.widths[1] + row.widths[2] + 2).toBeCloseTo(width);
      expect(row.widths[0] / row.height).toBeCloseTo(ratio);
    }
  }
});

test.each([1.5, 4 / 3, 399 / 300])('a portrait spans two landscape tiers at every position among %s landscapes', landscape => {
  for (const position of [0, 1, 2, 3]) {
    const photos = Array<number>(10).fill(landscape);
    photos[position] = 2 / 3;
    const rows = buildPhotoRows(photos, 393, p => p);
    const row = rows.find(r => r.photos.includes(2 / 3))!;
    const frames = row.frames!;
    const portrait = frames[row.photos.indexOf(2 / 3)];
    expect(portrait.height).toBeCloseTo(row.height);
    expect(Math.max(...frames.map(f => f.x + f.width))).toBeCloseTo(393);
    frames.forEach((f, i) => expect(f.width / f.height).toBeCloseTo(row.photos[i]));
    expect(frames).toEqual([...frames].sort((a, b) => a.y - b.y || a.x - b.x));
    const upper = frames.filter(f => f !== portrait && f.y === 0);
    const lower = frames.filter(f => f.y > 0);
    expect(upper.length).toBeGreaterThanOrEqual(1);
    expect(upper.length).toBeLessThanOrEqual(2);
    expect(lower.length).toBeGreaterThanOrEqual(1);
    expect(lower.length).toBeLessThanOrEqual(2);
    expect(lower[0].y - upper[0].height).toBeCloseTo(PHOTO_GAP);
    expect(lower[0].y + lower[0].height).toBeCloseTo(portrait.height);
    expect(rows.flatMap(r => r.photos)).toEqual(photos);
    for (let n = 1; n <= photos.length; n++) {
      const prefix = buildPhotoRows(photos.slice(0, n), 393, p => p, undefined, true);
      expect(prefix).toEqual(rows.slice(0, prefix.length));
    }
  }
});

test('four-photo blocks respect album, page and panorama boundaries, including a trailing portrait', () => {
  for (const position of [0, 1, 2, 3]) {
    const photos = [1.5, 1.5, 1.5, 1.5];
    photos[position] = 2 / 3;
    for (const rows of [
      buildPhotoRows(photos, 393, p => p),
      buildPhotoRows([...photos, 3.2], 393, p => p),
      buildPhotoRows([...photos.entries()], 393, entry => entry[1], entry => entry[0] === 3 ? 'fill' : false, true),
    ]) {
      if (position === 3) {
        expect(rows.slice(0, 2).map(r => r.widths.length)).toEqual([2, 2]);
        for (const row of rows.slice(0, 2)) expect(row.widths[0] + row.widths[1] + PHOTO_GAP).toBeCloseTo(393);
      } else {
        expect(rows[0].frames).toHaveLength(4);
        expect(rows[0].frames![position].height).toBeCloseTo(rows[0].height);
      }
    }
  }
  const lone = buildPhotoRows([2 / 3], 393, p => p, () => 'fill');
  expect(lone[0].widths[0]).toBeLessThan(393 / 3);
});

test('a spanning block keeps accessibility, taps, long presses and scroll restoration in photo order', () => {
  const press = jest.fn(), longPress = jest.fn();
  const scroll = jest.spyOn(FlatList.prototype, 'scrollToOffset').mockImplementation(() => {});
  const photos = [1.5, 1.5, 1.5, 1.5, 2 / 3, 1.5, 1.5, 1.5, 1.5, 1.5].map((r, i) => ({ id: i + 1, width: r * 600, height: 600 }));
  try {
    act(() => { tree = TestRenderer.create(<DigitalPhotoGrid baseUrl="" photos={photos} onPhotoPress={press} onPhotoLongPress={longPress} />); });
    const grid = () => tree.root.findByType(FlatList).props;
    const resize = (width: number) => act(() => grid().onLayout({ nativeEvent: { layout: { width } } }));
    resize(393);
    const row = grid().data.find((r: any) => r.frames);
    const nodes = grid().renderItem({ item: row }).props;
    const cells = nodes.children.map((node: any) => node.props.children.props);
    expect(nodes.experimental_accessibilityOrder).toEqual(cells.map((cell: any) => cell.nativeID));
    cells.forEach((cell: any, i: number) => {
      expect(cell.photo).toBe(row.photos[i]);
      expect(cell.height).toBeCloseTo(row.frames[i].height);
      cell.onPress(cell.photo);
      cell.onLongPress(cell.photo);
      expect(press).toHaveBeenLastCalledWith(cell.photo, row.start + i);
      expect(longPress).toHaveBeenLastCalledWith(cell.photo, row.start + i);
    });
    const lower = row.frames.findIndex((f: any) => f.y > 0);
    act(() => grid().onScroll({ nativeEvent: { contentOffset: { y: row.offset + row.frames[lower].y + 8 } } }));
    resize(856);
    const after = grid().data.find((r: any) => r.photos.includes(row.photos[lower]));
    const index = after.photos.indexOf(row.photos[lower]);
    expect(scroll).toHaveBeenLastCalledWith({ offset: after.offset + (after.frames?.[index].y ?? 0) + 8, animated: false });
  } finally { scroll.mockRestore(); }
});

test.each([[1.5, 0.48, 0.48, 4 / 3, 4 / 3], [1.33, 1, 1.33, 1.3, 0.48]])(
  'extra squares and narrow portraits preserve space in mixed rows (%j)', (...ratios) => {
    const rows = buildPhotoRows(ratios, 393, p => p);
    expect(rows.flatMap(r => r.photos)).toEqual(ratios);
    for (const row of rows.filter(r => r.photos.some(p => p < 1))) {
      expect(row.photos.length).toBeGreaterThan(1);
      expect(row.photos.filter(p => p > 1).length).toBeLessThanOrEqual(2);
    }
  },
);

test('a wide viewport keeps the portrait with its next two landscapes after a square and three landscapes', () => {
  const ratios = [1.05, 1.3, 1, 1.15, 2 / 3, 1.33, 1.33];
  const rows = buildPhotoRows(ratios, 856, p => p);
  expect(rows.map(r => r.photos)).toEqual([ratios.slice(0, 4), ratios.slice(4)]);
});

test('interior rows meet both edges at panorama and page boundaries', () => {
  const ratios = [1.5, 2.8, 0.67, 3, 1.5, 1.5, 1, 0.67, 1.5];
  const photos = ratios.map((ratio, id) => ({ id, ratio }));
  const rows = buildPhotoRows(photos, 393, p => p.ratio, p => p.id === 6);
  expect(rows.flatMap(row => row.photos)).toEqual(photos);
  expect(rows[0].photos).toEqual([photos[0]]);
  expect(rows[1].photos).toEqual([photos[1]]);
  for (const row of rows.slice(0, -1)) {
    expect(row.widths.reduce((sum, w) => sum + w, 0) + (row.widths.length - 1) * PHOTO_GAP).toBeCloseTo(393);
  }
});

test('a page ending in panorama then portrait stays dense and stable when more photos arrive', () => {
  const photos = [...Array(22).fill(1.5), 3, 0.5, 1.5, 1.5].map((ratio, id) => ({ ratio, id }));
  const layout = (n: number) => buildPhotoRows(photos.slice(0, n), 390, p => p.ratio, p => p.id === 23 ? 'fill' : false);
  const before = layout(24);
  expect(before.at(-1)?.photos.map(p => p.id)).toEqual([22, 23]);
  const [wide, portrait] = before.at(-1)!.frames!;
  expect(wide.width / wide.height).toBeCloseTo(3);
  expect(portrait.width / portrait.height).toBeCloseTo(0.5);
  expect(portrait.width).toBeGreaterThanOrEqual(390 / 5);
  expect(portrait.x + portrait.width).toBeCloseTo(390);
  expect(layout(26).slice(0, before.length)).toEqual(before);
});

test('album header height is included in every row offset', () => {
  act(() => { tree = TestRenderer.create(<DigitalPhotoGrid photos={mockPhotos} baseUrl="" onPhotoPress={jest.fn()}
    ListHeaderComponent={<Text>Subalbums</Text>} />); });
  for (const height of [96, 235]) {
    act(() => tree.root.findByType(FlatList).props.ListHeaderComponent.props.onLayout({
      nativeEvent: { layout: { height } },
    }));
    verifyRows(height);
  }
});

test.each([
  ['tag', <TagDetailScreen route={{ params: { tagId: 1 } }} navigation={navigation} />],
  ['favorites', <FavoritesScreen navigation={navigation} />],
  ['negatives', <NegativeScreen navigation={navigation} />],
] as const)('%s keeps the final partial row below its predecessor', (_name, screen) => {
  act(() => { tree = TestRenderer.create(screen); });
  verifyRows(0);
});

test('pagination and returning from a photo preserve the last published row and reader position', () => {
  const press = jest.fn();
  const scroll = jest.spyOn(FlatList.prototype, 'scrollToOffset').mockImplementation(() => {});
  try {
    const mount = (n: number) => <DigitalPhotoGrid photos={mockPhotos.slice(0, n)} baseUrl="" onPhotoPress={press} />;
    act(() => { tree = TestRenderer.create(mount(29)); });
    const grid = () => tree.root.findByType(FlatList).props;
    const before = grid().data;
    const end = before.at(-1);
    act(() => grid().onScroll({ nativeEvent: { contentOffset: { y: end.offset + 2 } } }));
    const button = grid().renderItem({ item: end }).props.children.at(-1).props.children;
    act(() => button.props.onPress(end.photos.at(-1)));
    expect(press).toHaveBeenCalledWith(mockPhotos[28], 28);
    act(() => tree.update(mount(65)));
    expect(grid().data.slice(0, before.length)).toEqual(before);
    expect(scroll).not.toHaveBeenCalled();
  } finally { scroll.mockRestore(); }
});

test('opening the final negative passes the selected film and filtered viewer index', () => {
  act(() => { tree = TestRenderer.create(<NegativeScreen navigation={navigation} />); });
  act(() => tree.root.findAllByType(Chip).find(chip => chip.props.children === 'Portra')!.props.onPress());
  const grid = tree.root.findByType(FlatList).props;
  const row = grid.data.at(-1);
  act(() => grid.renderItem({ item: row }).props.children.at(-1).props.children.props.onPress());
  expect(navigation.navigate).toHaveBeenCalledWith('PhotoView', expect.objectContaining({
    photo: mockPhotos[300], initialIndex: 150, negativeFilm: 'Portra', viewMode: 'negative',
  }));
});

test('edge-to-edge detail reserves the bottom inset once and the list above tabs uses ordinary spacing', () => {
  const render = (height?: number) => <SafeAreaInsetsContext.Provider value={{ top: 0, right: 0, bottom: 46, left: 0 }}>
    <BottomTabBarHeightContext.Provider value={height}>
      <DigitalPhotoGrid baseUrl="" photos={mockPhotos} onPhotoPress={jest.fn()} />
    </BottomTabBarHeightContext.Provider>
  </SafeAreaInsetsContext.Provider>;
  act(() => { tree = TestRenderer.create(render()); });
  expect(tree.root.findByType(FlatList).props.contentContainerStyle.paddingBottom).toBe(62);
  act(() => tree.update(render(102)));
  expect(tree.root.findByType(FlatList).props.contentContainerStyle.paddingBottom).toBe(16);
});
