import { randomUUID } from 'node:crypto';
import GoogleSheetsSyncJob from '../../models/GoogleSheetsSyncJob.js';
import SystemSetting from '../../models/SystemSetting.js';
import { isRetryableGoogleSheetsError } from './quotaAwareSheets.js';

const MAX_ATTEMPTS = 8;
const BATCH_SIZE = 20;
const LOCK_MS = 2 * 60 * 1000;
const POLL_MS = 1500;
const WORKER_LOCK_KEY = 'google_sheets_sync_worker';
const WORKER_ID = randomUUID();

let workerTimer = null;
let workerRunning = false;

const getJobKey = (operation, recordId = '') => (
  recordId ? `${operation}:${recordId}` : operation
);

export const enqueueSheetsSync = async ({
  operation,
  recordId = '',
  payload = {},
  sourceUpdatedAt = null,
  force = false,
}) => {
  const jobKey = getJobKey(operation, recordId);
  const updatedAt = sourceUpdatedAt ? new Date(sourceUpdatedAt) : null;
  const existing = await GoogleSheetsSyncJob.findOne({ jobKey });

  if (!existing) {
    try {
      const job = await GoogleSheetsSyncJob.create({
        jobKey,
        operation,
        recordId,
        payload,
        sourceUpdatedAt: updatedAt,
      });
      console.info(`[Google Sheets] Queued ${operation}${recordId ? ` for ${recordId}` : ''}.`);
      return job;
    } catch (error) {
      if (error.code !== 11000) throw error;
      return enqueueSheetsSync({ operation, recordId, payload, sourceUpdatedAt, force });
    }
  }

  const isNewerRecord = updatedAt
    && (!existing.sourceUpdatedAt || updatedAt > existing.sourceUpdatedAt);
  if (!force && !isNewerRecord) {
    return existing;
  }

  if (existing.status === 'PROCESSING') {
    if (isNewerRecord || force) {
      existing.sourceUpdatedAt = updatedAt || existing.sourceUpdatedAt;
      existing.payload = payload;
      existing.rerunRequested = true;
      await existing.save();
      console.info(`[Google Sheets] Coalesced a newer ${operation} event for ${recordId}.`);
    }
    return existing;
  }

  existing.status = 'PENDING';
  existing.attempts = 0;
  existing.nextAttemptAt = new Date();
  existing.lockedUntil = null;
  existing.lockToken = '';
  existing.sourceUpdatedAt = updatedAt || existing.sourceUpdatedAt;
  existing.payload = payload;
  existing.lastError = '';
  existing.completedAt = null;
  existing.rerunRequested = false;
  await existing.save();
  console.info(`[Google Sheets] Queued ${operation}${recordId ? ` for ${recordId}` : ''}.`);
  return existing;
};

const claimBatch = async () => {
  const jobs = [];
  for (let index = 0; index < BATCH_SIZE; index += 1) {
    const now = new Date();
    const lockToken = randomUUID();
    const available = {
      $or: [
        { status: { $in: ['PENDING', 'RETRY'] }, nextAttemptAt: { $lte: now } },
        { status: 'PROCESSING', lockedUntil: { $lte: now } },
      ],
    };
    const claimOptions = {
      $set: {
        status: 'PROCESSING',
        lockToken,
        lockedUntil: new Date(now.getTime() + LOCK_MS),
      },
      $inc: { attempts: 1 },
    };
    const options = { returnDocument: 'after', sort: { nextAttemptAt: 1, createdAt: 1 } };
    const job = await GoogleSheetsSyncJob.findOneAndUpdate(
      { $and: [available, { operation: { $nin: ['RECONCILE_CONSIDERATIONS', 'RECONCILE_LEAVES'] } }] },
      claimOptions,
      options
    ).lean() || await GoogleSheetsSyncJob.findOneAndUpdate(available, claimOptions, options).lean();
    if (!job) break;
    jobs.push(job);
  }
  return jobs;
};

const processGroup = async (operation, jobs) => {
  const ids = [...new Set(jobs.map((job) => job.recordId).filter(Boolean))];
  if (operation === 'CONSIDERATION') {
    const { processConsiderationSyncBatch } = await import('../considerations/considerations.sheet.js');
    await processConsiderationSyncBatch(ids);
  } else if (operation === 'LEAVE') {
    const { processLeaveSyncBatch } = await import('../leaves/leaves.sheet.js');
    await processLeaveSyncBatch(ids);
  } else if (operation === 'RECONCILE_CONSIDERATIONS') {
    const forceFormat = jobs.some((job) => Boolean(job.payload?.forceFormat));
    const { runConsiderationReconciliation } = await import('../considerations/considerations.sheet.js');
    await runConsiderationReconciliation({ forceFormat });
  } else if (operation === 'RECONCILE_LEAVES') {
    const forceFormat = jobs.some((job) => Boolean(job.payload?.forceFormat));
    const { runLeaveReconciliation } = await import('../leaves/leaves.sheet.js');
    await runLeaveReconciliation({ forceFormat });
  } else if (operation === 'ENSURE_CLASS_TABS') {
    const { processEnsureClassTabsBatch } = await import('./worksheetSetup.js');
    await processEnsureClassTabsBatch(jobs.map((job) => job.payload));
  } else {
    throw new Error(`Unsupported Google Sheets sync operation: ${operation}`);
  }
};

