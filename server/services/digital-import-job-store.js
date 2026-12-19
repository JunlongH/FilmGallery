const os = require('os');
const { runAsync, getAsync, allAsync } = require('../utils/db-helpers');
const HEARTBEAT_INTERVAL_MS = 15_000;
const OWNER_TIMEOUT_MS = 60_000;
const RECEIPT_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;

let ready;
const heartbeats = new Map();
function ensure() {
  if (!ready) ready = (async () => {
    await runAsync(`CREATE TABLE IF NOT EXISTS digital_import_jobs (
      job_id TEXT PRIMARY KEY, total INTEGER NOT NULL, session_id INTEGER, status TEXT NOT NULL,
      result TEXT, errors TEXT, started_at INTEGER, ended_at INTEGER, owner_pid INTEGER,
      owner_host TEXT, heartbeat INTEGER, cancel_requested INTEGER NOT NULL DEFAULT 0, snapshot TEXT
    )`);
    const fields = new Set((await allAsync('PRAGMA table_info(digital_import_jobs)')).map(field => field.name));
    for (const [name, type] of [['owner_pid','INTEGER'], ['owner_host','TEXT'], ['heartbeat','INTEGER'], ['cancel_requested','INTEGER NOT NULL DEFAULT 0'], ['snapshot','TEXT']]) {
      if (!fields.has(name)) {
        try { await runAsync(`ALTER TABLE digital_import_jobs ADD COLUMN ${name} ${type}`); }
        catch (error) { if (!/duplicate column name/i.test(error.message)) throw error; }
      }
    }
  })().catch(error => { ready = null; throw error; });
  return ready;
}

async function create(id, total) {
  await ensure();
  const now = Date.now();
  // Keep interrupted/running records for recovery; expire terminal receipts after 30 days.
  await runAsync("DELETE FROM digital_import_jobs WHERE status IN ('completed','failed','cancelled') AND ended_at < ?", [now - RECEIPT_LIFETIME_MS]);
  await runAsync("INSERT INTO digital_import_jobs(job_id,total,status,started_at,owner_pid,owner_host,heartbeat) VALUES (?,?,'running',?,?,?,?)", [id, total, now, process.pid, os.hostname(), now]);
  const timer = setInterval(() => {
    runAsync("UPDATE digital_import_jobs SET heartbeat=? WHERE job_id=? AND status IN ('running','committing')", [Date.now(), id])
      .catch(error => console.error('[DigitalImport] heartbeat failed:', error.message));
  }, HEARTBEAT_INTERVAL_MS);
  timer.unref();
  heartbeats.set(id, timer);
}

async function requestCancel(id) {
  const result = await runAsync("UPDATE digital_import_jobs SET cancel_requested=1 WHERE job_id=? AND status='running'", [id]);
  return result.changes > 0;
}

async function isCancelRequested(id) {
  const row = await getAsync('SELECT cancel_requested FROM digital_import_jobs WHERE job_id=?', [id]);
  return !!row?.cancel_requested;
}

async function beginCommit(id) {
  const result = await runAsync("UPDATE digital_import_jobs SET status='committing' WHERE job_id=? AND status='running' AND cancel_requested=0", [id]);
  return result.changes > 0;
}

async function setSession(id, sessionId) {
  await runAsync('UPDATE digital_import_jobs SET session_id=? WHERE job_id=?', [sessionId, id]);
}

async function finish(snapshot) {
  try {
    await runAsync('UPDATE digital_import_jobs SET status=?, result=?, errors=?, ended_at=?, snapshot=? WHERE job_id=?', [
      snapshot.status, JSON.stringify(snapshot.result), JSON.stringify(snapshot.errors),
      snapshot.endedAt, JSON.stringify(snapshot), snapshot.jobId,
    ]);
  } finally {
    clearInterval(heartbeats.get(snapshot.jobId));
    heartbeats.delete(snapshot.jobId);
  }
}

function ownerAlive(row) {
  if (!row.owner_pid || !row.owner_host || Date.now() - (row.heartbeat || 0) >= OWNER_TIMEOUT_MS) return false;
  if (row.owner_host !== os.hostname()) return true;
  try { process.kill(row.owner_pid, 0); return true; }
  catch (error) { return error.code === 'EPERM'; }
}

async function status(id) {
  await ensure();
  const row = await getAsync('SELECT * FROM digital_import_jobs WHERE job_id=?', [id]);
  if (!row) return null;
  const active = row.status === 'running' || row.status === 'committing';
  if (row.snapshot && !active) return JSON.parse(row.snapshot);
  const count = row.session_id ? await getAsync('SELECT COUNT(*) AS n FROM photos WHERE session_id=? AND original_rel_path IS NOT NULL AND positive_rel_path IS NOT NULL AND thumb_rel_path IS NOT NULL', [row.session_id]) : { n: 0 };
  const interrupted = active && !ownerAlive(row);
  const errors = row.errors ? JSON.parse(row.errors) : [];
  return {
    jobId: id,
    status: interrupted ? 'interrupted' : active ? 'running' : row.status,
    total: row.total,
    done: count.n,
    failed: errors.filter(error => error.file).length,
    currentFile: null,
    errors,
    result: interrupted ? { sessionId: row.session_id, imported: count.n } : JSON.parse(row.result || 'null'),
    startedAt: row.started_at,
    endedAt: row.ended_at,
  };
}
module.exports = {create, setSession, finish, status, requestCancel, isCancelRequested, beginCommit};
