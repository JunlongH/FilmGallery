#!/usr/bin/env node
/*
 * Compare the shared inline renderer with the worker-thread path and report
 * throughput plus process RSS. This is a local baseline tool, not a CI gate.
 * Usage: node tools/render-benchmark.js [--width 1920] [--height 1080] [--runs 3]
 */

const { performance } = require('node:perf_hooks');

function readNumber(flag, fallback) {
  const index = process.argv.indexOf(flag);
  return index >= 0 ? Math.max(1, Number(process.argv[index + 1]) || fallback) : fallback;
}

const width = readNumber('--width', 1920);
const height = readNumber('--height', 1080);
const runs = readNumber('--runs', 3);
process.env.FG_RENDER_WORKERS = process.env.FG_RENDER_WORKERS || '1';
process.env.FG_RENDER_WORKER_THRESHOLD = '1';

const { renderBuffer } = require('../packages/shared/render/render-buffer');
const pool = require('../server/services/render-worker-pool');
const params = {
  inverted: false,
  exposure: 0,
  contrast: 0,
  red: 1, green: 1, blue: 1,
  temp: 0, tint: 0,
  baseRed: 1, baseGreen: 1, baseBlue: 1,
};
const channels = 3;
const byteLength = width * height * channels;
let seed = 17;
function makeFixture() {
  const buffer = Buffer.allocUnsafe(byteLength);
  for (let i = 0; i < byteLength; i++) {
    seed = (seed * 48271) % 0x7fffffff;
    buffer[i] = seed & 0xff;
  }
  return buffer;
}

async function measure(label, render) {
  const startRss = process.memoryUsage().rss;
  let peakRss = startRss;
  const timer = setInterval(() => { peakRss = Math.max(peakRss, process.memoryUsage().rss); }, 10);
  const start = performance.now();
  try {
    for (let i = 0; i < runs; i++) await render(makeFixture());
  } finally {
    clearInterval(timer);
  }
  const elapsedMs = performance.now() - start;
  const endRss = process.memoryUsage().rss;
  peakRss = Math.max(peakRss, endRss);
  const megapixels = (width * height * runs) / 1_000_000;
  return {
    path: label,
    elapsedMs: Number(elapsedMs.toFixed(1)),
    megapixelsPerSecond: Number((megapixels / (elapsedMs / 1000)).toFixed(2)),
    rssStartMB: Number((startRss / 1048576).toFixed(1)),
    rssEndMB: Number((endRss / 1048576).toFixed(1)),
    rssPeakMB: Number((peakRss / 1048576).toFixed(1)),
  };
}

async function main() {
  const meta = { width, height, channels, is16bit: false, wantTiff16: false, params };
  const inline = await measure('inline', (buffer) => renderBuffer(buffer, meta));
  const worker = await measure('worker', (buffer) => pool.processImage(buffer, meta));
  console.log(JSON.stringify({ width, height, runs, inputMiB: Number((byteLength / 1048576).toFixed(1)), results: [inline, worker] }, null, 2));
}

main()
  .catch((err) => { console.error(err); process.exitCode = 1; })
  .finally(() => pool.terminate());
