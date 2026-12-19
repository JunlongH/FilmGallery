import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { Platform, Text } from 'react-native';
import { Button, PaperProvider } from 'react-native-paper';
import DigitalImportScreen from '../../src/screens/library/DigitalImportScreen';
import { ApiContext } from '../../src/context/ApiContext';
import { t } from '../../src/i18n';
import { getQueryData, setQueryData } from '../../src/api/queryCache';

const mockPick = jest.fn();
const mockDocuments = jest.fn();
const mockDelete = jest.fn();
const mockPreview = jest.fn();
const mockExecute = jest.fn();
const mockProgress = jest.fn();
const mockCancel = jest.fn();
const mockNavigation = { setOptions: jest.fn(), canGoBack: () => false, addListener: jest.fn((_name: string, _callback: any) => () => {}), dispatch: jest.fn() };

jest.mock('@react-navigation/native', () => ({
  useNavigation: () => mockNavigation,
  useRoute: () => ({ params: {} }),
}));
jest.mock('expo-image-picker', () => ({ launchImageLibraryAsync: () => mockPick() }));
jest.mock('expo-document-picker', () => ({ getDocumentAsync: (options: unknown) => mockDocuments(options) }));
jest.mock('expo-file-system/legacy', () => ({
  cacheDirectory: 'file:///cache/',
  deleteAsync: (uri: string, options: unknown) => mockDelete(uri, options),
}));
jest.mock('expo-font', () => ({ isLoaded: () => true, loadAsync: async () => {} }));
jest.mock('../../src/hooks/useApiQuery', () => ({
  useApiQuery: (key: string) => ({ data: key?.startsWith('digitalAlbums') ? [] : { mode: 'nas', capabilities: { jpegImport: true } } }),
}));
jest.mock('../../src/api/client', () => ({
  api: { digitalImport: {
    preview: (...args: any[]) => mockPreview(...args),
    execute: (...args: any[]) => mockExecute(...args),
    progress: (...args: any[]) => mockProgress(...args),
    cancel: (...args: any[]) => mockCancel(...args),
  } },
}));

let screen: ReactTestRenderer;
async function press(label: string) {
  const button = screen.root.findAllByType(Button).find(node => node.props.children === label);
  expect(button).toBeDefined();
  await act(async () => { await button!.props.onPress(); });
}

beforeEach(async () => {
  jest.useFakeTimers();
  jest.resetAllMocks();
  jest.replaceProperty(Platform, 'OS', 'ios');
  mockCancel.mockResolvedValue({ ok: true });
  mockPick.mockResolvedValue({ assets: [{ uri: 'file:///photo.jpg', fileName: 'photo.jpg', mimeType: 'image/jpeg' }] });
  await act(async () => {
    screen = create(<PaperProvider>
      <ApiContext.Provider value={{ baseUrl: 'https://example.invalid' } as any}>
        <DigitalImportScreen />
      </ApiContext.Provider>
    </PaperProvider>);
  });
});

afterEach(async () => {
  await act(async () => { screen.unmount(); });
  jest.restoreAllMocks();
  jest.useRealTimers();
});

test('Android can cancel, reopen and send multiple unmodified document copies', async () => {
  jest.replaceProperty(Platform, 'OS', 'android');
  const append = jest.spyOn(FormData.prototype, 'append');
  const assets = ['one', 'two'].map(id => ({
    uri: `file:///cache/DocumentPicker/${id}.jpg`, name: `${id}.jpg`, mimeType: 'image/jpeg',
  }));
  mockDocuments.mockResolvedValueOnce({ canceled: true, assets: null })
    .mockResolvedValueOnce({ canceled: false, assets });
  mockPreview.mockResolvedValue({ items: [], duplicates: 0, raws: 0 });

  const pick = screen.root.findAllByType(Button).find(node => node.props.children === t('digital.import.pick'))!;
  await act(async () => { await Promise.all([pick.props.onPress(), pick.props.onPress()]); });
  expect(mockDocuments).toHaveBeenCalledTimes(1);
  expect(mockPreview).not.toHaveBeenCalled();
  await press(t('digital.import.pick'));
  expect(mockDocuments).toHaveBeenCalledTimes(2);
  expect(mockDocuments).toHaveBeenCalledWith({ type: 'image/jpeg', multiple: true, copyToCacheDirectory: true });
  expect(mockPick).not.toHaveBeenCalled();
  expect(mockPreview).toHaveBeenCalledTimes(2);
  expect(append.mock.calls).toEqual(
    assets.map(asset => ['files', { uri: asset.uri, name: asset.name, type: asset.mimeType }]),
  );
  expect(mockDelete.mock.calls).toEqual(assets.map(asset => [asset.uri, { idempotent: true }]));
  await act(async () => { screen.unmount(); });
});

