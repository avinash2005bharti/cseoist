import { sheets, considerationsSpreadsheetId, leavesSpreadsheetId } from '../../config/googleSheets.js';
import { ALL_SECTIONS_TAB_TITLE } from './sheets.utils.js';
import { ensureWorksheetWithHeaders, reorderSpreadsheetTabs } from './worksheetSync.js';
import { CONSIDERATION_SHEET_HEADERS } from '../considerations/considerations.sheet.js';
import { LEAVE_SHEET_HEADERS } from '../leaves/leaves.sheet.js';

export const processEnsureClassTabsBatch = async (payloads) => {
  const classTabTitles = [...new Set(
    payloads.map((payload) => payload?.classTabTitle).filter(Boolean)
  )];
  const targets = [
    { spreadsheetId: considerationsSpreadsheetId, headers: CONSIDERATION_SHEET_HEADERS },
    { spreadsheetId: leavesSpreadsheetId, headers: LEAVE_SHEET_HEADERS },
  ].filter((target) => target.spreadsheetId);

  for (const target of targets) {
    for (const title of [ALL_SECTIONS_TAB_TITLE, ...classTabTitles]) {
      await ensureWorksheetWithHeaders({
        client: sheets,
        spreadsheetId: target.spreadsheetId,
        title,
        headers: target.headers,
        index: title === ALL_SECTIONS_TAB_TITLE ? 0 : 1,
      });
    }
    await reorderSpreadsheetTabs({
      client: sheets,
      spreadsheetId: target.spreadsheetId,
    });
  }
};
