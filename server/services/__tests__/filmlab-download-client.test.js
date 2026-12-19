const fs = require('fs');
const path = require('path');
const vm = require('vm');
const esbuild = require('esbuild');
const sharp = require('sharp');
const { sharpFrom16Bit } = require('../render-16bit');

const file = path.resolve(__dirname, '../../../client/src/services/ComputeService.js');
const { code } = esbuild.transformSync(fs.readFileSync(file, 'utf8'), { format: 'cjs' });

function openClient(compute, response, gpu, options = {}) {
  const session = { base: 'https://nas', token: 'test' };
  const fetch = jest.fn(async (url, init) => {
    if (options.fetch) {
      const result = await options.fetch(url, init);
      if (result) return result;
    }
    if (url.endsWith('/api/discover')) return Response.json({ mode: compute ? 'standalone' : 'nas', capabilities: { compute } });
    if (url.endsWith('/render-positive')) return response;
    if (url.endsWith('/ingest-positive') && options.ingest) return options.ingest(url);
    throw new Error('Unexpected request to ' + url);
  });
  const getPhotoImageUrl = jest.fn(id => options.imageUrlFor?.(id) || options.imageUrl || 'https://nas/uploads/selected.jpg');
  const deps = {
    '../api': { authFetch: fetch, getApiBase: () => session.base },
    '../api/core': { getAuthToken: () => session.token, getAuthSessionId: () => session.token },
    './CpuRenderService': { getPhotoImageUrl, localCpuRender: options.cpuRender, localCpuPreview: options.cpuPreview },
    '@filmgallery/shared': require('../../../packages/shared'),
  };
  const module = { exports: {} };
  vm.runInNewContext(code, { module, exports: module.exports, require: id => deps[id],
    console, Blob, FormData, AbortSignal, AbortController, URLSearchParams, crypto: require('node:crypto').webcrypto,
    window: { ...options.window, __electron: { serverMode: options.mode, filmlabGpuProcess: gpu, filmlabWriteExport: options.writer } } });
  return { render: module.exports.smartRenderPositive, ...module.exports, fetch, getPhotoImageUrl, session };
}

const pixels = { create: { width: 3, height: 1, channels: 3, background: '#888888' } };

test.each(['abort', 'unavailable'])('background JPEG encoder handles %s and releases its worker and snapshot', async action => {
  const controller = new AbortController();
  const terminate = jest.fn(), close = jest.fn();
  const jpeg = new Blob(['canvas fallback'], { type: 'image/jpeg' });
  const canvas = { width: 2000, height: 2000, toBlob: jest.fn(callback => callback(jpeg)) };
  class Encoder {
    terminate = terminate;
    postMessage() {
      if (action === 'abort') controller.abort();
      else this.onmessage({ data: { error: 'codec unavailable' } });
    }
  }
  const source = fs.readFileSync(path.join(path.dirname(file), 'CpuRenderService.js'), 'utf8');
  const module = { exports: {} };
  vm.runInNewContext(esbuild.transformSync(source, { format: 'cjs' }).code, {
    module, exports: module.exports, console, OffscreenCanvas: class {}, Worker: Encoder, createImageBitmap: async () => ({ close }),
    require: id => id.includes('jpegEncoder.worker') ? Encoder : id === '@filmgallery/shared' ? require('../../../packages/shared') : {}
  });
  const result = module.exports.canvasToBlob(canvas, 'jpeg', 0.9, { background: true, signal: controller.signal });
  if (action === 'abort') {
    await expect(result).rejects.toHaveProperty('name', 'AbortError');
    expect(canvas.toBlob).not.toHaveBeenCalled();
  } else {
    expect((await result).blob).toBe(jpeg);
    expect(canvas.toBlob).toHaveBeenCalledWith(expect.any(Function), 'image/jpeg', 0.9);
  }
  expect(terminate).toHaveBeenCalledTimes(1);
  expect(close).toHaveBeenCalledTimes(1);
});