test.each(['validation', 'upload'])('Android cleans only its picker copies on %s failure', async failure => {
  jest.replaceProperty(Platform, 'OS', 'android');
  const name = failure === 'validation' ? 'photo.dng' : 'photo.jpg';
  const uri = 'file:///cache/DocumentPicker/temporary.jpg';
  mockDocuments.mockResolvedValue({ assets: [
    { uri, name }, { uri: 'content://media/document/foreign', name: 'foreign.jpg' },
  ] });
  mockPreview.mockRejectedValue(Object.assign(new Error('HTTP error'), { status: 413 }));
  await press(t('digital.import.pick'));
  expect(mockPreview).toHaveBeenCalledTimes(failure === 'validation' ? 0 : 1);
  expect(mockDelete.mock.calls).toEqual([[uri, { idempotent: true }]]);
});

test.each([
  [401, 'digital.import.signIn'],
  [413, 'digital.import.tooLarge'],
  [503, 'digital.import.serviceUnavailable'],
] as const)('HTTP %s ends the upload after a single attempt', async (status, key) => {
  mockPreview.mockRejectedValue(Object.assign(new Error('HTTP error'), { status }));
  await press(t('digital.import.pick'));
  expect(mockPreview).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(screen.toJSON())).toContain(t(key));
});

test('NAS picker rejects RAW before uploading', async () => {
  mockPick.mockResolvedValue({ assets: [{ uri: 'file:///photo.dng', fileName: 'photo.dng' }] });
  await press(t('digital.import.pick'));
  expect(mockPreview).not.toHaveBeenCalled();
  expect(JSON.stringify(screen.toJSON())).toContain(t('digital.import.jpegOnly'));
});

test('NAS JPEG import shows a missing-job message and ends polling', async () => {
  mockPreview.mockResolvedValue({ items: [{ file: { path: '/tmp/photo.jpg', originalname: 'photo.jpg' }, hash: 'sample', duplicate: false }], duplicates: 0, raws: 0 });
  mockExecute.mockResolvedValue({ jobId: 'sample-job' });
  mockProgress.mockRejectedValue(Object.assign(new Error('Job not found'), { status: 404 }));
  await press(t('digital.import.pick'));
  await press(t('digital.import.submit', { count: 1 }));
  await act(async () => { jest.advanceTimersByTime(1000); });
  expect(JSON.stringify(screen.toJSON())).toContain(t('digital.import.jobMissing'));
  await act(async () => { jest.advanceTimersByTime(5000); });
  expect(mockProgress).toHaveBeenCalledTimes(1);
});

test('cancel waits for terminal progress and reports photos already imported', async () => {
  mockPreview.mockResolvedValue({ items: [{ file: { path: '/tmp/photo.jpg', originalname: 'photo.jpg' }, hash: 'sample', duplicate: false }], duplicates: 0, raws: 0 });
  mockExecute.mockResolvedValue({ jobId: 'partial-job' });
  mockProgress.mockResolvedValueOnce({ status: 'running', total: 3, done: 1, failed: 0 })
    .mockResolvedValueOnce({ status: 'cancelled', total: 3, done: 1, failed: 0, result: { sessionId: 9, imported: 1 } });
  await press(t('digital.import.pick'));
  await press(t('digital.import.submit', { count: 1 }));
  await act(async () => { jest.advanceTimersByTime(1000); });
  await press(t('digital.import.cancelJob'));
  expect(mockCancel).toHaveBeenCalledWith('partial-job');
  expect(mockProgress).toHaveBeenCalledTimes(1);
  await act(async () => { jest.advanceTimersByTime(1000); });
  const view = JSON.stringify(screen.toJSON());
  expect(view).toContain(t('digital.import.cancelledTitle'));
  expect(view).toContain(t('digital.import.cancelledBody', { count: 1 }));
  expect(mockProgress).toHaveBeenCalledTimes(2);
});

test('interrupted job shows committed count and refreshes to a terminal screen', async () => {
  const digitalKey = 'overview@https://example.invalid#digital/recent';
  const filmKey = 'overview@https://example.invalid#film/recent';
  setQueryData(digitalKey, ['old digital']);
  setQueryData(filmKey, ['film']);
  mockPreview.mockResolvedValue({ items: [{ file: { path: '/tmp/photo.jpg', originalname: 'photo.jpg' }, hash: 'sample', duplicate: false }], duplicates: 0, raws: 0 });
  mockExecute.mockResolvedValue({ jobId: 'interrupted-job' });
  mockProgress.mockResolvedValue({ status: 'interrupted', total: 4, done: 2, failed: 0, result: { sessionId: 10, imported: 2 } });
  await press(t('digital.import.pick'));
  await press(t('digital.import.submit', { count: 1 }));
  await act(async () => { jest.advanceTimersByTime(1000); });
  const view = JSON.stringify(screen.toJSON());
  expect(view).toContain(t('digital.import.interruptedTitle'));
  expect(view).toContain(t('digital.import.interruptedBody', { count: 2 }));
  expect(getQueryData(digitalKey)).toBeUndefined();
  expect(getQueryData(filmKey)).toEqual(['film']);
  expect(mockProgress).toHaveBeenCalledTimes(1);
});


