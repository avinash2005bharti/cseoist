import 'dotenv/config';
import mongoose from 'mongoose';
import { connectDB } from '../src/config/db.js';
import {
  considerationsSpreadsheetId,
  leavesSpreadsheetId,
} from '../src/config/googleSheets.js';
import { runConsiderationReconciliation } from '../src/modules/considerations/considerations.sheet.js';
import { runLeaveReconciliation } from '../src/modules/leaves/leaves.sheet.js';

const main = async () => {
  if (!considerationsSpreadsheetId && !leavesSpreadsheetId) {
    throw new Error(
      'Set at least one consideration or leave spreadsheet ID in backend/.env.'
    );
  }

  await connectDB();
  try {
    if (considerationsSpreadsheetId) {
      const count = await runConsiderationReconciliation({ forceFormat: true });
      console.log(`Reconciled and formatted ${count} consideration record(s).`);
    } else {
      console.log(
        'Skipped consideration sync: GOOGLE_SHEETS_CONSIDERATIONS_SPREADSHEET_ID is not configured.'
      );
    }

    if (leavesSpreadsheetId) {
      const count = await runLeaveReconciliation({ forceFormat: true });
      console.log(`Reconciled and formatted ${count} leave record(s).`);
    } else {
      console.log('Skipped leave sync: GOOGLE_SHEETS_LEAVES_SPREADSHEET_ID is not configured.');
    }

    console.log('Existing Sheet1 tabs were left unchanged as archives.');
  } finally {
    await mongoose.disconnect();
  }
};

main().catch((error) => {
  console.error('[Google Sheets Backfill Error]:', error.message);
  process.exitCode = 1;
});
