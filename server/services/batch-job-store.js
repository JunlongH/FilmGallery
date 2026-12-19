const { runAsync, allAsync } = require('../utils/db-helpers');

const ready = (async () => {
  await runAsync(`CREATE TABLE IF NOT EXISTS batch_jobs (
    kind TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL,
    PRIMARY KEY (kind, id)
  )`);
  await runAsync(`CREATE TABLE IF NOT EXISTS batch_job_events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL
  )`);
  await runAsync('CREATE INDEX IF NOT EXISTS batch_job_events_job ON batch_job_events(kind, id, seq)');
  await runAsync(`CREATE TRIGGER IF NOT EXISTS batch_jobs_compact AFTER UPDATE OF data ON batch_jobs
    BEGIN DELETE FROM batch_job_events WHERE kind = OLD.kind AND id = OLD.id; END`);
  await runAsync(`CREATE TRIGGER IF NOT EXISTS batch_jobs_remove AFTER DELETE ON batch_jobs
    BEGIN DELETE FROM batch_job_events WHERE kind = OLD.kind AND id = OLD.id; END`);
})();
ready.catch(err => console.error('[BatchJobs] Table initialization failed:', err.message));

// Full snapshots are used at creation and infrequent state transitions. Per-item
// checkpoints append only metadata and changed entries, in one atomic SQL write.
const metadataFields = {
  render: ['status', 'processing', 'current', 'completed', 'failed'],
  download: ['status', 'current', 'completed', 'failed', 'skipped'],
  import: ['status', 'current', 'cursor', 'completed', 'failed', 'skipped'],
};
async function save(kind, job) {
  await ready;
  await runAsync(`INSERT INTO batch_jobs (kind, id, data) VALUES (?, ?, ?)
    ON CONFLICT(kind, id) DO UPDATE SET data = excluded.data`, [kind, job.id, JSON.stringify(job)]);
}
async function checkpoint(kind, job, operations = {}) {
  await ready;
  const fields = metadataFields[kind];
  if (!fields) throw new Error(`Unknown batch job kind: ${kind}`);
  const metadata = {};
  for (const field of fields) if (job[field] !== undefined) metadata[field] = job[field];
  await runAsync('INSERT INTO batch_job_events (kind, id, data) VALUES (?, ?, ?)',
    [kind, job.id, JSON.stringify({ metadata, ...operations })]);
}
function apply(job, event) {
  if (event.snapshot) return event.snapshot;
  Object.assign(job, event.metadata);
  for (const [field, values] of Object.entries(event.append || {})) (job[field] ||= []).push(...values);
  for (const [field, values] of Object.entries(event.set || {})) Object.assign(job[field] ||= {}, values);
  for (const [field, keys] of Object.entries(event.remove || {})) for (const key of keys) delete job[field]?.[key];
  return job;
}
// The snapshot and its ordered events must come from the same SQLite statement.
const selectJob = `SELECT b.data, COALESCE((SELECT json_group_array(json(ordered.data))
  FROM (SELECT e.data FROM batch_job_events e WHERE e.kind = b.kind AND e.id = b.id ORDER BY e.seq) ordered), '[]') AS events
  FROM batch_jobs b`;
function hydrate(rows) {
  return rows.map(row => {
    let job = JSON.parse(row.data);
    for (const event of JSON.parse(row.events)) job = apply(job, event);
    return job;
  });
}
async function load(kind, { statuses, limit } = {}) {
  await ready;
  if (statuses && !statuses.length) return [];
  const params = [kind];
  let sql = `${selectJob} WHERE b.kind = ?`;
  if (statuses) {
    sql += ` AND COALESCE((SELECT COALESCE(json_extract(e.data, '$.snapshot.status'), json_extract(e.data, '$.metadata.status'))
      FROM batch_job_events e WHERE e.kind = b.kind AND e.id = b.id ORDER BY e.seq DESC LIMIT 1),
      json_extract(b.data, '$.status')) IN (${statuses.map(() => '?').join(',')})`;
    params.push(...statuses);
  }
  sql += ' ORDER BY b.rowid DESC';
  if (limit) { sql += ' LIMIT ?'; params.push(limit); }
  return hydrate(await allAsync(sql, params));
}
async function get(kind, id) {
  await ready;
  const rows = await allAsync(`${selectJob} WHERE b.kind = ? AND b.id = ?`, [kind, id]);
  return rows.length ? hydrate(rows)[0] : null;
}
async function remove(kind, id) {
  await ready;
  await runAsync('DELETE FROM batch_jobs WHERE kind = ? AND id = ?', [kind, id]);
}
module.exports = { save, checkpoint, load, get, remove };
