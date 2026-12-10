import test from 'node:test';
import assert from 'node:assert/strict';
import GoogleSheetsSyncJob from '../src/models/GoogleSheetsSyncJob.js';
import { enqueueSheetsSync } from '../src/modules/googleSheets/syncService.js';

test('coalesces repeated record events and requeues only for a newer Mongo revision', async (t) => {
  const jobs = new Map();
  t.mock.method(GoogleSheetsSyncJob, 'findOne', async ({ jobKey }) => jobs.get(jobKey) || null);
  t.mock.method(GoogleSheetsSyncJob, 'create', async (values) => {
    if (jobs.has(values.jobKey)) {
      const error = new Error('Duplicate key');
      error.code = 11000;
      throw error;
    }
    const job = {
      ...values,
      status: 'PENDING',
      attempts: 0,
      save: async () => {
        jobs.set(job.jobKey, job);
        return job;
      },
    };
    jobs.set(job.jobKey, job);
    return job;
  });

  const revision = new Date('2026-12-10T10:00:00.000Z');
  const submissions = await Promise.all(Array.from({ length: 10 }, () => enqueueSheetsSync({
    operation: 'CONSIDERATION',
    recordId: 'stable-record-id',
    sourceUpdatedAt: revision,
  })));

  assert.equal(jobs.size, 1);
  assert.ok(submissions.every((job) => job.jobKey === 'CONSIDERATION:stable-record-id'));

  const persistedJob = jobs.get('CONSIDERATION:stable-record-id');
  persistedJob.status = 'COMPLETED';
  await enqueueSheetsSync({
    operation: 'CONSIDERATION',
    recordId: 'stable-record-id',
    sourceUpdatedAt: revision,
  });
  assert.equal(persistedJob.status, 'COMPLETED');

  await enqueueSheetsSync({
    operation: 'CONSIDERATION',
    recordId: 'stable-record-id',
    sourceUpdatedAt: new Date(revision.getTime() + 1),
  });
  assert.equal(persistedJob.status, 'PENDING');
  assert.equal(persistedJob.attempts, 0);
});
