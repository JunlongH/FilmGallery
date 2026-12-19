/**
 * Render worker pool — offloads the per-pixel Float pipeline to worker
 * threads so the main event loop stays responsive during large RAW exports.
 *
 * Why this exists (Phase 2C.3):
 *   - photos.js:886-985 + render-positive had 10 inline for-loops calling
 *     core.processPixelFloat(...). A 24MP RAW = ~24M iterations ≈ 200-500ms
 *     of blocked event loop per export — `/api/health` and other requests
 *     stall completely during that window.
 *   - Float pipeline itself is correct (RENDERING-PIPELINE-REFACTOR-PLAN.md
 *     P1-P9 fixed). Only the OUTER loop's blocking nature is the problem.
 *
 * Design constraints (locked by audit):
 *   - `packages/shared` stays worker_threads-free (it's bundled into the
 *     browser for the client-side CPU fallback path CpuRenderService.js).
 *     The worker script `render-worker.js` lives in server/services/ and
 *     is the ONLY place that combines worker_threads + the render math.
 *   - Bit-equivalence: worker and inline path both call the shared
 *     renderBuffer() in packages/shared/render/render-buffer.js. There is
 *     exactly one copy of the math; PSNR is therefore trivially ∞.
 *
 * Pool semantics:
 *   - Lazy: workers spawn on first processImage() call, not at server boot.
 *   - Size = max(1, os.cpus().length - 1); tunable via FG_RENDER_WORKERS.
 *   - Small images stay on the main thread (FG_RENDER_WORKER_THRESHOLD,
 *     default 2_000_000 px) — IPC overhead would exceed the gain.
 *   - On worker crash, the pool replaces it transparently; in-flight
 *     messages reject so the caller's catch surfaces them via next(err).
 *
 * @module server/services/render-worker-pool
 */

const { Worker } = require('worker_threads');
const os = require('os');
const path = require('path');
const { renderBuffer } = require('../../packages/shared');

const WORKER_PATH = path.join(__dirname, 'render-worker.js');
const DEFAULT_POOL_SIZE = Math.max(1, (os.cpus() || []).length - 1);
const DEFAULT_THRESHOLD = 2_000_000; // px; <this → main thread
const DEFAULT_QUEUE_BYTES = 256 * 1024 * 1024;

const poolSize = Number(process.env.FG_RENDER_WORKERS) || DEFAULT_POOL_SIZE;
const threshold = Number(process.env.FG_RENDER_WORKER_THRESHOLD) || DEFAULT_THRESHOLD;
const queueByteLimit = Number(process.env.FG_RENDER_QUEUE_BYTES) || DEFAULT_QUEUE_BYTES;

/**
 * Ensure a buffer is backed by its own ArrayBuffer (not the Node pool).
 *
 * Pool-backed Buffers (Buffer.from(array), Buffer.allocUnsafe for small
 * sizes) share a single large ArrayBuffer; transferring that via
 * worker_threads.postMessage with transferList would move the entire pool
 * and trigger DataCloneError under Node 22's stricter structured clone.
 *
 * This helper copies pool-backed buffers into a fresh ArrayBuffer; if the
 * source already owns its ArrayBuffer (byteOffset=0, full coverage) it is
 * returned as-is (zero-copy fast path).
 */
function isolateBuffer(src) {
  if (src.byteOffset === 0 && src.buffer.byteLength === src.byteLength) {
    return src;
  }
  const ab = new ArrayBuffer(src.byteLength);
  const view = new Uint8Array(ab);
  view.set(src);
  return view;
}

/** @type {{ worker: Worker, busy: boolean, queue: [{ msg, resolve, reject }] }[]} */
let workers = null;
let nextMessageId = 1;
let queuedBytes = 0;

function capacityError(bytes) {
  const oversized = bytes > queueByteLimit;
  const err = new Error(oversized
    ? `render image exceeds the ${queueByteLimit} byte worker limit`
    : 'render worker queue is saturated');
  err.status = oversized ? 413 : 503;
  err.code = oversized ? 'RENDER_IMAGE_TOO_LARGE' : 'RENDER_QUEUE_SATURATED';
  err.details = oversized
    ? { maxBytes: queueByteLimit, imageBytes: bytes }
    : { retryable: true, retryAfterMs: 1000 };
  return err;
}

function releaseBytes(bytes) {
  queuedBytes = Math.max(0, queuedBytes - bytes);
}

function reserveBytes(bytes) {
  if (bytes > queueByteLimit || queuedBytes + bytes > queueByteLimit) {
    throw capacityError(bytes);
  }
  queuedBytes += bytes;
}

function ensurePool() {
  if (workers) return;
  workers = [];
  for (let i = 0; i < poolSize; i++) {
    workers.push(spawnWorker());
  }
  console.log(`[RENDER-WORKERS] Pool started: ${poolSize} worker(s), threshold ${threshold}px`);
}

