/* global window, document, filmLabWebGL */
// Run with electron tests/filmlab-webgl-pixels.js, then repeat with --webgl1.
// A missing software context is a failure: every case must link, draw and read real pixels.
const path = require('node:path');
const { once } = require('node:events');
const { app, BrowserWindow, ipcMain, nativeImage } = require('electron');
const esbuild = require('esbuild');
const sharp = require('../server/node_modules/sharp');
const { RenderCore } = require('../packages/shared/render/RenderCore');
const { buildCombinedLUT } = require('../packages/shared/filmLabHelpers');

const root = path.resolve(__dirname, '..');
const gl1 = process.argv.includes('--webgl1');
app.commandLine.appendSwitch('use-angle', 'swiftshader');
app.commandLine.appendSwitch('enable-unsafe-swiftshader');
const colors = [[64, 64, 64], [185, 132, 103], [120, 61, 31], [30, 145, 200], [190, 210, 65]];
const width = colors.length * 32;
const height = 32;
const pixels = Buffer.alloc(width * height * 4);
for (let i = 0; i < width * height; i++) pixels.set([...colors[Math.floor((i % width) / 32)], 255], i * 4);

function cube(size, transform) {
  const data = [];
  for (let b = 0; b < size; b++)
    for (let g = 0; g < size; g++)
      for (let r = 0; r < size; r++) data.push(...transform(r / (size-1), g / (size-1), b / (size-1)));
  return { size, data };
}
const invert = cube(2, (r, g, b) => [1-r, 1-g, 1-b]);
const swap = cube(3, (r, g, b) => [b, r, g]);
const cases = {
  neutral: {},
  saturation: { saturation: -100 },
  tone: { shadows: 100, highlights: -100 },
  inversion: { inverted: true, linearDomainInversion: true },
  curves: { curves: { green: [{ x: 0, y: 0 }, { x: 120, y: 190 }, { x: 255, y: 255 }] } },
  hsl: { hslParams: { orange: { luminance: 25, hue: 12 }, yellow: { saturation: -47 } } },
  split: { splitToning: { shadows: { saturation: 35, hue: 183.7 }, midtones: { saturation: 24, hue: 73.5 },
    highlights: { saturation: 55, hue: 341.2 }, balance: -30 } },
  film: { inverted: true, filmCurveEnabled: true, filmCurveProfile: 'default', filmCurveGamma: 0.65,
    filmCurveGammaR: 0.64, filmCurveGammaG: 0.65, filmCurveGammaB: 0.66,
    filmCurveDMin: 0.08, filmCurveDMax: 2.4, filmCurveToe: 0.3, filmCurveShoulder: 0.15 },
  lut: { lut1: invert },
  mixed: { lut1: invert, lut2: swap, lut1Intensity: 0.67, lut2Intensity: 0.8 },
  reset: {},
};

function verify(label, actual, expected, tolerance) {
  let max = 0;
  for (let i = 0; i < expected.length; i++) {
    for (let channel = 0; channel < 3; channel++) {
      const delta = Math.abs(expected[i][channel] - actual[i][channel]);
      if (!(delta <= tolerance)) throw new Error(label + ' swatch ' + i + ': ' + actual[i] + ' vs CPU ' + expected[i]);
      max = Math.max(delta, max);
    }
  }
  console.log(label + ' max channel error ' + max);
}

async function renderWorker(win, jobId, params, image) {
  const pending = once(ipcMain, 'filmlab-gpu:result');
  win.webContents.send('filmlab-gpu:run', { jobId, params: { ...params, jpegQuality: 1 }, image });
  const [, result] = await pending;
  if (!result.ok || result.jobId !== jobId) throw new Error('Worker ' + jobId + ': ' + result.error);
  return result;
}