test('overlapping CPU previews both finish yielding between scanlines', async () => {
  const cpuFile = path.join(path.dirname(file), 'CpuRenderService.js');
  const { code: cpuCode } = esbuild.transformSync(fs.readFileSync(cpuFile, 'utf8'), { format: 'cjs' });
  const module = { exports: {} };
  const channel = new (require('node:worker_threads').MessageChannel)();
  vm.runInNewContext(cpuCode, { module, exports: module.exports, console,
    MessageChannel: function () { return channel; },
    require: id => id === '@filmgallery/shared' ? require('../../../packages/shared') : {} });
  try {
    const work = [1, 2].map(() => {
      const ctx = { getImageData: () => ({ data: Uint8ClampedArray.of(64, 80, 90, 255) }), putImageData: jest.fn() };
      const canvas = { width: 1, height: 3, getContext: () => ctx };
      return module.exports.processCanvasWithRenderCoreAsync(canvas, {}, { chunkRows: 1 }).then(() => ctx.putImageData.mock.calls.length);
    });
    expect(await Promise.all(work)).toEqual([3, 3]);
  } finally {
    channel.port1.close();
    channel.port2.close();
  }
}, 3000);

test('hybrid uses desktop for preview, download and publish even if the server advertises compute', async () => {
  const bytes = await sharp(pixels).jpeg().toBuffer();
  const gpu = jest.fn(() => ({ ok: true, bytes, contentType: 'image/jpeg' }));
  const ingest = jest.fn(() => Response.json({ ok: true }));
  const cpuPreview = jest.fn(() => ({ ok: true, source: 'local-cpu' }));
  const client = openClient(true, null, gpu, { mode: 'hybrid', ingest, cpuPreview });
  expect((await client.smartFilmlabPreview({ photoId: 9 })).ok).toBe(true);
  expect((await client.render(9, {})).source).toBe('local-gpu');
  expect((await client.smartExportPositive(9, {})).stored).toBe(true);
  expect(client.fetch.mock.calls.map(([url]) => url)).toEqual(['https://nas/api/photos/9/ingest-positive']);
});

test('a different gallery gets its own capability discovery', async () => {
  const client = openClient(true);
  await Promise.all([client.getServerCapabilities(), client.getServerCapabilities()]);
  client.session.base = 'https://another';
  await client.getServerCapabilities();
  expect(client.fetch.mock.calls.map(([url]) => url)).toEqual(['https://nas/api/discover', 'https://another/api/discover']);
});

test.each(['cancel', 'switch'])('%s during CPU rendering suppresses the desktop file write', async action => {
  const controller = new AbortController();
  const writer = jest.fn();
  const cpuRender = jest.fn(() => {
    if (action === 'cancel') controller.abort();
    else client.session.base = 'https://other';
    return { ok: true, blob: new Blob(['done'], { type: 'image/jpeg' }) };
  });
  const client = openClient(false, null, null, { writer, cpuRender });
  const result = await client.processAndUpload(9, {}, { signal: controller.signal, uploadToServer: false, outputDir: 'selected' });
  expect(result.ok).toBe(false);
  expect(writer).not.toHaveBeenCalled();
});

test.each([false, true])('NAS JPEG performs only a read-only local render (stale capability = %s)', async stale => {
  const bytes = await sharp(pixels).jpeg().toBuffer();
  const gpu = jest.fn(async () => ({ ok: true, bytes, contentType: 'image/jpeg' }));
  const client = openClient(stale, Response.json({ code: 'E_NAS_NO_COMPUTE' }, { status: 503 }), gpu);
  const params = { rotation: 90, lut2Intensity: 0.5, inverted: true };
  const result = await client.render(17, params, { sourceType: 'positive', format: 'jpeg' });
  expect(result.ok).toBe(true);
  expect(Buffer.from(await result.blob.arrayBuffer())).toEqual(bytes);
  expect(gpu).toHaveBeenCalledWith(expect.objectContaining({ params: { ...params, sourceType: 'positive', inverted: false }, renderOnly: true, previewMode: false,
    sourceType: 'positive', imageUrl: 'https://nas/uploads/selected.jpg' }));
  expect(client.getPhotoImageUrl.mock.calls[0].slice(0, 2)).toEqual([17, 'positive']);
  expect(client.fetch).toHaveBeenCalledTimes(stale ? 2 : 1);
});

