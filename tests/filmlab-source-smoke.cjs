// Run after npm run build-client using electron tests/filmlab-source-smoke.cjs.
// Exercises the production chunks from a sandboxed file:// renderer.
const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const sharp = require('../server/node_modules/sharp');
const { RenderCore } = require('../packages/shared/render/RenderCore');

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'fg-source-preview-'));
app.setPath('userData', directory);

function changeTiffTag(input, tag, edit) {
  const copy = Buffer.from(input);
  const little = copy.toString('ascii', 0, 2) === 'II';
  const view = new DataView(copy.buffer, copy.byteOffset, copy.byteLength);
  const ifd = view.getUint32(4, little);
  for (let i = 0; i < view.getUint16(ifd, little); i++) {
    const offset = ifd + 2 + i * 12;
    if (view.getUint16(offset, little) === tag) {
      edit(view, offset, little);
      return copy;
    }
  }
  throw new Error(`Fixture does not contain TIFF tag ${tag}`);
}

// Remove the ICC tag from a copy, leaving identical compressed source samples.
const withoutTiffProfile = input => changeTiffTag(input, 34675, (view, pos, little) => view.setUint16(pos, 65000, little));
const setTiffShort = (input, tag, value) => changeTiffTag(input, tag, (view, pos, little) => {
  assert.equal(view.getUint16(pos + 2, little), 3);
  assert.equal(view.getUint32(pos + 4, little), 1);
  view.setUint16(pos + 8, value, little);
});

async function checkDigitalTiffOrientations(win, assets) {
  const moduleFile = fs.readdirSync(assets).find(name => /^filmSourceDecode-.*\.js$/.test(name));
  assert.ok(moduleFile, 'TIFF decoder chunk missing from production build');
  const colors = [[230, 20, 20], [20, 230, 20], [20, 20, 230], [230, 230, 20]];
  const pixels = Buffer.alloc(12 * 8 * 3);
  for (let y = 0; y < 8; y++) for (let x = 0; x < 12; x++) {
    pixels.set(colors[2 * Number(y >= 4) + Number(x >= 6)], (12 * y + x) * 3);
  }
  const tiff = await sharp(pixels, { raw: { width: 12, height: 8, channels: 3 } })
    .withMetadata({ orientation: 1 }).tiff({ compression: 'lzw' }).toBuffer();
  const files = Array.from({ length: 8 }, (_, i) => setTiffShort(tiff, 274, i + 1));
  const readCorners = async (url, fixtures) => {
    const [decode] = Object.values(await import(url));
    const results = [];
    for (const base64 of fixtures) {
      const bytes = Uint8Array.from(atob(base64), ch => ch.charCodeAt(0));
      const { ctx, width, height } = await decode(bytes.buffer, 'tiff', 0, undefined, false, { autoOrient: true });
      const rgb = (x, y) => Array.from(ctx.getImageData(x, y, 1, 1).data).slice(0, 3);
      results.push({ width, height, corners: [rgb(1, 1), rgb(width - 2, 1), rgb(1, height - 2), rgb(width - 2, height - 2)] });
    }
    return results;
  };
  const url = pathToFileURL(path.join(assets, moduleFile)).href;
  const encoded = files.map(file => file.toString('base64'));
  const results = await win.webContents.executeJavaScript(`(${readCorners})(${JSON.stringify(url)},${JSON.stringify(encoded)})`);
  for (const [i, file] of files.entries()) {
    const { data, info: { width, height, channels } } = await sharp(file).autoOrient().removeAlpha().raw().toBuffer({ resolveWithObject: true });
    const actual = results[i];
    assert.deepEqual([actual.width, actual.height], [width, height], `TIFF orientation ${i + 1} dimensions`);
    for (const [j, [x, y]] of [[1, 1], [width - 2, 1], [1, height - 2], [width - 2, height - 2]].entries()) {
      const offset = channels * (y * width + x);
      actual.corners[j].forEach((v, ch) => assert.ok(Math.abs(v - data[offset + ch]) <= 2, `TIFF orientation ${i + 1} corner ${j}`));
    }
  }
}

