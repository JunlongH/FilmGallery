import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { galleryImageSource } from '../src/utils/galleryImageSource';
import { usePhotoDimensions, galleryImageUrl, type GalleryPhoto } from '../src/hooks/usePhotoDimensions';

const mockLoad = jest.fn();
let mockRevision = 1;
let mockToken = 'first';
const mockListeners = new Set<() => void>();
jest.mock('expo-image', () => ({ Image: { loadAsync: (...args: any[]) => mockLoad(...args) } }));
jest.mock('../src/api/client', () => ({
  getAuthRevision: () => mockRevision,
  getAuthToken: () => mockToken,
  subscribeAuthChanges: (cb: () => void) => { mockListeners.add(cb); return () => mockListeners.delete(cb); },
}));
let latest: ReturnType<typeof usePhotoDimensions<GalleryPhoto>>;
function Probe({ photos, base, negative }: { photos: GalleryPhoto[]; base: string; negative?: boolean }) {
  latest = usePhotoDimensions(photos, base, negative);
  return null;
}
let tree: TestRenderer.ReactTestRenderer;
afterEach(() => { if (tree) act(() => tree.unmount()); mockLoad.mockReset(); });
const makeRef = (w: number, h: number) => ({ width: w, height: h, release: jest.fn() });

test('legacy portrait and panorama thumbnails are measured with auth, and full scans are never requested to size the grid', async () => {
  const photos = [
    { id: 1, thumb_rel_path: 'portrait.jpg' },
    { id: 2, positive_thumb_rel_path: 'panorama.jpg' },
    { id: 3, full_rel_path: 'large.tif' },
    { id: 4, width: 300, height: 200, orientation: 6 },
  ];
  mockLoad.mockImplementation(async source => source.uri.endsWith('portrait.jpg') ? makeRef(160, 240) : makeRef(400, 100));
  await act(async () => { tree = TestRenderer.create(<Probe photos={photos} base="https://legacy" />); });
  expect([...latest.ratios.values()]).toEqual([2 / 3, 4, 1, 2 / 3]);
  expect(mockLoad.mock.calls.map(([source]) => source.uri)).toEqual([
    'https://legacy/uploads/portrait.jpg', 'https://legacy/uploads/panorama.jpg',
  ]);
  expect(mockLoad.mock.calls[0][0].headers).toEqual({ Authorization: 'Bearer first' });
  expect(galleryImageUrl('https://legacy', { id: 4, negative_thumb_rel_path: 'n.jpg', positive_thumb_rel_path: 'p.jpg' }, true))
    .toBe('https://legacy/uploads/n.jpg');
});

test('changing server and credentials discards queued old thumbnails and never applies their results to a new account', async () => {
  const old = 'https://one', next = 'https://two';
  const slow = Array.from({ length: 4 }, (_, i) => ({ id: i + 1, thumb_rel_path: 'hold' + i + '.jpg' }));
  const queued = [{ id: 5, thumb_rel_path: 'queued.jpg' }];
  const finishes: (() => void)[] = [];
  mockLoad.mockImplementation((source) => {
    if (source.uri.startsWith(old)) return new Promise(resolve => finishes.push(() => resolve(makeRef(4, 1))));
    return Promise.resolve(makeRef(1, 2));
  });
  await act(async () => { tree = TestRenderer.create(<><Probe photos={slow} base={old} /><Probe photos={queued} base={old} /></>); });
  expect(mockLoad).toHaveBeenCalledTimes(4);
  await act(async () => {
    mockRevision++;
    mockToken = 'second';
    tree.update(<Probe photos={queued} base={next} />);
    mockListeners.forEach(cb => cb());
  });
  expect(mockLoad.mock.calls.at(-1)![0]).toMatchObject({ uri: next + '/uploads/queued.jpg', headers: { Authorization: 'Bearer second' } });
  await act(async () => { finishes.forEach(finish => finish()); });
  expect(mockLoad.mock.calls.some(([source]) => source.uri === old + '/uploads/queued.jpg')).toBe(false);
  expect(mockLoad.mock.calls.some(([source]) => source.uri.startsWith(old) && source.headers.Authorization === 'Bearer second')).toBe(false);
  expect(latest.ratios.get(5)).toBe(0.5);
  const firstKey = mockLoad.mock.calls.at(-1)![0].cacheKey;
  mockLoad.mockResolvedValue(makeRef(3, 1));
  await act(async () => { mockRevision++; mockToken = 'third'; mockListeners.forEach(cb => cb()); });
  expect(mockLoad.mock.calls.at(-1)![0].cacheKey).not.toBe(firstKey);
  expect(mockLoad.mock.calls.at(-1)![0].headers.Authorization).toBe('Bearer third');
  expect(latest.ratios.get(5)).toBe(3);
});