test('leaving before execute returns cancels the eventual job and never starts screen polling', async () => {
  mockPreview.mockResolvedValue({ items: [{ file: { path: '/tmp/photo.jpg', originalname: 'photo.jpg' }, hash: 'sample', duplicate: false }], duplicates: 0, raws: 0 });
  let resolveExecute!: (result: { jobId: string }) => void;
  mockExecute.mockImplementation(() => new Promise(resolve => { resolveExecute = resolve; }));
  mockProgress.mockResolvedValue({ status: 'cancelled' });
  await press(t('digital.import.pick'));
  const submit = screen.root.findAllByType(Button).find(node => node.props.children === t('digital.import.submit', { count: 1 }))!;
  await act(async () => { submit.props.onPress(); await Promise.resolve(); });
  await act(async () => { screen.unmount(); });
  await act(async () => { resolveExecute({ jobId: 'late-job' }); await Promise.resolve(); });
  expect(mockCancel).toHaveBeenCalledWith('late-job');
  await act(async () => { jest.advanceTimersByTime(1000); });
  expect(mockProgress).toHaveBeenCalledWith('late-job');
});


test('review supports append, remove and confirms navigation', async () => {
  mockPreview.mockResolvedValueOnce({ items: [{ file: { path: '/a', originalname: 'a.jpg' }, hash: 'a', duplicate: false }], duplicates: 0, raws: 0 })
    .mockResolvedValueOnce({ items: [{ file: { path: '/b', originalname: 'b.jpg' }, hash: 'b', duplicate: false }], duplicates: 0, raws: 0 });
  await press(t('digital.import.pick'));
  await press(t('digital.import.append'));
  expect(screen.root.findAllByType(Text).some(node => node.props.children === t('digital.import.summaryTotal', { count: 2 }))).toBe(true);
  const remove = screen.root.findAllByType(Button).find(node => node.props.children === t('digital.import.remove'))!;
  await act(async () => { remove.props.onPress(); });
  expect(screen.root.findAllByType(Text).some(node => node.props.children === t('digital.import.summaryTotal', { count: 1 }))).toBe(true);
  const callback = mockNavigation.addListener.mock.calls.at(-1)![1] as any;
  const event = { preventDefault: jest.fn(), data: { action: {} } };
  const alert = jest.spyOn(require('react-native').Alert, 'alert').mockImplementation(() => {});
  callback(event);
  expect(event.preventDefault).toHaveBeenCalled();
  expect(alert).toHaveBeenCalled();
});


test('unmount during upload cleans owned copies, never the original', async () => {
  jest.replaceProperty(Platform, 'OS', 'android');
  const uri = 'file:///cache/DocumentPicker/pending.jpg';
  mockDocuments.mockResolvedValue({ assets: [{ uri, name: 'pending.jpg' }, { uri: 'content://media/photo.jpg', name: 'photo.jpg' }] });
  let finish!: (value: any) => void;
  mockPreview.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  const pick = screen.root.findAllByType(Button).find(node => node.props.children === t('digital.import.pick'))!;
  await act(async () => { pick.props.onPress(); await Promise.resolve(); });
  await act(async () => { screen.unmount(); });
  expect(mockDelete).toHaveBeenCalledWith(uri, { idempotent: true });
  expect(mockDelete).toHaveBeenCalledTimes(1);
  await act(async () => { finish({ items: [], duplicates: 0, raws: 0 }); await Promise.resolve(); });
  expect(mockPreview).toHaveBeenCalledTimes(1);
});

test('removing and replacing release only unreferenced picker copies', async () => {
  jest.replaceProperty(Platform, 'OS', 'android');
  const a = 'file:///cache/DocumentPicker/a.jpg';
  const b = 'file:///cache/DocumentPicker/b.jpg';
  const c = 'file:///cache/DocumentPicker/c.jpg';
  mockDocuments.mockResolvedValueOnce({ assets: [{ uri: a, name: 'a.jpg' }, { uri: b, name: 'b.jpg' }] })
    .mockResolvedValueOnce({ assets: [{ uri: c, name: 'c.jpg' }] });
  for (const name of ['a', 'b', 'c']) mockPreview.mockResolvedValueOnce({ items: [{ file: { path: `/tmp/${name}`, originalname: `${name}.jpg` }, hash: name, duplicate: false }], duplicates: 0, raws: 0 });
  await press(t('digital.import.pick'));
  const remove = screen.root.findAllByType(Button).find(node => node.props.children === t('digital.import.remove'))!;
  await act(async () => { remove.props.onPress(); });
  expect(mockDelete).toHaveBeenCalledWith(a, { idempotent: true });
  expect(mockDelete).not.toHaveBeenCalledWith(b, expect.anything());
  await press(t('digital.import.replace'));
  expect(mockDelete).toHaveBeenCalledWith(b, { idempotent: true });
  expect(mockDelete).not.toHaveBeenCalledWith(c, expect.anything());
  await act(async () => { screen.unmount(); });
  expect(mockDelete).toHaveBeenCalledWith(c, { idempotent: true });
});
