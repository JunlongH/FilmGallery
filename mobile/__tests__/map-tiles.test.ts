import { getLeafletHtml } from '../src/components/map/leafletHtml';
const { runInNewContext } = require('vm');

test('visible tiles report partial errors and timeouts, allow retry and clear after recovery', () => {
  const html = getLeafletHtml({ latitude: 22, longitude: 114 }, 'osm', false, 'pick', [22, 114]);
  const script = html.slice(html.lastIndexOf('<script>') + 8, html.lastIndexOf('</script>'));
  const tileEvents: Record<string, Function> = {};
  const docListeners: Function[] = [];
  const output: any[] = [];
  let timeout!: Function;
  const rect = { left: 0, right: 320, top: 0, bottom: 480 };
  const marker = { addTo: () => marker, on: jest.fn() };
  const map = { setView: jest.fn(), getZoom: () => 13, getContainer: () => ({ getBoundingClientRect: () => rect }), on: jest.fn() };
  const tiles = { on: (events: string, fn: Function) => { for (const event of events.split(' ')) tileEvents[event] = fn; }, addTo: jest.fn(), redraw: jest.fn() };
  runInNewContext(script, {
    L: { map: () => map, tileLayer: () => tiles, control: { attribution: () => ({ addTo: jest.fn() }) }, marker: () => marker, divIcon: jest.fn() },
    document: { addEventListener: (_: string, fn: Function) => docListeners.push(fn) },
    window: { addEventListener: jest.fn(), ReactNativeWebView: { postMessage: (message: string) => output.push(JSON.parse(message)) } },
    setTimeout: (fn: Function) => { timeout = fn; return 1; }, clearTimeout: jest.fn(),
  });
  expect(map.setView).toHaveBeenCalledWith([22, 114], 13);
  const tile = { isConnected: true, getBoundingClientRect: () => rect };
  const second = { ...tile };
  const coords = { z: 13 };
  tileEvents.loading();
  tileEvents.tileloadstart({ tile, coords });
  tileEvents.tileload({ tile: second, coords, type: 'tileload' });
  timeout();
  expect(output.at(-1)).toEqual({ type: 'TILES_UNAVAILABLE', payload: true });
  tileEvents.tileerror({ tile, coords, type: 'tileerror' });
  tileEvents.load();
  for (const listener of docListeners) listener({ data: JSON.stringify({ type: 'RETRY_TILES' }) });
  expect(tiles.redraw).toHaveBeenCalledTimes(1);
  tileEvents.loading();
  tileEvents.tileerror({ tile, coords, type: 'tileerror' });
  tileEvents.load();
  expect(output.at(-1)).toEqual({ type: 'TILES_UNAVAILABLE', payload: true });
  tileEvents.tileunload({ tile });
  tileEvents.tileload({ tile: second, coords, type: 'tileload' });
  tileEvents.load();
  expect(output.at(-1)).toEqual({ type: 'TILES_UNAVAILABLE', payload: false });
});