test('NAS TIFF16 fails before dispatching a PNG-producing renderer', async () => {
  const gpu = jest.fn();
  const client = openClient(false, null, gpu);
  expect(await client.render(17, {}, { format: 'tiff16' })).toMatchObject({ ok: false });
  expect(gpu).not.toHaveBeenCalled();
  expect(client.getPhotoImageUrl).not.toHaveBeenCalled();
});

test('TIFF download validates the actual encoded bit depth and file signature', async () => {
  const eight = await sharp(pixels).tiff().toBuffer();
  const png = await sharp(pixels).png().toBuffer();
  const sixteen = await sharpFrom16Bit(new Uint16Array([10001, 20002, 30003]), { width: 1, height: 1, channels: 3 })
    .tiff({ compression: 'lzw' }).toBuffer();
  for (const [bytes, ok] of [[eight, false], [png, false], [sixteen, true]]) {
    const client = openClient(true, new Response(bytes, { headers: { 'Content-Type': 'image/tiff' } }));
    expect((await client.render(17, {}, { format: 'tiff16' })).ok).toBe(ok);
  }
});

test('NAS writes a finished GPU image once and returns the committed photo', async () => {
  const bytes = await sharp(pixels).jpeg().toBuffer();
  const gpu = jest.fn(() => ({ ok: true, bytes, contentType: 'image/jpeg' }));
  const ingest = jest.fn(() => Response.json({ ok: true, photo: { id: 17 }, positive_rel_path: 'rolls/1/positive.jpg' }));
  const client = openClient(false, null, gpu, { ingest });
  const result = await client.smartExportPositive(17, {}, { sourceType: 'negative' });
  expect(gpu).toHaveBeenCalledWith(expect.objectContaining({ renderOnly: true, sourceType: 'negative' }));
  expect(ingest).toHaveBeenCalledTimes(1);
  expect(result).toMatchObject({ ok: true, stored: true, photo: { id: 17 }, filePath: 'rolls/1/positive.jpg' });
});

test('loss of a gallery upload acknowledgement does not repeat the render or write', async () => {
  const bytes = await sharp(pixels).jpeg().toBuffer();
  const gpu = jest.fn(() => ({ ok: true, bytes, contentType: 'image/jpeg' }));
  const ingest = jest.fn(() => { throw new Error('connection closed after commit'); });
  const client = openClient(false, null, gpu, { ingest });
  const result = await client.batchProcess([17], {}, { uploadToServer: true, maxRetries: 2 });
  expect(result.ok).toBe(false);
  expect(gpu).toHaveBeenCalledTimes(1);
  expect(ingest).toHaveBeenCalledTimes(1);
});

test('a published batch releases each encoded original-size blob from the retained results', async () => {
  const bytes = await sharp(pixels).jpeg().toBuffer();
  const client = openClient(false, null, () => ({ ok: true, bytes }), { ingest: () => Response.json({ ok: true }) });
  const result = await client.batchProcess([17, 18], {}, { uploadToServer: true });
  expect(result.completed).toBe(2);
  for (const item of result.results) {
    expect(item).toMatchObject({ stored: true, contentType: 'image/jpeg' });
    expect(item).not.toHaveProperty('blob');
  }
});

test.each(['base', 'token'])('switching %s during a GPU render prevents gallery writes', async key => {
  const bytes = await sharp(pixels).jpeg().toBuffer();
  const gpu = jest.fn(() => {
    client.session[key] = 'changed';
    return { ok: true, bytes, contentType: 'image/jpeg' };
  });
  const ingest = jest.fn();
  const client = openClient(false, null, gpu, { ingest });
  expect((await client.smartExportPositive(17, {}, { preferLocal: true })).ok).toBe(false);
  expect(ingest).not.toHaveBeenCalled();
});

