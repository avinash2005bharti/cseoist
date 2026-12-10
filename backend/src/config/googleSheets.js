
import { google } from 'googleapis';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import env from './env.js';
import createSheetsProxy from '../modules/googleSheets/quotaAwareSheets.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Resolve the credentials path relative to the backend directory.
const backendRoot = path.resolve(__dirname, '../..');

const credentialsPath = path.resolve(
  backendRoot,
  env.GOOGLE_SERVICE_ACCOUNT_KEY_PATH
);

const authOptions = {
  scopes: ['https://www.googleapis.com/auth/spreadsheets'],
};

if (env.GOOGLE_SHEETS_AUTH_MODE === 'service-account') {
  authOptions.keyFile = credentialsPath;
}

const auth = new google.auth.GoogleAuth(authOptions);

const sheetsClient = google.sheets({
  version: 'v4',
  auth,
});
export const sheets = createSheetsProxy(sheetsClient);

export const considerationsSpreadsheetId =
  env.GOOGLE_SHEETS_CONSIDERATIONS_SPREADSHEET_ID ||
  env.GOOGLE_SHEETS_SPREADSHEET_ID;
export const leavesSpreadsheetId = env.GOOGLE_SHEETS_LEAVES_SPREADSHEET_ID;

// Keep the legacy export available to the Google Sheets diagnostic script.
export const spreadsheetId = considerationsSpreadsheetId;

export const sheetTabName = env.GOOGLE_SHEETS_TAB_NAME;

export const getSpreadsheetUrl = (id) => (
  id ? `https://docs.google.com/spreadsheets/d/${encodeURIComponent(id)}/edit` : null
);