async function checkRgb16Bands(win, assets) {
  const width = 319, height = 311;
  const rgb = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    rgb.set((x + y) % 2 ? [188, 58, 130] : [41, 192, 79], 3 * (y * width + x));
  }
  const encode = compression => sharp(rgb, { raw: { width, height, channels: 3 } })
    .withMetadata({ orientation: 1 }).toColourspace('rgb16').withIccProfile('p3')
    .tiff({ compression, predictor: 'none' }).toBuffer();
  const direct = await encode('none');
  const compressed = await encode('lzw');
  const [page] = require('../client/node_modules/utif2').decode(Uint8Array.from(direct).buffer);
  assert.deepEqual(page.t258, [16, 16, 16]);
  assert.equal(page.t266, undefined);
  const reversed = changeTiffTag(direct, 274, (view, pos, little) => {
    view.setUint16(pos, 266, little);
    view.setUint16(pos + 8, 2, little);
    const bytes = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
    const entry = bytes.slice(pos, pos + 12);
    const first = view.getUint32(4, little) + 2;
    let insert = pos;
    while (insert > first && view.getUint16(insert - 12, little) > 266) insert -= 12;
    bytes.copyWithin(insert + 12, insert, pos);
    bytes.set(entry, insert);
  });
  const table = Array.from({ length: 256 }, (_, i) => parseInt(i.toString(2).padStart(8, '0').split('').reverse().join(''), 2));
  page.t273.forEach((offset, i) => {
    for (let j = offset; j < offset + page.t279[i]; j++) reversed[j] = table[reversed[j]];
  });
  const reference = file => sharp(file).withIccProfile('srgb').removeAlpha().raw().toBuffer();
  const color = await reference(direct);
  assert.deepEqual(await reference(reversed), color);
  const verify = async (url, inputs) => {
    const [decode] = Object.values(await import(url));
    const results = [];
    for (const input of inputs) {
      for (const maxWidth of [0, 40]) {
        const bytes = Uint8Array.from(atob(input), ch => ch.charCodeAt(0));
        const { ctx, width, height, originalWidth, originalHeight } = await decode(bytes.buffer, 'tiff', maxWidth, undefined, false, { boundLongEdge: true });
        const pixels = ctx.getImageData(0, 0, width, height).data;
        const middle = 4 * (Math.floor(height / 2) * width + Math.floor(width / 2));
        results.push({ width, height, originalWidth, originalHeight, center: Array.from(pixels.slice(middle, middle + 4)),
          hash: Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', pixels))) });
      }
    }
    return results;
  };
  const moduleFile = fs.readdirSync(assets).find(name => /^filmSourceDecode-.*\.js$/.test(name));
  const url = pathToFileURL(path.join(assets, moduleFile)).href;
  const files = [direct, reversed, compressed].map(file => file.toString('base64'));
  const results = await win.webContents.executeJavaScript(`(${verify})(${JSON.stringify(url)},${JSON.stringify(files)})`);
  for (let i = 0; i < results.length; i++) {
    const actual = results[i];
    assert.deepEqual(actual, results[i % 2]);
    assert.deepEqual([actual.originalWidth, actual.originalHeight], [width, height]);
    assert.deepEqual([actual.width, actual.height], i % 2 ? [40, 39] : [width, height]);
    const center = (Math.floor(height / 2) * width + Math.floor(width / 2)) * 3;
    for (let ch = 0; ch < 3; ch++) {
      const expected = i % 2 ? (color[ch] + color[3 + ch]) / 2 : color[center + ch];
      assert.ok(Math.abs(expected - actual.center[ch]) <= 2, `RGB16/ICC channel ${ch}: ${expected} vs ${actual.center[ch]}`);
    }
  }
}

async function checkLargeJpegEncoder(win, assets) {
  const filename = fs.readdirSync(assets).find(name => /^CpuRenderService-.*\.js$/.test(name));
  assert.ok(filename);
  const compare = async url => {
    const service = Object.values(await import(url)).find(value => value?.canvasToBlob);
    const canvas = document.createElement('canvas');
    canvas.width = 2000;
    canvas.height = 2000;
    const ctx = canvas.getContext('2d', { colorSpace: 'srgb', willReadFrequently: true });
    const fill = ctx.createLinearGradient(0, 0, 1999, 1999);
    fill.addColorStop(0, 'rgba(15,220,10,0.3)');
    fill.addColorStop(1, 'rgba(255,80,143,1)');
    ctx.fillStyle = fill;
    ctx.fillRect(20, 10, 1950, 1980);
    let dispatches = 0, mainEncodes = 0;
    const encode = canvas.toBlob.bind(canvas);
    canvas.toBlob = (...args) => { mainEncodes++; return encode(...args); };
    const post = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function (...args) {
      if (args[0]?.bitmap) dispatches++;
      return post.apply(this, args);
    };
    const hash = async blob => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer()))).join('.');
    try {
      const pairs = [];
      for (const quality of [0.67, 0.95]) {
        const ref = await service.canvasToBlob(canvas, 'jpeg', quality);
        const result = await service.canvasToBlob(canvas, 'jpeg', quality, { background: true });
        pairs.push([await hash(ref.blob), await hash(result.blob)]);
      }
      return { pairs, dispatches, mainEncodes };
    } finally { Worker.prototype.postMessage = post; }
  };
  const url = pathToFileURL(path.join(assets, filename)).href;
  const { pairs, dispatches, mainEncodes } = await win.webContents.executeJavaScript(`(${compare})(${JSON.stringify(url)})`);
  assert.equal(dispatches, 2);
  assert.equal(mainEncodes, 2);
  for (const [reference, actual] of pairs) assert.equal(actual, reference);
  assert.notEqual(pairs[0][0], pairs[1][0]);
}

