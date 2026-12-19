const fs = require('fs');
const path = require('path');
const vm = require('vm');
const esbuild = require('esbuild');
const { createRequire } = require('module');
const clientRequire = createRequire(path.join(__dirname, '../client/package.json'));
const React = clientRequire('react');
const { renderToStaticMarkup } = clientRequire('react-dom/server');

function renderGate({ showSettings, electron }) {
  const source = fs.readFileSync(path.join(__dirname, '../client/src/App.jsx'), 'utf8');
  const gate = source.slice(source.indexOf('function AuthGate('), source.indexOf('\nfunction App()', source.indexOf('function AuthGate(')));
  const { code } = esbuild.transformSync(`${gate}\nmodule.exports = AuthGate;`, { loader: 'jsx', jsx: 'transform' });
  let calls = 0;
  const sandbox = {
    module: { exports: {} }, React,
    useState: () => [calls++ === 0 ? false : showSettings, () => {}],
    useEffect: () => {}, getAuthToken: () => null,
    PairingSettings: () => React.createElement('div', null, 'login-panel'),
    ServerSettings: () => React.createElement('div', null, 'server-settings-panel'),
    Suspense: React.Suspense, PageLoading: () => null,
    window: electron ? { __electron: {} } : {},
  };
  vm.runInNewContext(code, sandbox);
  return renderToStaticMarkup(React.createElement(sandbox.module.exports, null, React.createElement('div', null, 'private-library')));
}

test('desktop login gate exposes connection settings even while the server is offline', () => {
  const login = renderGate({ showSettings: false, electron: true });
  expect(login).toContain('服务器连接设置');
  expect(login).toContain('login-panel');
  expect(login).not.toContain('private-library');
  const settings = renderGate({ showSettings: true, electron: true });
  expect(settings).toContain('返回登录');
  expect(settings).toContain('server-settings-panel');
  expect(settings).not.toContain('private-library');
});

test('browser login gate does not expose desktop-only settings', () => {
  expect(renderGate({ showSettings: false, electron: false })).not.toContain('服务器连接设置');
});
