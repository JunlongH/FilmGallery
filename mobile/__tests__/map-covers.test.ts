import { getLeafletHtml } from '../src/components/map/leafletHtml';
import { loadMapThumbnail } from '../src/components/map/loadMapThumbnail';

jest.mock('../src/api/client', () => ({ getAuthToken: () => 'test-token', getAuthRevision: () => 1 }));

test('Leaflet renders a representative cover with the full cluster count and falls back to another member', () => {
  const { JSDOM } = require('jsdom');
  const output: any[] = [];
  const frames: Function[] = [];
  const dom = new JSDOM(getLeafletHtml({ latitude: 22, longitude: 114 }), {
    runScripts: 'dangerously',
    beforeParse(window: any) {
      for (const key of ['addEventListener', 'removeEventListener']) {
        Object.defineProperty(window, key, { value: window[key].bind(window), configurable: true });
      }
      window.ReactNativeWebView = { postMessage: (message: string) => output.push(JSON.parse(message)) };
      window.requestAnimationFrame = (fn: Function) => frames.push(fn);
      window.cancelAnimationFrame = () => {};
      Object.defineProperty(window.HTMLElement.prototype, 'clientWidth', { get: () => 360 });
      Object.defineProperty(window.HTMLElement.prototype, 'clientHeight', { get: () => 640 });
      window.HTMLElement.prototype.getBoundingClientRect = () => ({ left: 0, right: 360, top: 0, bottom: 640 });
    },
  });
  const win = dom.window;
  const send = (type: string, payload: unknown) => win.document.dispatchEvent(new win.MessageEvent('message', { data: JSON.stringify({ type, payload }) }));
  const flush = () => frames.splice(0).forEach(fn => fn());
  const ids = () => output.filter(event => event.type === 'GET_THUMBNAIL').map(event => event.payload.id);
  const rows = [1, 2, 3].map(id => ({ id, latitude: 22, longitude: 114, hasThumbnail: id !== 1 }));
  try {
    send('UPDATE_PHOTOS', rows);
    flush();
    expect(ids()).toHaveLength(1);
    expect([2, 3]).toContain(ids()[0]);
    const pin = win.document.querySelector('.fg-photo-pin');
    expect(pin.textContent).toBe('3');
    send('THUMBNAIL', { id: ids()[0], image: null });
    flush();
    expect(new Set(ids())).toEqual(new Set([2, 3]));
    const image = 'data:image/jpeg;base64,YQ==';
    send('THUMBNAIL', { id: ids()[1], image });
    const showCover = (pin: HTMLElement, width: number, height: number) => {
      const img = pin.querySelector('img')!;
      expect(img.src).toBe(image);
      Object.defineProperty(img, 'naturalWidth', { configurable: true, value: width });
      Object.defineProperty(img, 'naturalHeight', { configurable: true, value: height });
      img.dispatchEvent(new win.Event('load'));
      expect(win.getComputedStyle(img).width).toBe('100%');
      expect(win.getComputedStyle(img).objectFit).toBe('contain');
      const frame = pin.querySelector<HTMLElement>('.fg-has-cover')!;
      return [parseInt(frame.style.width, 10), parseInt(frame.style.height, 10)];
    };
    const [wide, short] = showCover(pin, 900, 600);
    expect(wide).toBeGreaterThan(short);
    expect(pin.textContent).toBe('3');
    const selectedId = ids()[1];
    send('UPDATE_PHOTOS', [rows.find(row => row.id === selectedId)]);
    flush();
    expect(ids()).toHaveLength(3);
    send('THUMBNAIL', { id: selectedId, image });
    const singlePin = win.document.querySelector('.fg-photo-pin');
    const [narrow, tall] = showCover(singlePin, 600, 900);
    expect(narrow).toBeLessThan(tall);
    const [squareWidth, squareHeight] = showCover(singlePin, 600, 600);
    expect(squareWidth).toBe(squareHeight);
    expect(singlePin.style.marginTop).toBe(pin.style.marginTop);
    expect(singlePin.style.marginLeft).toBe(pin.style.marginLeft);
    singlePin.dispatchEvent(new win.MouseEvent('click', { bubbles: true }));
    expect(output.at(-1)).toMatchObject({ type: 'MARKER_PRESS', payload: { id: ids()[1] } });
  } finally {
    win.close();
  }
});

test('map thumbnail fetch uses bearer only for the configured gallery and rejects non-images', async () => {
  const original = globalThis.fetch;
  const fetcher = jest.fn().mockResolvedValue({ ok: true, headers: { get: (key: string) => key === 'content-type' ? 'text/html' : '1' }, blob: async () => ({ size: 1, type: '' }) });
  globalThis.fetch = fetcher;
  const signal = new AbortController().signal;
  try {
    await expect(loadMapThumbnail(['http://nas/uploads/p.jpg'], 'http://nas', undefined, signal)).resolves.toBeNull();
    expect(fetcher.mock.calls[0][1].headers).toEqual({ Authorization: 'Bearer test-token' });
    await expect(loadMapThumbnail(['https://other.test/p.jpg'], 'http://nas', undefined, signal)).resolves.toBeNull();
    expect(fetcher.mock.calls[1][1].headers).toBeUndefined();
  } finally {
    globalThis.fetch = original;
  }
});

test('an Android fetch blob without a type uses the HTTP raster type after a legacy thumb fails', async () => {
  const originalFetch = globalThis.fetch;
  const originalReader = globalThis.FileReader;
  const blob = { size: 1, type: '', close: jest.fn() };
  const fetcher = jest.fn().mockResolvedValueOnce({ ok: false })
    .mockResolvedValueOnce({ ok: true, headers: { get: (key: string) => key === 'content-type' ? 'Image/JPEG; charset=binary' : '1' }, blob: async () => blob });
  const image = 'data:image/jpeg;base64,YQ==';
  globalThis.fetch = fetcher;
  globalThis.FileReader = class {
    result = 'data:application/octet-stream;base64,YQ==';
    onload?: () => void;
    readAsDataURL() { this.onload?.(); }
  } as unknown as typeof FileReader;
  try {
    const urls = ['http://nas/uploads/rolls/2/thumb/p.jpg', 'http://nas/uploads/rolls/2/full/p.jpg'];
    expect(await loadMapThumbnail(urls, 'http://nas', undefined, new AbortController().signal)).toBe(image);
    expect(fetcher.mock.calls.map(([uri]) => uri)).toEqual(urls);
    expect(blob.close).toHaveBeenCalledTimes(1);
  } finally {
    globalThis.FileReader = originalReader;
    globalThis.fetch = originalFetch;
  }
});