function drawPreview(params, contextName, colors) {
  if (!window.testSource) {
    const source = document.createElement('canvas');
    source.width = colors.length * 32;
    source.height = 32;
    const ctx = source.getContext('2d');
    colors.forEach((rgb, i) => {
      ctx.fillStyle = 'rgb(' + rgb.join(',') + ')';
      ctx.fillRect(i * 32, 0, 32, 32);
    });
    window.testSource = source;
    window.testPreview = document.createElement('canvas');
    if (contextName === 'webgl') window.testPreview.getContext('webgl', { preserveDrawingBuffer: true });
  }
  filmLabWebGL.processImageWebGL(window.testPreview, window.testSource, params);
  const gl = window.testPreview.getContext(contextName);
  if (!gl) throw new Error('Preview did not acquire ' + contextName);
  const result = colors.map((_, i) => {
    const pixel = new Uint8Array(4);
    gl.readPixels(i * 32 + 16, 16, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
    return Array.from(pixel.slice(0, 3));
  });
  const error = gl.getError();
  if (error !== gl.NO_ERROR) throw new Error('Preview GL error ' + error);
  return result;
}

// The editor uploads an HTMLImageElement, while the hidden worker decodes an
// ImageBitmap. Send the same ICC-tagged file through both real WebGL paths.
async function verifyTaggedInput(win, context, transparent = false) {
  const inputPixels = Buffer.from(pixels);
  const params = transparent ? { inverted: true } : {};
  if (transparent) {
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) inputPixels[(y * width + x) * 4 + 3] = x < 32 ? 0 : 128;
    }
  }
  const source = await sharp(inputPixels, { raw: { width, height, channels: 4 } })
    .withIccProfile('p3').png().toBuffer();
  const input = await sharp(source).withIccProfile('srgb').ensureAlpha().raw().toBuffer();
  const core = new RenderCore(params);
  const expected = colors.map((_, i) => {
    const offset = (16 * width + 16 + i * 32) * 4;
    const alpha = input[offset + 3] / 255;
    return core.processPixelFloat(...Array.from(input.subarray(offset, offset + 3), n => n * alpha / 255))
      .map(n => Math.round(255 * n));
  });
  const draw = `(async () => {
    const img = new Image(); img.src = 'data:image/png;base64,${source.toString('base64')}'; await img.decode();
    window.testSource = img;
    return (${drawPreview.toString()})(${JSON.stringify(params)}, ${JSON.stringify(context)}, ${JSON.stringify(colors)});
  })()`;
  const preview = await win.webContents.executeJavaScript(draw);
  const output = await renderWorker(win, 'display-p3', params, { bytes: source, mime: 'image/png' });
  const jpeg = Buffer.from(output.jpegBytes);
  const result = await sharp(jpeg).removeAlpha().raw().toBuffer();
  const samples = colors.map((_, i) => {
    const offset = (16 * width + 16 + i * 32) * 3;
    return Array.from(result.subarray(offset, offset + 3));
  });
  const metadata = await sharp(jpeg).metadata();
  const label = context + (transparent ? ' translucent P3' : ' opaque P3');
  verify(label + ' editor', preview, expected, 3);
  verify(label + ' worker', samples, expected, 4);
  if (metadata.icc?.toString('ascii', 16, 20) !== 'RGB ') throw new Error('Exported desktop JPEG missing RGB ICC');
  const stored = await sharp(jpeg, { ignoreIcc: true }).removeAlpha().raw().toBuffer();
  verify(label + ' stored sRGB values', colors.map((_, i) => {
    const offset = (16 * width + 16 + i * 32) * 3;
    return Array.from(stored.subarray(offset, offset + 3));
  }), expected, 4);
}

