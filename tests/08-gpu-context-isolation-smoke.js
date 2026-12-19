/**
 * Phase 2D.2 GPU worker smoke test.
 *
 * Launch the sandboxed GPU worker and compare a synthetic neutral color chart
 * rendered by GLSL with RenderCore's CPU output. The JPEG encoding adds small
 * expected differences; fixture samples tile centers and enforces max/mean
 * channel tolerances. WebGL-unavailable hosts report a soft skip.
 *
 * Set FG_SMOKE_SOFTWARE_GPU=1 to force software rendering for diagnosis.
 */
const { app, ipcMain, BrowserWindow, nativeImage } = require('electron');
const path = require('node:path');
const { RenderCore } = require('../packages/shared/render/RenderCore');

const fixtureParams = {
  cropRect: { x: 0, y: 0, w: 1, h: 1 }, rotation: 0,
  jpegQuality: 0.99, inverted: false, exposure: 0, contrast: 0,
  red: 1, green: 1, blue: 1, temp: 0, tint: 0,
  baseRed: 1, baseGreen: 1, baseBlue: 1, saturation: 0,
};
const fixtureColors = [
  [32, 80, 140], [180, 70, 45], [50, 170, 100], [210, 190, 65],
  [80, 40, 170], [40, 150, 190], [190, 105, 35], [125, 180, 210],
  [220, 80, 130], [110, 115, 120], [25, 35, 45], [235, 225, 215],
  [70, 130, 50], [155, 45, 95], [45, 95, 205], [195, 155, 105],
];
const fixturePixels = Buffer.alloc(16 * 16 * 4);
for (let y = 0; y < 16; y++) {
  for (let x = 0; x < 16; x++) {
    const [r, g, b] = fixtureColors[Math.floor(y / 4) * 4 + Math.floor(x / 4)];
    const offset = (y * 16 + x) * 4;
    fixturePixels[offset] = r;
    fixturePixels[offset + 1] = g;
    fixturePixels[offset + 2] = b;
    fixturePixels[offset + 3] = 255;
  }
}

function compareGpuPixelsToCpu(jpegBytes) {
  const decoded = nativeImage.createFromBuffer(Buffer.from(jpegBytes));
  const { width, height } = decoded.getSize();
  if (width !== 16 || height !== 16) throw new Error(`fixture dimensions changed to ${width}x${height}`);
  const bitmap = decoded.toBitmap(); // Electron NativeImage uses BGRA byte order.
  const core = new RenderCore(fixtureParams);
  core.prepareLUTs();
  let maxDiff = 0;
  let totalDiff = 0;
  let channelCount = 0;
  for (let tileY = 0; tileY < 4; tileY++) {
    for (let tileX = 0; tileX < 4; tileX++) {
      const [r, g, b] = fixtureColors[tileY * 4 + tileX];
      const expected = core.processPixelFloat(r / 255, g / 255, b / 255).map((v) => Math.round(Math.max(0, Math.min(1, v)) * 255));
      for (let y = tileY * 4 + 1; y < tileY * 4 + 3; y++) {
        for (let x = tileX * 4 + 1; x < tileX * 4 + 3; x++) {
          const offset = (y * width + x) * 4;
          const actual = [bitmap[offset + 2], bitmap[offset + 1], bitmap[offset]];
          actual.forEach((value, channel) => {
            const diff = Math.abs(value - expected[channel]);
            maxDiff = Math.max(maxDiff, diff);
            totalDiff += diff;
            channelCount++;
          });
        }
      }
    }
  }
  const meanDiff = totalDiff / channelCount;
  console.log(`[gpu-smoke] CPU/GPU neutral fixture: max=${maxDiff}, mean=${meanDiff.toFixed(2)} (JPEG tolerance: max<=28, mean<=8)`);
  if (maxDiff > 28 || meanDiff > 8) throw new Error(`CPU/GPU fixture exceeds tolerance (max ${maxDiff}, mean ${meanDiff.toFixed(2)})`);
}