const finishJobs = async (jobs) => {
  const now = new Date();
  for (const job of jobs) {
    const filter = { _id: job._id, status: 'PROCESSING', lockToken: job.lockToken };
    const rerun = await GoogleSheetsSyncJob.updateOne(
      { ...filter, rerunRequested: true },
      {
        $set: {
          status: 'PENDING',
          nextAttemptAt: now,
          completedAt: null,
          lockedUntil: null,
          lockToken: '',
          lastError: '',
          rerunRequested: false,
        },
      }
    );
    if (rerun.modifiedCount === 0) {
      await GoogleSheetsSyncJob.updateOne(
        { ...filter, rerunRequested: false },
        {
          $set: {
            status: 'COMPLETED',
            completedAt: now,
            lockedUntil: null,
            lockToken: '',
            lastError: '',
          },
        }
      );
    }
  }
  console.info(`[Google Sheets] Processed ${jobs.length} queued job(s) for ${jobs[0].operation}.`);
};

const failJobs = async (jobs, error) => {
  const message = String(error?.message || error).slice(0, 2000);
  const retryable = isRetryableGoogleSheetsError(error);
  for (const job of jobs) {
    const dead = !retryable || job.attempts >= MAX_ATTEMPTS;
    const backoffMs = Math.min(6 * 60 * 60 * 1000, 30_000 * (2 ** Math.max(0, job.attempts - 1)));
    const retryDelay = Math.floor(backoffMs * (0.75 + Math.random() * 0.5));
    await GoogleSheetsSyncJob.updateOne(
      { _id: job._id, status: 'PROCESSING', lockToken: job.lockToken },
      {
        $set: {
          status: dead ? 'DEAD' : 'RETRY',
          nextAttemptAt: new Date(Date.now() + retryDelay),
          lockedUntil: null,
          lockToken: '',
          lastError: message,
        },
      }
    );
    if (dead) {
      console.error(
        `[Google Sheets] Permanently failed ${job.operation} for ${job.recordId || 'batch'} `
        + `after ${job.attempts} attempt(s): ${message}`
      );
    } else {
      console.warn(
        `[Google Sheets] Retry ${job.attempts}/${MAX_ATTEMPTS} for ${job.operation} `
        + `record ${job.recordId || 'batch'} in ${retryDelay}ms: ${message}`
      );
    }
  }
};

const acquireWorkerLock = async () => {
  const now = new Date();
  const expiresAt = new Date(now.getTime() + LOCK_MS);
  const filter = {
    key: WORKER_LOCK_KEY,
    $or: [
      { 'value.expiresAt': { $lte: now } },
      { 'value.owner': null },
      { 'value.expiresAt': null },
    ],
  };
  const locked = await SystemSetting.findOneAndUpdate(
    filter,
    { $set: { value: { owner: WORKER_ID, expiresAt } } },
    { returnDocument: 'after' }
  );
  if (locked) return true;

  const exists = await SystemSetting.exists({ key: WORKER_LOCK_KEY });
  if (exists) return false;
  try {
    await SystemSetting.create({
      key: WORKER_LOCK_KEY,
      value: { owner: WORKER_ID, expiresAt },
      description: 'Lease for the Google Sheets synchronization worker',
    });
    return true;
  } catch (error) {
    if (error.code === 11000) return false;
    throw error;
  }
};

const renewWorkerLock = async () => {
  const result = await SystemSetting.updateOne(
    { key: WORKER_LOCK_KEY, 'value.owner': WORKER_ID },
    { $set: { 'value.expiresAt': new Date(Date.now() + LOCK_MS) } }
  );
  return result.modifiedCount === 1 || result.matchedCount === 1;
};

const releaseWorkerLock = async () => {
  await SystemSetting.updateOne(
    { key: WORKER_LOCK_KEY, 'value.owner': WORKER_ID },
    { $set: { 'value.owner': null, 'value.expiresAt': new Date(0) } }
  );
};

const drainQueue = async () => {
  if (workerRunning) return;
  workerRunning = true;
  let lockAcquired = false;
  let heartbeat = null;
  try {
    lockAcquired = await acquireWorkerLock();
    if (!lockAcquired) return;
    heartbeat = setInterval(() => {
      void renewWorkerLock().then((renewed) => {
        if (!renewed) console.error('[Google Sheets] Worker lease renewal failed.');
      }).catch((error) => {
        console.error('[Google Sheets] Worker lease renewal failed:', error.message);
      });
    }, Math.floor(LOCK_MS / 3));
    const jobs = await claimBatch();
    const groups = new Map();
    for (const job of jobs) {
      const group = groups.get(job.operation) || [];
      group.push(job);
      groups.set(job.operation, group);
    }

    const orderedGroups = [...groups.entries()].sort(([left], [right]) => (
      Number(left.startsWith('RECONCILE_')) - Number(right.startsWith('RECONCILE_'))
    ));
    for (const [operation, group] of orderedGroups) {
      console.info(`[Google Sheets] Processing ${group.length} ${operation} job(s).`);
      try {
        await processGroup(operation, group);
        await finishJobs(group);
      } catch (error) {
        await failJobs(group, error);
      }
    }
  } catch (error) {
    console.error('[Google Sheets] Queue worker failed:', error.message);
  } finally {
    if (heartbeat) clearInterval(heartbeat);
    if (lockAcquired) {
      await releaseWorkerLock().catch((error) => {
        console.error('[Google Sheets] Could not release worker lease:', error.message);
      });
    }
    workerRunning = false;
  }
};

export const initGoogleSheetsSyncWorker = () => {
  if (workerTimer) return workerTimer;
  workerTimer = setInterval(() => { void drainQueue(); }, POLL_MS);
  void drainQueue();
  console.info('[Google Sheets] Durable synchronization worker started.');
  return workerTimer;
};

export const stopGoogleSheetsSyncWorker = () => {
  if (workerTimer) clearInterval(workerTimer);
  workerTimer = null;
};
