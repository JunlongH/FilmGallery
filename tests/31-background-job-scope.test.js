const fs = require('fs');
const path = require('path');
const vm = require('vm');
const esbuild = require('esbuild');

test('jobs are scoped to server, session, and roll and are aborted on session change', () => {
  let base = 'https://nas-a';
  let token = 'account-a';
  const listeners = {};
  const window = { addEventListener: (name, callback) => { listeners[name] = callback; } };
  const source = fs.readFileSync(path.join(__dirname, '../client/src/services/backgroundJobs.js'), 'utf8')
    .replace("import { getApiBase, getAuthToken, getAuthSessionId } from '../api/core';", "const getApiBase = () => context.base; const getAuthToken = () => context.token; const getAuthSessionId = () => context.token === 'secret-session-token' ? 'session-a' : 'session-b';");
  const { code } = esbuild.transformSync(source, { format: 'cjs', loader: 'js' });
  const context = { base, token };
  const module = { exports: {} };
  vm.runInNewContext(code, { module, exports: module.exports, window, context, JSON, Set, Map });
  const { jobKey, createJobRegistry } = module.exports;
  const jobs = createJobRegistry();
  const firstKey = jobKey(1);
  const controller = { abort: jest.fn() };
  const local = { cancelled: false };
  jobs.set(firstKey, { controller, local });
  context.base = 'https://nas-b';
  expect(jobKey(1)).not.toBe(firstKey);
  context.base = base;
  context.token = 'account-b';
  expect(jobKey(1)).not.toBe(firstKey);
  context.token = token;
  expect(jobKey(2)).not.toBe(firstKey);
  listeners['fg-auth-token-changed']();
  expect(controller.abort).toHaveBeenCalledTimes(1);
  expect(local.cancelled).toBe(true);
  expect(jobs.size).toBe(0);
  expect(jobKey(1)).not.toBe(firstKey);
});

test('progress distinguishes a lost server job and retries only failed photos', () => {
  const source = fs.readFileSync(path.join(__dirname, '../client/src/services/jobProgress.js'), 'utf8');
  const { code } = esbuild.transformSync(source, { format: 'cjs', loader: 'js' });
  const module = { exports: {} };
  vm.runInNewContext(code, { module, exports: module.exports, Set });
  const { classifyProgressError, retryablePhotoIds, selectRenderPhotoIds } = module.exports;
  expect(classifyProgressError({ status: 404 })).toBe('missing');
  expect(classifyProgressError(new Error('network'))).toBe('offline');
  expect(Array.from(retryablePhotoIds({ errors: [{ photoId: 1 }, { photoId: 2, skipped: true }, { photoId: 3, uncertain: true }, { photoId: 1 }] }))).toEqual([1]);
  expect(Array.from(selectRenderPhotoIds([{ id: 1, positive_rel_path: null }, { id: 2, positive_rel_path: 'positive/2.jpg' }], 'no-positive'))).toEqual([1]);
  expect(Array.from(selectRenderPhotoIds({ value: [{ id: 3 }, { id: 4 }] }, 'all'))).toEqual([3, 4]);
});

test('old job actions cannot query or alter a replacement job', async () => {
  const listeners = {};
  const window = { addEventListener: (name, callback) => { listeners[name] = callback; } };
  const source = fs.readFileSync(path.join(__dirname, '../client/src/services/backgroundJobs.js'), 'utf8')
    .replace("import { getApiBase, getAuthToken, getAuthSessionId } from '../api/core';", "const getApiBase = () => 'https://nas-a'; const getAuthToken = () => 'account-a'; const getAuthSessionId = () => 'session-a';");
  const { code } = esbuild.transformSync(source, { format: 'cjs', loader: 'js' });
  const module = { exports: {} };
  vm.runInNewContext(code, { module, exports: module.exports, window, JSON, Set, Map, Error });
  const { jobKey, createJobRegistry, bindJobAction, ownsJob } = module.exports;
  const jobs = createJobRegistry();
  const key = jobKey(1);
  jobs.set(key, { id: 'old' });
  let finish;
  const action = jest.fn(() => new Promise(resolve => { finish = resolve; }));
  const oldPoll = bindJobAction(jobs, key, 'old', 1, action);
  const pending = oldPoll('old');
  jobs.set(key, { id: 'new' });
  finish({ status: 'completed' });
  await expect(pending).rejects.toThrow('任务上下文');
  await expect(oldPoll('old')).rejects.toThrow('任务上下文');
  expect(action).toHaveBeenCalledTimes(1);
  expect(ownsJob(jobs, key, 'old', 1)).toBe(false);
  expect(ownsJob(jobs, key, 'new', 1)).toBe(true);
  listeners['fg-server-changing']();
  expect(ownsJob(jobs, key, 'new', 1)).toBe(false);
});

test('NAS job references survive a reload without storing auth tokens and clear on session changes', () => {
  let base = 'https://nas-a';
  let token = 'secret-session-token';
  const values = new Map();
  const localStorage = {
    get length() { return values.size; },
    key: index => [...values.keys()][index] ?? null,
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
    removeItem: key => values.delete(key),
  };
  const load = () => {
    const listeners = {};
    const window = { addEventListener: (name, callback) => { listeners[name] = callback; } };
    const source = fs.readFileSync(path.join(__dirname, '../client/src/services/backgroundJobs.js'), 'utf8')
      .replace("import { getApiBase, getAuthToken, getAuthSessionId } from '../api/core';", "const getApiBase = () => context.base; const getAuthToken = () => context.token; const getAuthSessionId = () => context.token === 'secret-session-token' ? 'session-a' : 'session-b';");
    const { code } = esbuild.transformSync(source, { format: 'cjs', loader: 'js' });
    const module = { exports: {} };
    vm.runInNewContext(code, { module, exports: module.exports, window, localStorage, context: { get base() { return base; }, get token() { return token; } }, JSON, Set, Map });
    return { ...module.exports, listeners };
  };
  const first = load();
  const jobs = first.createJobRegistry('batch-render');
  jobs.set(first.jobKey(7), { id: 'nas-job-123' });
  const serialized = [...values.values()].join(' ');
  expect(serialized).toContain('nas-job-123');
  expect(serialized).not.toContain(token);

  const reopened = load();
  const restored = reopened.createJobRegistry('batch-render');
  expect(restored.get(reopened.jobKey(7))).toEqual({ id: 'nas-job-123' });
  token = 'another-user-token';
  const otherUser = load();
  expect(otherUser.createJobRegistry('batch-render').get(otherUser.jobKey(7))).toBeUndefined();
  first.listeners['fg-auth-token-changed']();
  expect(values.size).toBe(0);

  token = 'secret-session-token';
  const importRegistry = load();
  const imports = importRegistry.createJobRegistry('positive-import');
  imports.set(importRegistry.jobKey(8), 'import-job-456');
  const importReload = load();
  expect(importReload.createJobRegistry('positive-import').get(importReload.jobKey(8))).toBe('import-job-456');
});
