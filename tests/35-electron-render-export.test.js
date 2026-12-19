const fs = require('fs');
const os = require('os');
const path = require('path');
const { createDesktopRenderExport } = require('../electron-download-export');

let directory, session, service;
beforeEach(async () => {
  directory = await fs.promises.realpath(fs.mkdtempSync(path.join(os.tmpdir(), 'film-render-')));
  session = { apiBase: 'https://nas.example', token: 'token' };
  service = createDesktopRenderExport({ getSession: () => session, getSelectedDirectories: () => [directory] });
});
afterEach(() => { jest.restoreAllMocks(); fs.rmSync(directory, { recursive: true, force: true }); });
const request = () => ({ operationId: 'one', outputDir: directory, filename: 'photo.jpg', bytes: Buffer.from('new'), apiBase: session.apiBase, authToken: session.token });

test('publishes complete data, and exclusive writes preserve an existing file', async () => {
  const target = path.join(directory, 'photo.jpg');
  fs.writeFileSync(target, 'old');
  expect((await service.write({}, { ...request(), exclusive: true })).ok).toBe(false);
  expect(fs.readFileSync(target, 'utf8')).toBe('old');
  expect((await service.write({}, request())).ok).toBe(true);
  expect(fs.readFileSync(target, 'utf8')).toBe('new');
  expect(fs.readdirSync(directory)).toEqual(['photo.jpg']);
});

test.each(['cancel', 'session'])('%s during staging preserves the existing output', async action => {
  const target = path.join(directory, 'photo.jpg');
  fs.writeFileSync(target, 'old');
  const original = fs.promises.writeFile;
  let release, staged;
  const ready = new Promise(resolve => { staged = resolve; });
  jest.spyOn(fs.promises, 'writeFile').mockImplementation(async (...args) => {
    await original(...args);
    staged();
    await new Promise(resolve => { release = resolve; });
  });
  const operation = service.write({}, request());
  await ready;
  if (action === 'cancel') expect(service.cancel('one')).toBe(true);
  else session = { apiBase: 'https://other.example', token: 'other' };
  release();
  expect((await operation).ok).toBe(false);
  expect(fs.readFileSync(target, 'utf8')).toBe('old');
  expect(fs.readdirSync(directory)).toEqual(['photo.jpg']);
});

test('rejects stale sessions and unselected directories', async () => {
  expect((await service.write({}, { ...request(), authToken: 'stale' })).error).toBe('session_changed');
  const denied = createDesktopRenderExport({ getSession: () => session, getSelectedDirectories: () => [] });
  expect((await denied.write({}, request())).error).toBe('directory_not_selected');
});