if (process.env.FG_SMOKE_SOFTWARE_GPU === '1') app.disableHardwareAcceleration();
app.on('ready', async () => {
  console.log('[gpu-smoke] app ready');
  console.log('[gpu-smoke] contextIsolated=', process.contextIsolated);

  // Construct the GPU window with the SAME webPreferences as production.
  const gpuWin = new BrowserWindow({
    show: false,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      preload: path.join(__dirname, '..', 'electron-gpu', 'gpu-preload.js'),
      backgroundThrottling: false,
    },
  });

  // Listen for results from the GPU renderer.
  ipcMain.once('filmlab-gpu:result', (_e, result) => {
    console.log('[gpu-smoke] got result:', JSON.stringify({
      ok: result.ok,
      jobId: result.jobId,
      error: result.error,
      width: result.width,
      height: result.height,
      jpegBytesType: result.jpegBytes ? result.jpegBytes.constructor.name : null,
      jpegBytesLen: result.jpegBytes ? result.jpegBytes.length : 0,
    }));

    // Headless environments without a GPU/display produce 'WebGL not
    // initialized' — that's not a contextIsolation/sandbox regression,
    // just no GL context. The IPC round-trip itself is what we validate.
    const webglUnavailable = !result.ok && /WebGL|GL/.test(result.error || '');

    if (result.ok && result.jpegBytes && result.jpegBytes.length > 0) {
      try {
        compareGpuPixelsToCpu(result.jpegBytes);
        console.log('[gpu-smoke] ✅ FULL pass: WebGL + IPC + contextBridge + CPU/GPU pixels');
        app.quit();
      } catch (err) {
        console.error('[gpu-smoke] ❌ CPU/GPU pixel mismatch:', err.message);
        app.exit(1);
      }
    } else if (webglUnavailable) {
      console.log('[gpu-smoke] ✅ SOFT pass: contextBridge/sandbox OK; WebGL needs display');
      console.log('[gpu-smoke]    (run with real display + GPU for full PSNR validation)');
      app.quit();
    } else {
      console.log('[gpu-smoke] ❌ unexpected failure:', result.error);
      app.exit(1);
    }
  });

  // Inject a probe BEFORE loading gpu.html — check window.__gpu exists.
  gpuWin.webContents.once('did-finish-load', async () => {
    console.log('[gpu-smoke] did-finish-load');
    // Verify the renderer cannot access Node APIs.
    const probe = await gpuWin.webContents.executeJavaScript(`
      (function () {
        try {
          return {
            hasGpu: typeof window.__gpu === 'object',
            hasOnRun: typeof (window.__gpu && window.__gpu.onRun) === 'function',
            hasSendResult: typeof (window.__gpu && window.__gpu.sendResult) === 'function',
            requireWorks: (function () { try { require('electron'); return true; } catch (e) { return false; } })(),
            processExists: typeof process !== 'undefined',
            BufferExists: typeof Buffer !== 'undefined',
          };
        } catch (e) {
          return { error: e.message };
        }
      })()
    `);
    console.log('[gpu-smoke] renderer probe:', JSON.stringify(probe));

    if (probe.requireWorks || probe.processExists || probe.BufferExists) {
      console.log('[gpu-smoke] ❌ SANDBOX BYPASS — Node APIs visible');
      app.exit(1);
      return;
    }
    if (!probe.hasGpu || !probe.hasOnRun || !probe.hasSendResult) {
      console.log('[gpu-smoke] ❌ window.__gpu not fully exposed');
      app.exit(1);
      return;
    }
    console.log('[gpu-smoke] ✅ sandbox enforced, window.__gpu exposed');

    // Now send a minimal job. The real gpu-renderer needs an image but
    // for smoke purposes we just want to see if the IPC bridge works.
    // A synthetic 16x16 tile chart enables decoded CPU/GPU pixel comparison.
    gpuWin.webContents.send('filmlab-gpu:run', {
      jobId: 'smoke-1',
      params: fixtureParams,
      image: {
        bytes: fixturePixels,
        mime: 'application/octet-stream',
        width: 16,
        height: 16,
        format: 'rgba',
      },
    });

    // Timeout safety
    setTimeout(() => {
      console.log('[gpu-smoke] ❌ timeout waiting for result');
      app.exit(2);
    }, 10000).unref();
  });

  // gpu.html is at electron-gpu/gpu.html from project root.
  const gpuHtml = path.join(__dirname, '..', 'electron-gpu', 'gpu.html');
  console.log('[gpu-smoke] loading', gpuHtml);
  await gpuWin.loadFile(gpuHtml);
});

app.on('window-all-closed', () => app.quit());
