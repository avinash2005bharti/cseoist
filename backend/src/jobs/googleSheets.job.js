import cron from 'node-cron';
import { considerationsSpreadsheetId } from '../config/googleSheets.js';

let refreshTask = null;

export const runGoogleSheetsDailyRefresh = async () => {
  const { acquireDistributedLock, releaseDistributedLock } = await import('../utils/distributedLock.js');
  const lockKey = 'google_sheets_daily_refresh';
  const lockAcquired = await acquireDistributedLock(lockKey, 15 * 60 * 1000);
  if (!lockAcquired) {
    console.log('[Google Sheets] Another worker holds the daily refresh lock; skipping.');
    return;
  }

  try {
    const { syncAllConsiderationsToSheets } = await import(
      '../modules/considerations/considerations.sheet.js'
    );
    const synced = await syncAllConsiderationsToSheets();
    console.log(`[Google Sheets] Daily refresh completed for ${synced} approved requests.`);
  } catch (error) {
    console.error('[Google Sheets Sync Error] Daily refresh:', error.message);
  } finally {
    await releaseDistributedLock(lockKey);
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