async function run() {
  const assets = path.join(__dirname, '../client/build/assets');
  const moduleFile = fs.readdirSync(assets).find(name => /^ComputeService-.*\.js$/.test(name));
  assert.ok(moduleFile, 'build the client first');
  const raw = fs.readFileSync(path.join(__dirname, 'fixtures/filmlab-preview.dng'));
  const pixels = Buffer.alloc(96 * 64 * 3);
  for (let i = 0; i < pixels.length; i += 3) pixels[i + (i / 3 % 96 < 48 ? 0 : 2)] = 240;
  const tiff = await sharp(pixels, { raw: { width: 96, height: 64, channels: 3 } })
    .withMetadata({ orientation: 6 }).toColourspace('rgb16').tiff({ compression: 'lzw' }).toBuffer();
  assert.equal((await sharp(tiff).metadata()).bitsPerSample, 16);
  const png = await sharp({ create: { width: 50, height: 25, channels: 3, background: '#00d000' } }).png().toBuffer();
  const jpeg = await sharp(pixels, { raw: { width: 96, height: 64, channels: 3 } })
    .withMetadata({ orientation: 5 }).jpeg({ quality: 96 }).toBuffer();
  const patch = { create: { width: 48, height: 24, channels: 3, background: '#ad4630' } };
  const p3 = await sharp(patch).toColourspace('rgb16').withIccProfile('p3').tiff({ compression: 'lzw' }).toBuffer();
  assert.equal((await sharp(p3).metadata()).depth, 'ushort');
  const cmyk = await sharp(patch).withIccProfile('cmyk').tiff({ compression: 'lzw' }).toBuffer();
  const colorInputs = [p3, withoutTiffProfile(p3), cmyk, withoutTiffProfile(cmyk)];
  const colorRef = await Promise.all(colorInputs.map(async (file, i) => {
    const image = i === 0 ? sharp(file).withIccProfile('srgb') : sharp(file).toColourspace('srgb');
    return Array.from((await image.removeAlpha().raw().toBuffer()).subarray(0, 3));
  }));
  assert.ok(Math.abs(colorRef[0][0] - colorRef[1][0]) > 8, 'tagged P3 must differ visibly from its untagged samples');
  const badProfile = Buffer.from(p3);
  const profileOffset = badProfile.indexOf((await sharp(p3).metadata()).icc);
  assert.ok(profileOffset >= 0);
  badProfile.write('CMYK', profileOffset + 16);
  const grayPixels = new Uint16Array(48 * 24 * 2);
  const transparentPixels = Buffer.alloc(48 * 24 * 4);
  for (let i = 0; i < 48 * 24; i++) {
    grayPixels.set([42000, i % 48 < 24 ? 32000 : 0], i * 2);
    transparentPixels.set([220, 100, 60, i % 48 < 24 ? 128 : 0], i * 4);
  }
  const grayAlpha = await sharp(grayPixels, { raw: { width: 48, height: 24, channels: 2 } })
    .toColourspace('grey16').tiff({ compression: 'lzw' }).toBuffer();
  const alphaPng = await sharp(transparentPixels, { raw: { width: 48, height: 24, channels: 4 } }).png().toBuffer();
  const whiteAssociated = setTiffShort(setTiffShort(grayAlpha, 262, 0), 338, 1);
  const truncated = changeTiffTag(grayAlpha, 273, (view, pos, little) => {
    assert.equal(view.getUint16(pos + 2, little), 4);
    assert.equal(view.getUint32(pos + 4, little), 1);
    view.setUint32(pos + 8, grayAlpha.length - 1, little);
  });
  const shortIcc = Buffer.from(p3);
  shortIcc.writeUInt32BE(p3.length + 16, profileOffset);
  const jpegCmyk = await sharp(patch).withIccProfile('cmyk').tiff({ compression: 'jpeg' }).toBuffer();
  // The TIFF default for YCbCr is 2x2 chroma subsampling: 4 luma + Cb + Cr.
  const rgb2x2 = await sharp({ create: { width: 2, height: 2, channels: 3, background: 'white' } })
    .tiff({ compression: 'none' }).toBuffer();
  let ycbcr = setTiffShort(rgb2x2, 262, 6);
  ycbcr = changeTiffTag(ycbcr, 279, (view, pos, little) => view.setUint32(pos + 8, 6, little));
  ycbcr = changeTiffTag(ycbcr, 273, (view, pos, little) => {
    const strip = view.getUint32(pos + 8, little);
    [128, 128, 128, 128, 128, 128].forEach((sample, i) => view.setUint8(strip + i, sample));
  });
  const portrait = await sharp({ create: { width: 8, height: 66000, channels: 3, background: '#646464' } })
    .tiff({ compression: 'lzw' }).toBuffer();
  const posted = [], sources = [];
  const server = http.createServer((req, res) => {
    res.setHeader('Access-Control-Allow-Origin', req.headers.origin || 'null');
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization,Content-Type,Cache-Control');
    if (req.method === 'OPTIONS') return res.end();
    if (req.method !== 'GET') posted.push(req.url);
    if (req.headers.authorization !== 'Bearer fixture-session') { res.writeHead(401); return res.end(); }
    const url = new URL(req.url, 'http://test.invalid');
    if (url.pathname === '/api/discover') return res.end(JSON.stringify({ mode: 'nas', capabilities: { compute: false } }));
    const paths = { original_rel_path: 'orig.DNG?v=42', negative_rel_path: 'neg.TIF?v=42', positive_rel_path: 'pos.png' };
    if (url.pathname.startsWith('/api/photos/single/')) {
      const id = Number(url.pathname.split('/').pop());
      if (id === 10) return res.end(JSON.stringify({ original_rel_path: 'alpha.png' }));
      if (id >= 4) return res.end(JSON.stringify({ original_rel_path: `color-${id}.tif` }));
      if (url.pathname.endsWith('/2')) return res.end(JSON.stringify({ positive_rel_path: 'pos.png', full_rel_path: 'pos.png' }));
      if (url.pathname.endsWith('/3')) return res.end(JSON.stringify({ original_rel_path: 'mirror.jpg' }));
      return res.end(JSON.stringify(paths));
    }
    const colorId = /^\/uploads\/color-(\d+)\.tif$/.exec(url.pathname);
    const image = colorId ? [...colorInputs, badProfile, grayAlpha, null, whiteAssociated, truncated, shortIcc, jpegCmyk, ycbcr, portrait][Number(colorId[1]) - 4] :
      { '/uploads/orig.DNG': raw, '/uploads/neg.TIF': tiff, '/uploads/pos.png': png, '/uploads/mirror.jpg': jpeg, '/uploads/alpha.png': alphaPng }[url.pathname];
    if (!image) { res.writeHead(404); return res.end(); }
    sources.push(req.url);
    res.end(image);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const win = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true } });
  try {
    const html = path.join(directory, 'preview.html');
    fs.writeFileSync(html, '<meta http-equiv="Content-Security-Policy" content="default-src \'self\'; script-src \'self\' \'wasm-unsafe-eval\'; worker-src \'self\' blob:; connect-src http://127.0.0.1:* data:; img-src blob:"><div id="root"></div>');
    await win.loadFile(html);
    await checkDigitalTiffOrientations(win, assets);
    await checkRgb16Bands(win, assets);
    const check = async (apiBase, moduleUrl) => {
      window.__electron = { API_BASE: apiBase, serverMode: 'hybrid', filmlabGpuProcess() { throw new Error('publishing IPC invoked'); } };
      localStorage.setItem(`__fg_auth_token:${encodeURIComponent(apiBase)}`, 'fixture-session');
      const service = Object.values(await import(moduleUrl)).find(value => value?.smartFilmlabPreview);
      const results = [];
      for (const [sourceType, maxWidth, photoId = 1] of [['original', 48], ['original', 0], ['negative', 48], ['positive', 48], ['original', 48, 3],
        ...[4, 5, 6, 7].map(id => ['original', 48, id])]) {
        const result = await service.smartFilmlabPreview({ photoId, params: {}, sourceType, maxWidth });
        if (!result.ok) throw new Error(result.error);
        const bitmap = await createImageBitmap(result.blob);
        const ctx = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d');
        ctx.drawImage(bitmap, 0, 0);
        const pixel = x => [...ctx.getImageData(x, 10, 1, 1).data];
        results.push({ width: bitmap.width, height: bitmap.height, type: result.blob.type,
          left: pixel(5), right: pixel(bitmap.width - 6) });
        bitmap.close();
      }
      const missing = await service.smartFilmlabPreview({ photoId: 2, sourceType: 'negative' });
      const invalid = await service.smartFilmlabPreview({ photoId: 8, sourceType: 'original' });
      const rejected = [];
      for (const photoId of [12, 13, 14, 15]) {
        const response = await service.smartFilmlabPreview({ photoId, sourceType: 'original' });
        rejected.push({ ok: response.ok, error: response.error });
      }
      delete window.__electron.filmlabGpuProcess;
      const exports = [];
      for (const id of [4, 9, 10, 11]) {
        const result = await service.smartRenderPositive(id, { inverted: true }, { sourceType: 'original', format: 'jpeg' });
        if (!result.ok || result.source !== 'local-cpu') throw new Error(result.error || 'expected CPU JPEG');
        exports.push(Array.from(new Uint8Array(await result.blob.arrayBuffer())));
      }
      const portrait = await service.smartFilmlabPreview({ photoId: 16, params: {}, maxWidth: 512 });
      if (!portrait.ok) throw new Error(portrait.error);
      const tall = await createImageBitmap(portrait.blob);
      const portraitSize = [tall.width, tall.height];
      tall.close();
      return { results, missing: missing.ok, invalid, rejected, exports, portraitSize };
    };
    const result = await win.webContents.executeJavaScript(`(${check})(${JSON.stringify('http://127.0.0.1:' + server.address().port)},${JSON.stringify(pathToFileURL(path.join(assets, moduleFile)).href)})`);
    assert.equal(result.missing, false);
    assert.equal(result.invalid.ok, false);
    assert.match(result.invalid.error, /ICC/);
    assert.deepEqual(result.rejected.map(v => v.ok), [false, false, false, false]);
    [/TIFF/, /ICC/, /CMYK/, /YCbCr/].forEach((reason, i) => assert.match(result.rejected[i].error, reason));
    const [small, full, negative, positive, mirroredJpeg] = result.results;
    assert.deepEqual(result.results.slice(0, 5).map(x => [x.width, x.height, x.type]),
      [[48, 32, 'image/jpeg'], [96, 64, 'image/jpeg'], [48, 32, 'image/jpeg'], [48, 24, 'image/jpeg'], [48, 32, 'image/jpeg']]);
    for (const image of [small, full]) assert.ok(image.right[1] > image.left[1] + 30);
    // Native LibRaw 8-bit output of this Bayer DNG, at the same interior pixels.
    for (const [actual, reference] of [[full.left, [108, 113, 113]], [full.right, [219, 218, 218]]]) {
      reference.forEach((value, ch) => assert.ok(Math.abs(actual[ch] - value) <= 3, `DNG ${actual} vs ${reference}`));
    }
    for (const [i, ref] of colorRef.entries()) {
      const got = result.results[5 + i].left.slice(0, 3);
      ref.forEach((value, ch) => assert.ok(Math.abs(got[ch] - value) <= 3, `TIFF ${i}: ${got} vs ${ref}`));
    }
    const core = new RenderCore({ inverted: true });
    const expectedInputs = [[colorRef[0], colorRef[0]], [[80, 80, 80], [0, 0, 0]], [[110, 50, 30], [0, 0, 0]],
      [[92, 92, 92], [0, 0, 0]]];
    for (const [i, encoded] of result.exports.entries()) {
      const bytes = Buffer.from(encoded);
      const meta = await sharp(bytes).metadata();
      assert.ok(meta.format === 'jpeg' && meta.width === 48 && meta.height === 24);
      assert.ok(meta.icc?.includes(Buffer.from('sRGB', 'utf16le').swap16()) || meta.icc?.includes(Buffer.from('sRGB')),
        'JPEG should describe its sRGB output');
      const samples = await sharp(bytes).raw().toBuffer();
      for (const [j, x] of [5, 42].entries()) {
        const pos = (10 * 48 + x) * 3;
        const reference = core.processPixelFloat(...expectedInputs[i][j].map(v => v / 255));
        reference.forEach((v, c) => assert.ok(Math.abs(samples[pos + c] - v * 255) <= 3,
          `CPU export ${i} at ${x}: ${samples.subarray(pos, pos + 3).toJSON().data} vs ${reference.map(f => Math.round(f * 255))}`));
      }
    }
    assert.ok(negative.left[0] > 200 && negative.right[2] > 200);
    assert.ok(positive.left[1] > 175);
    assert.ok(mirroredJpeg.left[0] > 200 && mirroredJpeg.right[2] > 200);
    await checkLargeJpegEncoder(win, assets);
    assert.deepEqual(posted, []);
    assert.deepEqual(result.portraitSize, [1, 512]);
    assert.deepEqual(sources.map(value => value.split('?')[0]), ['/uploads/orig.DNG', '/uploads/orig.DNG', '/uploads/neg.TIF', '/uploads/pos.png', '/uploads/mirror.jpg',
      ...[4, 5, 6, 7, 8, 12, 13, 14, 15, 4, 9].map(id => `/uploads/color-${id}.tif`), '/uploads/alpha.png', '/uploads/color-11.tif', '/uploads/color-16.tif']);
    console.log('PASS DNG gamma, P3/untagged RGB16, tagged/untagged CMYK, invalid TIFF/ICC, sRGB JPEG, alpha before inversion, zero writes',
      JSON.stringify(result.results.slice(5).map(patch => patch.left.slice(0, 3))));
  } finally {
    win.destroy();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}

app.whenReady().then(run).then(() => app.exit(0), error => { console.error(error); app.exit(1); });
