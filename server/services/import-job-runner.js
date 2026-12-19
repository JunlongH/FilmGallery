const { randomUUID } = require('node:crypto');
const path = require('node:path');
const store = require('./batch-job-store');
const { importMatch, MATCH_STATUS, CONFLICT_RESOLUTION } = require('./import-service');
const { discardIncompletePositive } = require('./positive-storage');
const { drainCleanup } = require('./photo-file-cleanup');
const { getAsync, withTransaction } = require('../utils/db-helpers');

const running = new Map();
let recovery;

async function run(entry) {
  const { job, controller } = entry;
  const persist = async (patch, operations) => {
    await store.checkpoint('import', { ...job, ...patch }, operations);
    Object.assign(job, patch);
  };

  for (const result of job.results) {
    const match = typeof result?.destPath === 'string' && /^(?:rolls\/)(\d+)\/positive\/(\d+)-([0-9a-f-]{36})\.(?:jpg|png|tif)$/i.exec(result.destPath);
    if (match && Number(match[1]) === job.rollId && Number(match[2]) === result.photoId) {
      await discardIncompletePositive(job.rollId, result.photoId, match[3]);
    }
  }
  if (job.current) {
    await discardIncompletePositive(job.rollId, job.current.photoId, job.current.allocationId);
    await drainCleanup();
  }
  while (job.cursor < job.items.length && !controller.signal.aborted) {
    const match = job.items[job.cursor];
    if (!job.current) {
      const photo = await getAsync('SELECT positive_rel_path FROM photos WHERE id = ? AND roll_id = ?', [match.photoId, job.rollId]);
      await persist({ current: { photoId: match.photoId, filename: path.basename(match.file),
        allocationId: randomUUID(), expectedPositive: match.expectedPositive !== undefined ? match.expectedPositive : photo?.positive_rel_path ?? null } });
    }
    const next = { cursor: job.cursor + 1, current: null };
    let recorded;
    try {
      const result = await importMatch(job.rollId, match, {
        conflictResolution: job.conflictResolution,
        signal: controller.signal,
        allocationId: job.current.allocationId,
        expectedPositive: job.current.expectedPositive,
        onCommit: async file => {
          recorded = { ...next, completed: job.completed + 1 };
          await store.checkpoint('import', { ...job, ...recorded }, { append: { results: [file] } });
        },
      });
      if (result) { Object.assign(job, recorded); job.results.push(result); }
      else await persist({ ...next, skipped: job.skipped + 1 });
    } catch (error) {
      if (controller.signal.aborted) break;
      const failure = { file: match.file, photoId: match.photoId, status: match.status, expectedPositive: job.current.expectedPositive, error: error.message };
      await persist({ ...next, failed: job.failed + 1 }, { append: { errors: [failure] } });
      job.errors.push(failure);
    }
  }
  const status = controller.signal.aborted ? 'cancelled' : job.failed ? (job.completed ? 'partial' : 'failed') : 'completed';
  await store.save('import', { ...job, status, current: null, items: [] });
  Object.assign(job, { status, current: null, items: [] });
  await drainCleanup().catch(error => console.warn('[Import] Deferred cleanup:', error.message));
}

function launch(job) {
  const entry = { job, controller: new AbortController() };
  running.set(job.id, entry);
  entry.done = run(entry).catch(error => {
    entry.error = error;
    console.error('[Import] Unable to checkpoint job:', job.id, error.message);
  }).finally(() => { if (!entry.error && running.get(job.id) === entry) running.delete(job.id); });
}

function recoverJobs() {
  if (!recovery) {
    recovery = store.load('import', { statuses: ['processing'] }).then(jobs => {
      for (const job of jobs) if (!running.has(job.id)) launch(job);
    }).catch(error => { recovery = null; throw error; });
  }
  return recovery;
}

async function create(rollId, matches, conflictResolution) {
  await recoverJobs();
  const items = matches.filter(m => m.photoId && (m.status === MATCH_STATUS.MATCHED ||
    (m.status === MATCH_STATUS.CONFLICT && conflictResolution === CONFLICT_RESOLUTION.OVERWRITE)))
    .map(m => ({ photoId: Number(m.photoId), file: m.file, status: m.status }));
  if (!items.length) return { success: true, message: 'No files to import', imported: 0, skipped: matches.length, failed: 0 };
  const skipped = matches.filter(m => m.status === MATCH_STATUS.CONFLICT && conflictResolution === CONFLICT_RESOLUTION.SKIP).length;
  const job = { id: 'import-' + randomUUID(), rollId: Number(rollId), conflictResolution, items, cursor: 0,
    status: 'processing', total: items.length + skipped, completed: 0, failed: 0, skipped,
    current: null, results: [], errors: [], createdAt: new Date().toISOString() };
  await store.save('import', job);
  launch(job);
  return { jobId: job.id, status: 'processing', total: job.total };
}

async function get(id) {
  await recoverJobs();
  const entry = running.get(id);
  if (entry?.error) return { ...entry.job, status: 'failed', error: entry.error.message };
  if (entry?.controller.signal.aborted) return { ...entry.job, status: 'cancelling' };
  return entry?.job || store.get('import', id);
}

async function cancel(id) {
  await recoverJobs();
  const entry = running.get(id);
  if (entry) {
    entry.controller.abort();
    await entry.done;
    if (entry.error) throw entry.error;
  }
  return get(id);
}

async function retry(id) {
  await recoverJobs();
  if (running.get(id)?.error) throw running.get(id).error;
  const resumed = await withTransaction(async () => {
    const previous = await store.get('import', id);
    if (!previous) throw Object.assign(new Error('Job not found'), { status: 404 });
    if (previous.status === 'processing') return null;
    if (!previous.errors.length) throw Object.assign(new Error('No failed photos to retry'), { status: 409 });
    const items = previous.errors.map(({ file, photoId, status, expectedPositive }) => ({ file, photoId, status, expectedPositive }));
    const job = { ...previous, status: 'processing', items, cursor: 0, current: null, failed: 0, errors: [] };
    await store.save('import', job);
    return job;
  });
  if (resumed) launch(resumed);
  return { jobId: id, status: 'processing' };
}

async function remove(id) {
  await recoverJobs();
  return withTransaction(async () => {
    const job = await store.get('import', id);
    if (!job) return false;
    if (job.status === 'processing') throw Object.assign(new Error('Import is active'), { status: 409 });
    await store.remove('import', id);
    return true;
  });
}

module.exports = { recoverJobs, create, get, cancel, retry, remove };
