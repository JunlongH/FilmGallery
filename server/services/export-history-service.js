const { runAsync, allAsync } = require('../utils/db-helpers');

const ready = runAsync(`CREATE TABLE IF NOT EXISTS export_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id TEXT NOT NULL,
  job_type TEXT NOT NULL CHECK(job_type IN ('render', 'download', 'import')),
  roll_id INTEGER,
  status TEXT NOT NULL DEFAULT 'processing',
  total_photos INTEGER NOT NULL DEFAULT 0,
  completed_photos INTEGER NOT NULL DEFAULT 0,
  failed_photos INTEGER NOT NULL DEFAULT 0,
  output_dir TEXT,
  params TEXT,
  started_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
  completed_at TEXT,
  error_message TEXT,
  FOREIGN KEY (roll_id) REFERENCES rolls(id) ON DELETE SET NULL
)`);
ready.catch(err => console.error('[ExportHistory] Table initialization failed:', err.message));

async function recordJob({ jobId, jobType, rollId, totalPhotos, outputDir, params }) {
  await ready;
  await runAsync(`INSERT INTO export_history (job_id, job_type, roll_id, total_photos, output_dir, params)
    VALUES (?, ?, ?, ?, ?, ?)`, [jobId, jobType, rollId, totalPhotos, outputDir, JSON.stringify(params || {})]);
  return { success: true };
}
async function updateJobProgress(jobId, { completed, failed, status }) {
  await ready;
  const updates = [], values = [];
  if (completed !== undefined) { updates.push('completed_photos = ?'); values.push(completed); }
  if (failed !== undefined) { updates.push('failed_photos = ?'); values.push(failed); }
  if (status !== undefined) {
    updates.push('status = ?'); values.push(status);
    if (['completed', 'failed', 'cancelled'].includes(status)) updates.push("completed_at = datetime('now', 'localtime')");
  }
  if (updates.length) await runAsync(`UPDATE export_history SET ${updates.join(', ')} WHERE job_id = ?`, [...values, jobId]);
  return { success: true };
}
function completeJob(jobId, completed, failed) {
  return updateJobProgress(jobId, { completed, failed, status: failed > 0 && completed === 0 ? 'failed' : 'completed' });
}
async function failJob(jobId, errorMessage) {
  await ready;
  await runAsync("UPDATE export_history SET status = 'failed', error_message = ?, completed_at = datetime('now', 'localtime') WHERE job_id = ?", [errorMessage, jobId]);
  return { success: true };
}
async function getHistory({ limit = 50, offset = 0, rollId, jobType } = {}) {
  await ready;
  let sql = 'SELECT h.*, r.title AS roll_title FROM export_history h LEFT JOIN rolls r ON h.roll_id = r.id WHERE 1=1';
  const params = [];
  if (rollId) { sql += ' AND h.roll_id = ?'; params.push(rollId); }
  if (jobType) { sql += ' AND h.job_type = ?'; params.push(jobType); }
  sql += ' ORDER BY h.started_at DESC, h.id DESC LIMIT ? OFFSET ?';
  const rows = await allAsync(sql, [...params, limit, offset]);
  return rows.map(row => ({ ...row, params: row.params ? JSON.parse(row.params) : null }));
}
async function getStats() {
  await ready;
  return allAsync(`SELECT job_type, COUNT(*) AS total_jobs, SUM(completed_photos) AS total_completed,
    SUM(failed_photos) AS total_failed, SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS completed_jobs,
    SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed_jobs FROM export_history GROUP BY job_type`);
}
async function cleanupOldHistory(keepCount = 100) {
  await ready;
  const result = await runAsync('DELETE FROM export_history WHERE id NOT IN (SELECT id FROM export_history ORDER BY started_at DESC, id DESC LIMIT ?)', [keepCount]);
  return { deleted: result.changes };
}
module.exports = { recordJob, updateJobProgress, completeJob, failJob, getHistory, getStats, cleanupOldHistory };
