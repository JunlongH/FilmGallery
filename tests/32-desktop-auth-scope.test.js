const fs = require('fs');
const path = require('path');
const vm = require('vm');
const esbuild = require('esbuild');
const { mayAttachSession } = require('../electron-auth-scope');

function openClient(base, storage, requests, bridge) {
  const values = storage;
  const localStorage = {
    getItem: key => values.get(key) || null,
    setItem: (key, value) => values.set(key, value),
    removeItem: key => values.delete(key),
  };
  const window = {
    __electron: { API_BASE: base, setAuthToken: (token, apiBase) => bridge.push({ token, apiBase }) },
    location: { href: 'http://localhost:3000/' },
    dispatchEvent() {},
    fetch: async (url, opts) => { requests.push({ url, headers: new Headers(opts.headers) }); return { status: 200, ok: true }; },
  };
  const source = fs.readFileSync(path.join(__dirname, '../client/src/api/core.js'), 'utf8');
  const { code } = esbuild.transformSync(source, { format: 'cjs', loader: 'js' });
  const module = { exports: {} };
  const sandbox = { module, exports: module.exports, window, localStorage, URL, Headers, Event, process, fetch: (...args) => window.fetch(...args) };
  vm.runInNewContext(code, sandbox);
  return module.exports;
}

test('login sessions follow their exact API base and legacy session is not reused', async () => {
  const store = new Map([['__fg_auth_token', 'unscoped-legacy']]);
  const requests = [];
  const bridge = [];
  const a = openClient('https://nas.example/a', store, requests, bridge);
  expect(a.getAuthToken()).toBeNull();
  expect(store.has('__fg_auth_token')).toBe(false);
  a.setAuthToken('token-a');
  await a.authFetch('/api/photos');
  const b = openClient('https://nas.example/b', store, requests, bridge);
  expect(b.getAuthToken()).toBeNull();
  await b.authFetch('/api/photos');
  b.setAuthToken('token-b');
  await b.authFetch('/api/photos');
  const reopenedA = openClient('https://nas.example/a', store, requests, bridge);
  expect(reopenedA.getAuthToken()).toBe('token-a');
  await reopenedA.authFetch('https://unrelated.example/api/photos');
  expect(requests.map(item => item.headers.get('authorization'))).toEqual(['Bearer token-a', null, 'Bearer token-b', null]);
  expect(bridge).toContainEqual({ token: 'token-b', apiBase: 'https://nas.example/b' });
});

test('desktop media injection requires both login base and current configured base', () => {
  expect(mayAttachSession('https://nas.example/a/uploads/p.jpg', 'https://nas.example/a', 'https://nas.example/a/')).toBe(true);
  expect(mayAttachSession('https://nas.example/b/uploads/p.jpg', 'https://nas.example/a', 'https://nas.example/b')).toBe(false);
  expect(mayAttachSession('https://other.example/a/uploads/p.jpg', 'https://nas.example/a', 'https://nas.example/a')).toBe(false);
  expect(mayAttachSession('https://nas.example/ab/api/p', 'https://nas.example/a', 'https://nas.example/a')).toBe(false);
});
