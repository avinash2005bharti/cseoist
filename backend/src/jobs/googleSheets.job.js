import cron from 'node-cron';
import { considerationsSpreadsheetId } from '../config/googleSheets.js';
import { enqueueSheetsSync } from '../modules/googleSheets/syncService.js';

let refreshTask = null;

export const runGoogleSheetsDailyRefresh = async () => {
  try {
    await enqueueSheetsSync({
      operation: 'RECONCILE_CONSIDERATIONS',
      force: true,
    });
    console.log('[Google Sheets] Daily consideration reconciliation queued.');
  } catch (error) {
    console.error('[Google Sheets Sync Error] Could not queue daily refresh:', error.message);
  }
};

export const initGoogleSheetsRefreshJob = () => {
  if (!considerationsSpreadsheetId || refreshTask) return refreshTask;

  refreshTask = cron.schedule(
    '1 0 * * *',
    () => {
      void runGoogleSheetsDailyRefresh();
    },
    { timezone: 'Asia/Kolkata' }
  );
  console.log('Google Sheets daily section-tab refresh scheduled for 12:01 AM IST.');
  return refreshTask;
};

export const stopGoogleSheetsRefreshJob = () => {
  refreshTask?.stop();
  refreshTask = null;
};