test('a legacy library prepares a bounded first page and reveals the next batch on demand', async () => {
  const photos = Array.from({ length: 80 }, (_, i) => ({ id: i, thumb_rel_path: 'frame' + i + '.jpg' }));
  mockLoad.mockResolvedValue(makeRef(3, 2));
  await act(async () => { tree = TestRenderer.create(<Probe photos={photos} base="https://long" />); });
  expect(latest.visible).toHaveLength(24);
  expect(mockLoad).toHaveBeenCalledTimes(24);
  await act(async () => { latest.revealMore(); });
  expect(latest.visible).toHaveLength(48);
  expect(latest.breaks.has(23)).toBe(true);
  expect(mockLoad).toHaveBeenCalledTimes(48);
});

test('an absolute third-party image stays public and gallery cache keys contain no credential', () => {
  const uri = 'https://our.gallery.example/uploads/frame.jpg';
  const thirdParty = 'https://our.gallery.example.cdn.test/photo.jpg';
  expect(galleryImageSource(thirdParty, 'https://our.gallery.example', undefined, 'credential', 84)).toEqual({ uri: thirdParty });
  const source = galleryImageSource(uri, 'https://our.gallery.example', undefined, 'credential', 84);
  expect(source.headers).toEqual({ Authorization: 'Bearer credential' });
  expect(source.cacheKey).not.toContain('credential');
  expect(galleryImageSource(uri, 'https://our.gallery.example', undefined, null, 85)).toEqual({ uri });
});

test('a displayed thumbnail corrects EXIF or stale metadata; repeated sampled sizes keep the rows stable', async () => {
  jest.useFakeTimers();
  try {
    const photos = [{ id: 1, width: 300, height: 200, orientation: 6, thumb_rel_path: 'sideways.jpg' }];
    await act(async () => { tree = TestRenderer.create(<Probe photos={photos} base="https://rotated" />); });
    expect(latest.ratios.get(1)).toBeCloseTo(2 / 3);
    const uri = 'https://rotated/uploads/sideways.jpg';
    const report = latest.reportImageSize;
    await act(async () => { report(uri, 600, 400); jest.advanceTimersByTime(25); });
    expect(latest.ratios.get(1)).toBe(1.5);
    const stable = latest.ratios;
    await act(async () => { report(uri, 301, 200); jest.advanceTimersByTime(25); });
    expect(latest.ratios).toBe(stable);
    await act(async () => { mockRevision++; mockListeners.forEach(cb => cb()); });
    await act(async () => { report(uri, 200, 600); jest.advanceTimersByTime(25); });
    expect(latest.ratios.get(1)).toBeCloseTo(2 / 3);
  } finally {
    jest.useRealTimers();
  }
});

test('a timed-out probe is provisional and native thumbnail dimensions win over its late result', async () => {
  jest.useFakeTimers();
  try {
    const photos = [{ id: 1, thumb_rel_path: 'first.jpg' }, { id: 2, thumb_rel_path: 'second.jpg' }];
    const finish: ((value: ReturnType<typeof makeRef>) => void)[] = [];
    mockLoad.mockImplementation(() => new Promise(resolve => finish.push(resolve)));
    await act(async () => { tree = TestRenderer.create(<Probe photos={photos} base="https://slow" />); });
    await act(async () => { jest.advanceTimersByTime(2401); });
    expect(latest.visible).toEqual(photos);
    await act(async () => {
      latest.reportImageSize('https://slow/uploads/first.jpg', 300, 450);
      jest.advanceTimersByTime(25);
    });
    expect(latest.ratios.get(1)).toBeCloseTo(2 / 3);
    await act(async () => { finish[0](makeRef(500, 500)); finish[1](makeRef(500, 250)); });
    await act(async () => { jest.advanceTimersByTime(25); });
    expect([...latest.ratios.values()]).toEqual([2 / 3, 2]);
  } finally {
    jest.useRealTimers();
  }
});
