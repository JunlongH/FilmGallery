const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const read = (relativePath) => fs.readFileSync(path.join(root, relativePath), 'utf8');

function loadModule(relativePath) {
  const esbuild = require('esbuild');
  const vm = require('vm');
  const source = esbuild.transformSync(read(relativePath), { format: 'cjs', loader: 'js' }).code;
  const module = { exports: {} };
  vm.runInNewContext(`(function(require,module,exports){${source}\n})(require,module,module.exports);`, { require, module, exports: module.exports });
  return module.exports;
}

describe('desktop NAS hybrid batch render contracts', () => {
  test('a client-only desktop hands TIFF URLs back to the browser decoder before opening the GPU window or reading the file', async () => {
    const main = read('electron-main.js');
    const start = main.indexOf("ipcMain.handle('filmlab-gpu:process'");
    const end = main.indexOf('\n});', start);
    const gpu = jest.fn(() => { throw new Error('gpu-start'); });
    const open = clientOnly => {
      let processImage;
      require('vm').runInNewContext(main.slice(start, end + 4), {
        ipcMain: { handle: (_, handler) => { processImage = handler; } }, clientOnly, ensureGpuWindow: gpu
      });
      return processImage;
    };
    const request = { imageUrl: 'https://gallery/uploads/scan.TIF?v=42' };
    expect(await open(true)({}, request)).toMatchObject({ ok: false, error: 'tiff_not_supported_no_sharp' });
    expect(gpu).not.toHaveBeenCalled();
    await expect(open(false)({}, request)).rejects.toThrow('gpu-start');
    await expect(open(true)({}, { imageUrl: 'https://gallery/uploads/scan.jpg' })).rejects.toThrow('gpu-start');
  });
  test('CPU fallback uploads to the existing authenticated film ingest route', () => {
    const compute = read('client/src/services/ComputeService.js');
    const photosRoute = read('server/routes/photos.js');
    expect(compute).toMatch(/formData\.append\('image', blob/);
    expect(compute).toMatch(/authFetch\(`\$\{apiBase\}\/api\/photos\/\$\{photoId\}\/ingest-positive`/);
    expect(photosRoute).toMatch(/router\.post\('\/:id\/ingest-positive', uploadDefault\.single\('image'\)/);
    expect(compute).not.toContain('/api/uploads/processed');
  });

  test('hybrid mode is available synchronously through the constrained preload bridge', () => {
    const main = read('electron-main.js');
    const preload = read('electron-preload.js');
    const compute = read('client/src/services/ComputeService.js');
    expect(main).toMatch(/config-get-server-mode-sync/);
    expect(preload).toMatch(/serverMode,/);
    expect(compute).toMatch(/window\.__electron\?\.serverMode === 'hybrid'/);
  });

  test('local batch jobs forward cancellation, retry, and output destination', () => {
    const modal = read('client/src/components/BatchExport/BatchRenderModal.jsx');
    const compute = read('client/src/services/ComputeService.js');
    expect(modal).toMatch(/signal: controller\.signal/);
    expect(modal).toMatch(/maxRetries: 1/);
    expect(modal).toMatch(/uploadToServer: runMode === OUTPUT_MODE\.LIBRARY/);
    expect(modal).toMatch(/outputDir: runMode === OUTPUT_MODE\.DOWNLOAD \? runOutputDir : undefined/);
    expect(compute).toMatch(/signal\?\.aborted \? 'cancelled' : 'completed'/);
    expect(compute).toMatch(/attempt <= maxRetries/);
    expect(compute).toMatch(/onItemStart\?\.\(\{ photoId \}\)/);
    expect(modal).toMatch(/saveLocalJobSnapshot\('batch-render-local'/);
    expect(modal).toMatch(/onItemComplete: \(\{ photoId, result \}\)/);
    expect(modal).toMatch(/serverCanCompute \?\? false|disabled: !serverCanCompute/);
    expect(modal).toContain('此 NAS 不提供渲染');
  });

  test('recovered local renders retain settings and require confirmation for uncertain photos', () => {
    const modal = read('client/src/components/BatchExport/BatchRenderModal.jsx');
    const jobs = read('client/src/services/backgroundJobs.js');
    expect(modal).toMatch(/handleStart = async \(retryIds = null, resumeSnapshot = null\)/);
    expect(modal).toMatch(/const runMode = resumeSnapshot\?\.outputMode \|\| outputMode/);
    expect(modal).toMatch(/const runOutputDir = resumeSnapshot\?\.outputDir \?\? outputDir/);
    expect(modal).toMatch(/resolveBatchRecipe\(\{/);
    expect(modal).toMatch(/quality: runQuality, scope: runScope/);
    expect(modal).toContain('确认重试');
    expect(jobs).toMatch(/getAuthSessionId/);
  });

  test('desktop can render locally and export directly to NAS with a recoverable idempotency key', () => {
    const modal = read('client/src/components/BatchExport/BatchRenderModal.jsx');
    const compute = read('client/src/services/ComputeService.js');
    expect(modal).toMatch(/resolveBatchRenderDestination\(/);
    expect(modal).toMatch(/const isDesktopNasExport = destination\.compute === 'local' && destination\.output === 'nas'/);
    expect(modal).toMatch(/nasDirectory: isDesktopNasExport \? runOutputDir : undefined/);
    expect(modal).toMatch(/nasExportId: snapshot\.nasExportId/);
    expect(modal).toMatch(/quality: runQuality/);
    expect(modal).toMatch(/nasExportId: resumeSnapshot\?\.nasExportId \|\|/);
    expect(modal).toMatch(/disabled: !serverCanCompute && !\(window\.__electron && isRemoteMode\)/);
    expect(compute).toMatch(/localRenderPositive\(photoId, params, \{ format, quality, signal, contextKey\b/);
    expect(compute).toMatch(/\/api\/export-storage\/status/);
    expect(compute).toMatch(/\/api\/export-storage\?/);
    expect(compute).toMatch(/const apiBase = getApiBase\(\);[\s\S]*authFetch\(`\$\{apiBase\}\/api\/export-storage\?/);
    expect(compute).toMatch(/body: blob/);
    expect(compute).toMatch(/contextKey !== `\$\{getApiBase\(\)\}\|\$\{getAuthToken\(\)\}`/);
    expect(compute).toMatch(/warning: rendered\.warning \|\| formatWarning/);
  });

  test('GPU render-only result returns full-size JPEG bytes before any gallery ingest branch', () => {
    const main = read('electron-main.js');
    const compute = read('client/src/services/ComputeService.js');
    const rendererOnly = require('../electron-gpu/render-only');
    const bytes = Uint8Array.from([0xff, 0xd8, 0xff, 0x01]);
    const converted = rendererOnly.createRenderOnlyResult({ ok: true, jpegBytes: bytes, width: 6000, height: 4000 });
    expect(converted).toMatchObject({ ok: true, contentType: 'image/jpeg', width: 6000, height: 4000 });
    expect(Array.from(converted.bytes)).toEqual(Array.from(bytes));
    const renderOnlyBranch = main.indexOf('if (meta.renderOnly)');
    const ingestBranch = main.indexOf('const photoId = meta.photoId', renderOnlyBranch);
    expect(main).toMatch(/renderOnly: payload && payload\.renderOnly === true/);
    expect(main).toMatch(/meta\.authToken !== rendererAuthToken/);
    expect(renderOnlyBranch).toBeGreaterThan(-1);
    expect(ingestBranch).toBeGreaterThan(renderOnlyBranch);
    expect(compute).toMatch(/renderOnly: true/);
    expect(compute).toMatch(/new Blob\(\[result\.bytes\]/);
    expect(compute).toMatch(/jpegQuality: quality \/ 100/);
    expect(compute).toMatch(/quality: Number\.isFinite\(quality\) \? quality \/ 100 : undefined/);
    expect(compute).toMatch(/localCpuRender\(\{ imageUrl, params: recipe, format, maxWidth: 0, quality:/);
    const gpuRenderer = read('electron-gpu/gpu-renderer.js');
    expect(gpuRenderer).toMatch(/outputWidth > maxRenderbufferSize/);
    expect(gpuRenderer).toMatch(/throw new Error\('gpu_full_resolution_unsupported'\)/);
  });

  test('server-backed batch render cancellation matches the registered route', () => {
    const api = read('client/src/api/exports.js');
    const route = read('server/routes/batch-render.js');
    expect(api).toMatch(/postJson\(`\/api\/batch-render\/\$\{jobId\}\/cancel`/);
    expect(route).toMatch(/router\.post\('\/:jobId\/cancel'/);
    expect(api).toMatch(/jsonFetch\(`\/api\/batch-render\/\$\{jobId\}\/progress`/);
    expect(api).toMatch(/postJson\(`\/api\/batch-render\/\$\{jobId\}\/pause`/);
    expect(api).toMatch(/postJson\(`\/api\/batch-render\/\$\{jobId\}\/resume`/);
  });

  test('batch processing preserves JPEG quality and forwards cancellation context', () => {
    const compute = read('client/src/services/ComputeService.js');
    expect(compute).toMatch(/localExportPositive\(photoId, params, \{ format, sourceType, quality, signal, contextKey\b/);
    expect(compute).toMatch(/localRenderPositive\(photoId, params, \{ format, sourceType, outputDir, exclusive, quality, signal, contextKey\b/);
    expect(compute).toMatch(/processAndUpload\(photoId, params, \{ format, uploadToServer, outputDir, exclusive, quality, signal, contextKey\b/);
  });

  test('local LUT batch jobs load library data into the RenderCore LUT shape', () => {
    const modal = read('client/src/components/BatchExport/BatchRenderModal.jsx');
    expect(modal).toContain('resolveBatchRecipe');
    expect(modal).toContain('loadLut: loadLutFromLibrary');
  });

  test('destination policy keeps NAS selection remote while computing locally on Electron', () => {
    const { resolveBatchRenderDestination } = loadModule('client/src/services/batchRenderPolicy.js');
    expect(resolveBatchRenderDestination({ outputMode: 'nas', isRemoteMode: true, hasElectron: true }))
      .toEqual({ picker: 'remote', compute: 'local', output: 'nas' });
    expect(resolveBatchRenderDestination({ outputMode: 'download', isRemoteMode: true, hasElectron: true }))
      .toEqual({ picker: 'local', compute: 'local', output: 'local' });
    // Explicit hybrid remains local even when discovery reports standalone via a tunnel or loopback.
    expect(resolveBatchRenderDestination({ outputMode: 'nas', isRemoteMode: false, isHybridMode: true, hasElectron: true }))
      .toEqual({ picker: 'remote', compute: 'local', output: 'nas' });
    expect(resolveBatchRenderDestination({ outputMode: 'nas', isRemoteMode: true, hasElectron: false }))
      .toEqual({ picker: 'remote', compute: 'server', output: 'nas' });
    expect(resolveBatchRenderDestination({ outputMode: 'library', isRemoteMode: true, hasElectron: true }))
      .toEqual({ picker: null, compute: 'local', output: 'library' });
    expect(resolveBatchRenderDestination({ outputMode: 'library', isRemoteMode: false, hasElectron: true }))
      .toEqual({ picker: null, compute: 'server', output: 'library' });
  });

  test('desktop downloads have a native file writer and GPU renderer writes into the selected folder', () => {
    const main = read('electron-main.js');
    const preload = read('electron-preload.js');
    const compute = read('client/src/services/ComputeService.js');
    expect(preload).toMatch(/filmlabWriteExport/);
    expect(main).toMatch(/filmlab-write-export/);
    expect(main).toMatch(/payload\?\.outputDir\) return \{ ok: false, error: 'use_render_only_export'/);
    expect(preload).toMatch(/filmlabCancelExport/);
    expect(compute).toMatch(/filmlabWriteExport\(\{/);
  });

  test('RollDetail refreshes the exact photo query after ingest and batch completion', () => {
    const detail = read('client/src/components/RollDetail.jsx');
    expect(detail).toContain("queryKey: ['rollPhotos', id]");
    expect(detail).not.toContain("invalidateQueries({ queryKey: ['photos', id] })");
  });

  test('full desktop release workflows regenerate the GPU bundle before packaging', () => {
    const desktop = read('.github/workflows/build-desktop.yml');
    const linux = read('.github/workflows/build-linux.yml');
    const workflows = desktop.split('  build-desktop-full:');
    expect(workflows).toHaveLength(2);
    for (const job of workflows) {
      expect(job.indexOf('npm run build:gpu')).toBeGreaterThan(-1);
      expect(job.indexOf('npm run build:gpu')).toBeLessThan(job.indexOf('run: npx electron-builder'));
    }
    expect(linux).toContain('npm run build:gpu');
    expect(desktop.indexOf('npm run build:gpu')).toBeLessThan(desktop.indexOf('npx electron-builder --${{ matrix.platform }} --publish never'));
    expect(linux.indexOf('npm run build:gpu')).toBeLessThan(linux.indexOf('npx electron-builder --linux --publish never'));
  });
});
