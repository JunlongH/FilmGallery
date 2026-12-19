let mockResolved: ((service: any) => void) | undefined;
jest.mock('react-native-zeroconf', () => jest.fn().mockImplementation(() => ({
  on: (event: string, cb: (service: any) => void) => { if (event === 'resolved') mockResolved = cb; },
  scan: jest.fn(), stop: jest.fn(), removeAllListeners: jest.fn(),
})));
import { discoverByMdns, discoverByPortScan } from '../src/utils/portDiscovery';
beforeEach(() => { jest.useFakeTimers(); mockResolved = undefined; });
afterEach(() => { jest.useRealTimers(); jest.restoreAllMocks(); });
test('port scan keeps the verified HTTPS scheme and listening port', async () => {
  globalThis.fetch = jest.fn(async (url: any) => {
    if (String(url) === 'https://192.168.1.2:4000/api/discover') return { ok: true, json: async () => ({ app: 'FilmGallery', port: 9999 }) } as any;
    throw new Error('unreachable');
  }) as any;
  const result = await discoverByPortScan('192.168.1.2');
  expect(result?.fullUrl).toBe('https://192.168.1.2:4000');
});
test('mDNS resolves the actual scheme before returning a service', async () => {
  globalThis.fetch = jest.fn(async (url: any) => {
    if (String(url) === 'https://192.168.1.2:4000/api/discover') return { ok: true, json: async () => ({ app: 'FilmGallery', version: '1' }) } as any;
    throw new Error('unreachable');
  }) as any;
  const result = discoverByMdns(100);
  mockResolved!({ name: 'FilmGallery', addresses: ['192.168.1.2'], port: 4000, txt: {} });
  jest.advanceTimersByTime(100);
  expect((await result)[0].fullUrl).toBe('https://192.168.1.2:4000');
});