app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, webPreferences: {
    sandbox: true, nodeIntegration: false, contextIsolation: true,
    preload: path.join(root, 'electron-gpu/gpu-preload.js'),
  } });
  await win.loadFile(path.join(root, gl1 ? 'tests/fixtures/webgl1-worker.html' : 'electron-gpu/gpu.html'));
  const context = gl1 ? 'webgl' : 'webgl2';
  const version = await win.webContents.executeJavaScript(`document.getElementById('glc').getContext('${context}')?.getParameter(0x1F02)`);
  if (!version) throw new Error('Worker did not acquire ' + context);
  console.log(version);
  const previewScript = esbuild.buildSync({
    absWorkingDir: root, entryPoints: ['client/src/components/FilmLab/FilmLabWebGL.js'],
    bundle: true, write: false, format: 'iife', globalName: 'filmLabWebGL',
    define: { 'process.env.NODE_ENV': '"production"' },
  }).outputFiles[0].text;
  await win.webContents.executeJavaScript(previewScript);

  for (const [name, params] of Object.entries(cases)) {
    const cpu = new RenderCore(params);
    const expected = colors.map(rgb => cpu.processPixelFloat(...rgb.map(x => x / 255))
      .map(x => Math.round(Math.max(0, Math.min(1, x)) * 255)));
    const preview = { ...params };
    if (params.curves) preview.curves = Object.fromEntries(Object.entries(cpu.getGLSLUniforms().curveLUTs)
      .map(([key, values]) => [key, Array.from(values)]));
    if (params.lut1) {
      const combined = buildCombinedLUT({ ...params.lut1, intensity: params.lut1Intensity },
        params.lut2 && { ...params.lut2, intensity: params.lut2Intensity });
      preview.lut3 = { ...combined, data: Array.from(combined.data) };
    }
    const args = [preview, context, colors].map(arg => JSON.stringify(arg)).join(',');
    const draw = '(' + drawPreview.toString() + ')(' + args + ')';
    const samples = await win.webContents.executeJavaScript('try {' + draw + '} catch (e) { String(e) }');
    if (typeof samples === 'string') throw new Error(context + ' preview ' + name + ': ' + samples);
    verify(context + ' preview ' + name, samples, expected, 2);

    const result = await renderWorker(win, name, params, { bytes: pixels, format: 'rgba', width, height });
    const bitmap = nativeImage.createFromBuffer(Buffer.from(result.jpegBytes)).toBitmap();
    const worker = colors.map((_, i) => {
      const p = (16 * width + i * 32 + 16) * 4;
      return [bitmap[p+2], bitmap[p+1], bitmap[p]];
    });
    verify(context + ' worker ' + name, worker, expected, 4);
    if (name === 'neutral') {
      const jpeg = Buffer.from(result.jpegBytes);
      // First recipe comes from the editor. The second is a saved batch recipe
      // without a preview decoder offset. Exercise both TIFF byte orders.
      const orientations = [
        ['exif6', 'ffe1002245786966000049492a0008000000010012010300010000000600000000000000', { orientation: 90, rotationOffset: -90 }],
        ['exif8', 'ffe100224578696600004d4d002a00000008000101120003000000010008000000000000', { orientation: 270 }],
      ];
      for (const [id, tag, recipe] of orientations) {
        const bytes = Buffer.concat([jpeg.subarray(0, 2), Buffer.from(tag, 'hex'), jpeg.subarray(2)]);
        const rotated = await renderWorker(win, id, recipe, { bytes, mime: 'image/jpeg' });
        if (rotated.width !== height || rotated.height !== width) {
          throw new Error(id + ' raster rotated twice: ' + rotated.width + 'x' + rotated.height);
        }
        const bitmap = nativeImage.createFromBuffer(Buffer.from(rotated.jpegBytes)).toBitmap();
        const samples = colors.map((_, i) => {
          const p = ((i * 32 + 16) * height + 16) * 4;
          return [bitmap[p+2], bitmap[p+1], bitmap[p]];
        });
        verify(context + ' worker ' + id, samples, id === 'exif8' ? [...expected].reverse() : expected, 5);
      }
      const raw = await renderWorker(win, 'raw-orientation', { orientation: 90, rotationOffset: -90 },
        { bytes: pixels, format: 'rgba', width, height });
      if (raw.width !== height || raw.height !== width) throw new Error('Browser EXIF offset applied to raw pixels');
    }
  }
  // The editor shows transparent padding; JPEG flattens it to black. An
  // inverted scan must not invert or smear an edge texel into that padding.
  const corner = await win.webContents.executeJavaScript(`(() => {
    filmLabWebGL.processImageWebGL(window.testPreview, window.testSource, { rotate: 20, inverted: true });
    const gl = window.testPreview.getContext('${context}');
    const rgba = new Uint8Array(4);
    gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, rgba);
    return Array.from(rgba);
  })()`);
  if (corner.some(v => v !== 0)) throw new Error(context + ' preview outside rotated scan: ' + corner);
  const padded = await renderWorker(win, 'rotated-padding', { rotation: 20, inverted: true },
    { bytes: pixels, format: 'rgba', width, height });
  const flat = await sharp(Buffer.from(padded.jpegBytes)).removeAlpha().raw().toBuffer();
  verify(context + ' rotated JPEG corner', [Array.from(flat.subarray(0, 3))], [[0, 0, 0]], 2);
  await verifyTaggedInput(win, context);
  await verifyTaggedInput(win, context, true);
  app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });
setTimeout(() => { console.error('WebGL pixel test timeout'); app.exit(1); }, 45000).unref();
