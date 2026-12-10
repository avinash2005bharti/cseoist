import 'dotenv/config';
import mongoose from 'mongoose';
import { setTimeout as sleep } from 'node:timers/promises';
import { connectDB } from '../src/config/db.js';
import GoogleSheetsSyncJob from '../src/models/GoogleSheetsSyncJob.js';
import {
  initGoogleSheetsSyncWorker,
  stopGoogleSheetsSyncWorker,
} from '../src/modules/googleSheets/syncService.js';
import {
  considerationsSpreadsheetId,
  leavesSpreadsheetId,
} from '../src/config/googleSheets.js';
import { syncAllConsiderationsToSheets } from '../src/modules/considerations/considerations.sheet.js';
import { syncAllLeavesToSheets } from '../src/modules/leaves/leaves.sheet.js';

const main = async () => {
  if (!considerationsSpreadsheetId && !leavesSpreadsheetId) {
    throw new Error(
      'Set at least one consideration or leave spreadsheet ID in backend/.env.'
    );
  }

  await connectDB();
  let workerStarted = false;
  try {
    const considerations = considerationsSpreadsheetId
      ? await syncAllConsiderationsToSheets()
      : 0;
    const leaves = leavesSpreadsheetId
      ? await syncAllLeavesToSheets()
      : 0;
    const jobs = [considerations, leaves].filter(Boolean);
    if (jobs.length > 0) {
      initGoogleSheetsSyncWorker();
      workerStarted = true;
      const deadline = Date.now() + 60 * 60 * 1000;
      for (;;) {
        const currentJobs = await GoogleSheetsSyncJob.find({
          _id: { $in: jobs.map((job) => job._id) },
        }).select('jobKey status lastError');
        const deadJob = currentJobs.find((job) => job.status === 'DEAD');
        if (deadJob) {
          throw new Error(`Backfill job ${deadJob.jobKey} permanently failed: ${deadJob.lastError}`);
        }
        if (currentJobs.length === jobs.length && currentJobs.every((job) => job.status === 'COMPLETED')) {
          break;
        }
        if (Date.now() >= deadline) {
          throw new Error('Timed out waiting for Google Sheets backfill jobs; pending jobs remain in MongoDB.');
        }
        await sleep(2000);
      }
    }
    console.log(`Completed ${jobs.length} Google Sheets reconciliation job(s).`);
    if (!considerationsSpreadsheetId) {
      console.log(
        'Skipped consideration sync: GOOGLE_SHEETS_CONSIDERATIONS_SPREADSHEET_ID is not configured.'
      );
    }
    if (!leavesSpreadsheetId) {
      console.log('Skipped leave sync: GOOGLE_SHEETS_LEAVES_SPREADSHEET_ID is not configured.');
    }
    console.log('Existing Sheet1 tabs were left unchanged as archives.');
  } finally {
    if (workerStarted) stopGoogleSheetsSyncWorker();
    await mongoose.disconnect();
  }
};

main().catch((error) => {
  console.error('[Google Sheets Backfill Error]:', error.message);
  process.exitCode = 1;
});