test('local-only processing with no destination returns the bytes without any upload', async () => {
  const bytes = await sharp(pixels).jpeg().toBuffer();
  const gpu = jest.fn(() => ({ ok: true, bytes, contentType: 'image/jpeg' }));
  const client = openClient(false, null, gpu);
  const result = await client.processAndUpload(17, {}, { uploadToServer: false });
  expect(result.ok).toBe(true);
  expect(await result.blob.arrayBuffer()).toHaveProperty('byteLength', bytes.length);
  expect(gpu).toHaveBeenCalledWith(expect.objectContaining({ renderOnly: true }));
  expect(client.fetch).not.toHaveBeenCalled();
});

test('RAW files go to the full-resolution decoder even when a GPU can decode their TIFF thumbnail', async () => {
  const bytes = await sharp(pixels).jpeg().toBuffer();
  const blob = new Blob([bytes], { type: 'image/jpeg' });
  const cpuRender = jest.fn(() => ({ ok: true, blob, contentType: blob.type }));
  const gpu = jest.fn();
  const client = openClient(false, null, gpu, { imageUrl: 'https://nas/uploads/scan.NEF?_cb=3', cpuRender });
  const result = await client.render(17, {}, { format: 'jpeg' });
  expect(result.ok).toBe(true);
  expect(cpuRender).toHaveBeenCalledWith(expect.objectContaining({ maxWidth: 0 }));
  expect(gpu).not.toHaveBeenCalled();
});


test('serial batch resolves the next source during the current desktop write without rendering it early', async () => {
  let started;
  const writeStarted = new Promise(resolve => { started = resolve; });
  let release;
  const blocked = new Promise(resolve => { release = resolve; });
  const writer = jest.fn(async () => { started(); await blocked; return { ok: true, filePath: 'saved' }; });
  const gpu = jest.fn(() => ({ ok: true, bytes: new Uint8Array([1]), contentType: 'image/jpeg' }));
  const client = openClient(false, null, gpu, { writer });
  const pending = client.batchProcess([17, 18], {}, { uploadToServer: false, outputDir: 'selected' });
  await writeStarted;
  await Promise.resolve();
  expect(client.getPhotoImageUrl.mock.calls.map(([id]) => id)).toEqual([17, 18]);
  expect(gpu).toHaveBeenCalledTimes(1);
  release();
  expect((await pending).completed).toBe(2);
});

test('cancelling during a write does not render the prefetched item', async () => {
  const controller = new AbortController();
  const gpu = jest.fn(() => ({ ok: true, bytes: new Uint8Array([1]), contentType: 'image/jpeg' }));
  const writer = jest.fn(() => { controller.abort(); return { ok: false }; });
  const client = openClient(false, null, gpu, { writer });
  const result = await client.batchProcess([17, 18], {}, { signal: controller.signal, uploadToServer: false, outputDir: 'selected' });
  expect(result.status).toBe('cancelled');
  expect(gpu).toHaveBeenCalledTimes(1);
});


test.each([
  () => { throw new Error('connection lost'); },
  () => Response.json({ error: 'unknown' }, { status: 503 }),
  () => new Response('invalid JSON', { status: 200 })
])('ambiguous gallery ingest does not retry and reports uncertainty', async ingest => {
  const gpu = jest.fn(() => ({ ok: true, bytes: new Uint8Array([1]), contentType: 'image/jpeg' }));
  const write = jest.fn(ingest);
  const client = openClient(false, null, gpu, { ingest: write });
  const result = await client.batchProcess([17], {}, { maxRetries: 2 });
  expect(result.results[0]).toMatchObject({ ok: false, uncertain: true, retryable: false });
  expect(write).toHaveBeenCalledTimes(1);
});


test('serial RAW batch reads the next compressed source during the current write', async () => {
  let started, release;
  const writeStarted = new Promise(resolve => { started = resolve; });
  const blocked = new Promise(resolve => { release = resolve; });
  const writer = jest.fn(async () => { started(); await blocked; return { ok: true, filePath: 'saved' }; });
  const bytes = new Uint8Array([7, 8]);
  const fetch = jest.fn(url => url.endsWith('/18.dng') ? new Response(bytes, { headers: { 'content-length': '2' } }) : null);
  const cpuRender = jest.fn(async () => ({ ok: true, blob: new Blob(['x'], { type: 'image/jpeg' }) }));
  const client = openClient(false, null, null, { writer, cpuRender, fetch, imageUrlFor: id => `https://nas/uploads/${id}.dng` });
  const pending = client.batchProcess([17, 18], {}, { uploadToServer: false, outputDir: 'selected' });
  await writeStarted;
  await new Promise(resolve => setTimeout(resolve, 10));
  expect(fetch.mock.calls.map(([url]) => url)).toContain('https://nas/uploads/18.dng');
  expect(cpuRender).toHaveBeenCalledTimes(1);
  release();
  expect((await pending).completed).toBe(2);
  expect(Array.from(new Uint8Array(await cpuRender.mock.calls[1][0].sourceResponse.arrayBuffer()))).toEqual([7, 8]);
});

