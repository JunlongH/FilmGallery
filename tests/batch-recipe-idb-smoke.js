// Run with electron tests/batch-recipe-idb-smoke.js.
const http = require('http');
const path = require('path');
const { once } = require('events');
const { app, BrowserWindow } = require('electron');
const esbuild = require('esbuild');
async function main() {
  const server = http.createServer((req, res) => res.end('<!doctype html><title>IndexedDB fixture</title>'));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const bundle = await esbuild.build({ absWorkingDir: path.resolve(__dirname, '..'), entryPoints: ['tests/fixtures/batch-recipe-idb.js'], bundle: true, write: false, format: 'iife', plugins: [{ name: 'core-stub', setup(build) {
      build.onResolve({ filter: /^\.\.\/api\/core$/ }, () => ({ path: 'core', namespace: 'fixture' }));
      build.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents: "export const getApiBase=()=> 'https://nas.example'; export const getAuthToken=()=> 'token'; export const getAuthSessionId=()=> 'session';" }));
    } }] });
    const win = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true } });
    await win.loadURL(`http://127.0.0.1:${server.address().port}`);
    await win.webContents.executeJavaScript(bundle.outputFiles[0].text);
    console.log(await win.webContents.executeJavaScript('window.verifyBatchRecipeIdb()'));
    win.destroy();
  } finally { server.close(); }
}
app.whenReady().then(main).then(() => app.exit(0)).catch(error => { console.error(error); app.exit(1); });