function spawnWorker() {
  const worker = new Worker(WORKER_PATH);
  const entry = { worker, busy: false, queue: [], retired: false };

  const retire = (err) => {
    if (entry.retired) return;
    entry.retired = true;
    for (const pending of entry.queue) {
      releaseBytes(pending.bytes);
      pending.reject(err);
    }
    entry.queue = [];
    entry.busy = false;
    const idx = workers && workers.indexOf(entry);
    if (idx >= 0) workers[idx] = spawnWorker();
  };

  worker.on('message', (msg) => {
    const head = entry.queue[0];
    if (!head || head.msg.id !== msg.id) {
      // Stale or unexpected message; ignore.
      return;
    }
    entry.queue.shift();
    entry.busy = entry.queue.length > 0;
    releaseBytes(head.bytes);
    if (entry.busy) dispatch(entry);
    if (msg.type === 'done') head.resolve(msg);
    else head.reject(new Error(msg.message || 'render worker error'));
  });

  worker.on('error', (err) => {
    console.error('[RENDER-WORKERS] Worker error, restarting:', err.message);
    retire(err);
  });

  worker.on('exit', (code) => {
    if (entry.retired || !workers || !workers.includes(entry)) return;
    retire(new Error(`render worker exited unexpectedly (code ${code})`));
  });

  return entry;
}

function dispatch(entry) {
  const head = entry.queue[0];
  if (!head) return;
  entry.busy = true;
  // Transfer the input buffer's underlying ArrayBuffer to avoid copying.
  // isolateBuffer() guarantees a non-pool-backed ArrayBuffer (Node 22+
  // structured clone rejects pool transfers with DataCloneError).
  const transferList = [head.msg.buffer.buffer];
  try {
    entry.worker.postMessage(head.msg, transferList);
  } catch (err) {
    entry.queue.shift();
    entry.busy = entry.queue.length > 0;
    releaseBytes(head.bytes);
    head.reject(err);
    if (entry.busy) dispatch(entry);
  }
}

function enqueue(msg, bytes) {
  // Pick the worker with the shortest queue (least-loaded).
  let target = workers[0];
  for (const entry of workers) {
    if (entry.queue.length < target.queue.length) target = entry;
  }
  return new Promise((resolve, reject) => {
    target.queue.push({ msg, resolve, reject, bytes });
    if (!target.busy) dispatch(target);
  });
}

/**
 * Render a raw pixel buffer through the Float pipeline.
 *
 * @param {Buffer|Uint8Array} buffer - Raw pixels from sharp.raw().toBuffer()
 * @param {Object} meta
 * @param {number} meta.width
 * @param {number} meta.height
 * @param {number} meta.channels
 * @param {boolean} meta.is16bit
 * @param {boolean} meta.wantTiff16 - Also produce a 16-bit TIFF source buffer
 * @param {Object} meta.params - RenderCore constructor params
 * @returns {Promise<{ jpeg8: Buffer, tiff16?: Buffer }>}
 *          Raw RGB buffers ready for sharp to encode.
 */
async function processImage(buffer, meta) {
  const pixelCount = meta.width * meta.height;

  // Small images: stay inline. Worker IPC would cost more than the math.
  // Both paths route through the same shared renderBuffer() — bit-identical.
  if (pixelCount < threshold) {
    return renderBuffer(buffer, meta);
  }

  const inputBytes = buffer.byteLength;
  reserveBytes(inputBytes);
  const id = nextMessageId++;
  let isolated;
  try {
    ensurePool();
    // Reserve capacity before copying pool-backed buffers. This bounds the
    // memory added by queued/transferred jobs, not just worker queue depth.
    isolated = isolateBuffer(buffer);
  } catch (err) {
    releaseBytes(inputBytes);
    throw err;
  }
  const msg = { id, type: 'render', buffer: isolated, ...meta };
  const result = await enqueue(msg, inputBytes);
  return {
    jpeg8: Buffer.from(result.jpeg8),
    ...(result.tiff16 && { tiff16: Buffer.from(result.tiff16) }),
  };
}

/**
 * Shutdown the pool cleanly. Used by tests and server shutdown hooks.
 */
async function terminate() {
  if (!workers) return;
  const current = workers;
  workers = null;
  for (const entry of current) {
    entry.retired = true;
    for (const pending of entry.queue) {
      releaseBytes(pending.bytes);
      pending.reject(new Error('render worker pool terminated'));
    }
    entry.queue = [];
  }
  queuedBytes = 0;
  await Promise.all(current.map((entry) => entry.worker.terminate()));
}

module.exports = {
  processImage,
  terminate,
  // Exposed for tests / observability.
  _getPoolSize: () => (workers ? workers.length : 0),
  _threshold: threshold,
  _queueByteLimit: queueByteLimit,
  _queuedBytes: () => queuedBytes,
  _simulateWorkerExit: async () => {
    const entry = workers && workers[0];
    if (entry) await entry.worker.terminate();
  },
};