test.each([undefined, '33554433'])('unknown or large RAW response is handed to the decoder without reading ahead (length %s)', async length => {
  const response = new Response(new Uint8Array([1]), { headers: length ? { 'content-length': length } : {} });
  const read = jest.spyOn(response, 'arrayBuffer');
  const cpuRender = jest.fn(async () => ({ ok: true, blob: new Blob(['x'], { type: 'image/jpeg' }) }));
  const client = openClient(false, null, null, { cpuRender, writer: () => ({ ok: true }), imageUrlFor: id => `https://nas/uploads/${id}.dng`, fetch: url => url.endsWith('/18.dng') ? response : null });
  expect((await client.batchProcess([17, 18], {}, { uploadToServer: false, outputDir: 'selected' })).completed).toBe(2);
  expect(read).not.toHaveBeenCalled();
  expect(cpuRender.mock.calls[1][0].sourceResponse).toBe(response);
});

test('NAS recovered item is skipped before its RAW source is opened', async () => {
  const cpuRender = jest.fn(async () => ({ ok: true, blob: new Blob(['x'], { type: 'image/jpeg' }) }));
  const fetch = jest.fn(url => {
    if (url.includes('/status?')) return Response.json(url.includes('run-18') ? { ok: true, found: true, filePath: 'saved' } : { ok: true, found: false });
    if (url.includes('/api/export-storage?')) return Response.json({ ok: true, filePath: 'saved' });
    return null;
  });
  const client = openClient(false, null, null, { cpuRender, fetch, imageUrlFor: id => `https://nas/uploads/${id}.dng` });
  expect((await client.batchProcess([17, 18], {}, { nasDirectory: 'dest', nasExportId: 'run' })).completed).toBe(2);
  expect(client.getPhotoImageUrl.mock.calls.map(([id]) => id)).toEqual([17]);
  expect(fetch.mock.calls.some(([url]) => url.endsWith('/18.dng'))).toBe(false);
});


test('a failed speculative RAW fetch falls back to the ordinary source path', async () => {
  const cpuRender = jest.fn(async () => ({ ok: true, blob: new Blob(['x'], { type: 'image/jpeg' }) }));
  const fetch = jest.fn(url => { if (url.endsWith('/18.dng')) throw new Error('temporary failure'); return null; });
  const client = openClient(false, null, null, { cpuRender, fetch, writer: () => ({ ok: true }), imageUrlFor: id => `https://nas/uploads/${id}.dng` });
  const result = await client.batchProcess([17, 18], {}, { uploadToServer: false, outputDir: 'selected' });
  expect(result.completed).toBe(2);
  expect(cpuRender.mock.calls[1][0]).toMatchObject({ imageUrl: 'https://nas/uploads/18.dng', sourceResponse: undefined });
});

test('encoded RAW response is deferred to the decoder', async () => {
  const response = new Response(new Uint8Array([1]), { headers: { 'content-length': '1', 'content-encoding': 'gzip' } });
  const read = jest.spyOn(response, 'arrayBuffer');
  const cpuRender = jest.fn(async () => ({ ok: true, blob: new Blob(['x'], { type: 'image/jpeg' }) }));
  const client = openClient(false, null, null, { cpuRender, writer: () => ({ ok: true }), imageUrlFor: id => `https://nas/uploads/${id}.dng`, fetch: url => url.endsWith('/18.dng') ? response : null });
  expect((await client.batchProcess([17, 18], {}, { uploadToServer: false, outputDir: 'selected' })).completed).toBe(2);
  expect(read).not.toHaveBeenCalled();
  expect(cpuRender.mock.calls[1][0].sourceResponse).toBe(response);
});


