const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { bundle } = require('./fixtures/bundle-source-renderer.cjs');
const { colorDng } = require('./fixtures/filmlab-color-dng.cjs');

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'fg-raw-preview-'));
app.setPath('userData', temp);

function tag(file, number) {
  const ifd = file.readUInt32LE(4);
  for (let i = 0; i < file.readUInt16LE(ifd); i++) {
    const p = ifd + 2 + i * 12;
    if (file.readUInt16LE(p) === number) return p;
  }
  throw new Error('DNG fixture missing tag ' + number);
}

function portraitDng() {
  const file = colorDng();
  const pos = tag(file, 284);
  file.writeUInt16LE(274, pos);
  file.writeUInt16LE(6, pos + 8);
  return file;
}

function nonSquareDng() {
  const file = colorDng();
  const pos = tag(file, 50714);
  file.writeUInt16LE(50718, pos);
  file.writeUInt32LE(2, pos + 4);
  file.writeUInt16LE(2, pos + 8);
  file.writeUInt16LE(1, pos + 10);
  return file;
}

function xtransDng() {
  const file = colorDng();
  const width = 512;
  const pattern = Buffer.from([1,2,1,1,0,1, 0,1,0,2,1,2, 1,2,1,1,0,1, 1,0,1,1,2,1, 2,1,2,0,1,0, 1,0,1,1,2,1]);
  const samples = Buffer.alloc(width * width * 2);
  for (let y = 0; y < width; y++) for (let x = 0; x < width; x++) {
    const channel = pattern[y % 6 * 6 + x % 6];
    samples.writeUInt16LE(14000 + channel * 3000 + (x + y) * 4, 2 * (y * width + x));
  }
  for (const number of [256, 257, 278]) file.writeUInt32LE(width, tag(file, number) + 8);
  file.writeUInt32LE(samples.length, tag(file, 279) + 8);
  const strip = file.readUInt32LE(tag(file, 273) + 8);
  const repeat = tag(file, 33421), cfa = tag(file, 33422);
  file.writeUInt16LE(6, repeat + 8);
  file.writeUInt16LE(6, repeat + 10);
  file.writeUInt32LE(pattern.length, cfa + 4);
  file.writeUInt32LE(strip + samples.length, cfa + 8);
  return Buffer.concat([file.subarray(0, strip), samples, pattern]);
}

async function reference(file, half) {
  const client = path.join(__dirname, '../client');
  const modulePath = require.resolve('@colorhythm/libraw-wasm', { paths: [client] });
  const { LibRaw } = await import(pathToFileURL(modulePath).href);
  await LibRaw.initialize(fs.readFileSync(require.resolve('@colorhythm/libraw-wasm/libraw.wasm', { paths: [client] })));
  const raw = new LibRaw();
  try {
    await raw.waitUntilReady();
    raw.open(file);
    raw.setOutputColor(1);
    raw.setOutputBps(8);
    raw.setUseCameraWb(true);
    raw.setHalfSize(half ? 1 : 0);
    raw.setGamma(0, 1 / 2.4);
    raw.setGamma(1, 12.92);
    raw.setNoAutoBright(1);
    raw.unpack();
    raw.dcrawProcess();
    const { width, height, colors, data } = raw.dcrawMakeMemImage();
    assert.equal(colors, 3);
    const rgba = Buffer.alloc(width * height * 4, 255);
    for (let i = 0; i < width * height; i++) rgba.set(data.subarray(i * 3, i * 3 + 3), i * 4);
    return { width, height, base64: rgba.toString('base64') };
  } finally { raw.dispose(); }
}

async function compare(options, ref) {
  const { maxWidth, boundLongEdge, fineRawPreview } = options;
  const input = await (await fetch('/raw.dng')).arrayBuffer();
  const actual = await window.decodeRawSource(input, 'raw', maxWidth, undefined, false, { boundLongEdge, fineRawPreview });
  const rgb = new Uint8ClampedArray(Uint8Array.from(atob(ref.base64), c => c.charCodeAt(0)));
  const bitmap = await createImageBitmap(new ImageData(rgb, ref.width, ref.height), {
    resizeWidth: actual.width, resizeHeight: actual.height, resizeQuality: 'high',
  });
  const ctx = new OffscreenCanvas(actual.width, actual.height).getContext('2d', { alpha: false });
  ctx.drawImage(bitmap, 0, 0);
  bitmap.close();
  const expected = ctx.getImageData(0, 0, actual.width, actual.height).data;
  const rendered = actual.ctx.getImageData(0, 0, actual.width, actual.height).data;
  const delta = rendered.reduce((max, v, i) => Math.max(max, Math.abs(v - expected[i])), 0);
  return { size: [actual.width, actual.height], original: [actual.originalWidth, actual.originalHeight], delta,
    supportsFastRawPreview: actual.supportsFastRawPreview };
}

async function run() {
  let file = portraitDng();
  const full = await reference(file, false), half = await reference(file, true);
  assert.deepEqual([full.width, full.height, half.width, half.height], [64, 96, 32, 48]);
  const server = http.createServer((req, res) => {
    if (req.url === '/raw.dng') return res.end(file);
    res.setHeader('Content-Type', 'text/html');
    res.end('<meta charset="utf-8">');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const win = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true } });
  try {
    const origin = 'http://127.0.0.1:' + server.address().port;
    const entry = "import { decodeFilmSource } from './src/services/filmSourceDecode'; window.decodeRawSource = decodeFilmSource;";
    await win.loadURL(origin);
    await win.webContents.executeJavaScript(await bundle(origin, entry));
    const cases = [
      [32, true, half, [21, 32]],
      [32, true, full, [21, 32], true],
      [33, true, full, [22, 33]],
      [128, true, full, [64, 96]],
      [0, false, full, [64, 96]],
      [24, false, full, [24, 36]],
    ];
    for (const [maxWidth, boundLongEdge, ref, size, fineRawPreview] of cases) {
      const result = await win.webContents.executeJavaScript(`(${compare})(${JSON.stringify({ maxWidth, boundLongEdge, fineRawPreview })},${JSON.stringify(ref)})`);
      assert.deepEqual(result, { size, original: [64, 96], delta: 0, supportsFastRawPreview: ref === half || !!fineRawPreview });
    }
    for (const [special, size, original] of [[nonSquareDng(), [24, 8], [192, 64]], [xtransDng(), [24, 24], [512, 512]]]) {
      file = special;
      const ref = await reference(file, false);
      const result = await win.webContents.executeJavaScript(`(${compare})({maxWidth:24, boundLongEdge:true},${JSON.stringify(ref)})`);
      assert.deepEqual(result, { size, original, delta: 0, supportsFastRawPreview: false });
    }
    console.log('PASS RAW portrait proxies, X-Trans, non-square pixels and full-quality exports match direct LibRaw');
  } finally {
    win.destroy(); server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}

app.whenReady().then(run).then(() => app.exit(0), err => { console.error(err); app.exit(1); });
