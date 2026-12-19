const jobs = require('../import-job-registry');
test('cancellation is accepted before commit and refused after the commit boundary', () => {
  const cancelled = jobs.create(); jobs.start(cancelled, 1);
  expect(jobs.cancel(cancelled)).toBe(true);
  expect(jobs.beginCommit(cancelled)).toBe(false);
  const committing = jobs.create(); jobs.start(committing, 1);
  expect(jobs.beginCommit(committing)).toBe(true);
  expect(jobs.cancel(committing)).toBe(false);
  jobs.complete(committing, {});
  expect(jobs.get(committing).status).toBe('completed');
});