test('misreported RAW length keeps excess bytes deferred without another GET', async () => {
  let reads = 0;
  const reader = { read: jest.fn(async () => { reads++; return reads === 1 ? { value: new Uint8Array([1, 2, 3, 4]), done: false } : reads === 2 ? { value: new Uint8Array([5]), done: false } : { done: true }; }) };
  const response = { ok: true, headers: new Headers({ 'content-length': '2' }), body: { getReader: () => reader } };
  let started, release;
  const writeStarted = new Promise(resolve => { started = resolve; });
  const blocked = new Promise(resolve => { release = resolve; });
  const cpuRender = jest.fn(async () => ({ ok: true, blob: new Blob(['x'], { type: 'image/jpeg' }) }));
  const fetch = jest.fn(url => url.endsWith('/18.dng') ? response : null);
  const client = openClient(false, null, null, { cpuRender, fetch, writer: async () => { started(); await blocked; return { ok: true }; }, imageUrlFor: id => `https://nas/uploads/${id}.dng` });
  const pending = client.batchProcess([17, 18], {}, { uploadToServer: false, outputDir: 'selected' });
  await writeStarted;
  await new Promise(resolve => setTimeout(resolve, 10));
  expect(reads).toBe(1);
  release();
  expect((await pending).completed).toBe(2);
  expect(Array.from(new Uint8Array(await cpuRender.mock.calls[1][0].sourceResponse.arrayBuffer()))).toEqual([1, 2, 3, 4, 5]);
  expect(fetch.mock.calls.filter(([url]) => url.endsWith('/18.dng'))).toHaveLength(1);
});


test.each(['fg-auth-token-changed', 'fg-server-changing'])('%s aborts and cleans up active lookahead', async event => {
  const listeners = new Map();
  const window = {
    addEventListener: jest.fn((name, fn) => listeners.set(name, fn)),
    removeEventListener: jest.fn((name, fn) => { if (listeners.get(name) === fn) listeners.delete(name); })
  };
  const gpu = jest.fn(() => ({ ok: true, bytes: new Uint8Array([1]), contentType: 'image/jpeg' }));
  const writer = jest.fn(() => { client.session.base = 'https://other'; listeners.get(event)?.(); return { ok: true }; });
  const client = openClient(false, null, gpu, { writer, window });
  await client.batchProcess([17, 18], {}, { uploadToServer: false, outputDir: 'selected' });
  expect(client.getPhotoImageUrl.mock.calls[1][2].aborted).toBe(true);
  expect(gpu).toHaveBeenCalledTimes(1);
  expect(listeners.size).toBe(0);
});


test.each([0, -1, NaN, Infinity])('invalid concurrency %s falls back to serial processing', async concurrency => {
  const gpu = jest.fn(() => ({ ok: true, bytes: new Uint8Array([1]), contentType: 'image/jpeg' }));
  const client = openClient(false, null, gpu, { writer: () => ({ ok: true }) });
  const result = await client.batchProcess([17, 18], {}, { concurrency, uploadToServer: false, outputDir: 'selected' });
  expect(result.completed).toBe(2);
  expect(gpu).toHaveBeenCalledTimes(2);
});

test.each([{}, { ok: true }, { ok: true, found: 'false' }])('invalid NAS status %j never starts a render or source read', async status => {
  const cpuRender = jest.fn();
  const fetch = jest.fn(url => url.includes('/status?') ? Response.json(status) : null);
  const client = openClient(false, null, null, { cpuRender, fetch, imageUrl: 'https://nas/uploads/17.dng' });
  const result = await client.batchProcess([17, 18], {}, { nasDirectory: 'dest', nasExportId: 'run', maxRetries: 0 });
  expect(result.failed).toBe(2);
  expect(cpuRender).not.toHaveBeenCalled();
  expect(client.getPhotoImageUrl).not.toHaveBeenCalled();
  expect(fetch.mock.calls.every(([url]) => url.includes('/status?'))).toBe(true);
});

