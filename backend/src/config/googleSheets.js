
import { google } from 'googleapis';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import env from './env.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Resolve the credentials path relative to the backend directory.
const backendRoot = path.resolve(__dirname, '../..');

const credentialsPath = path.resolve(
  backendRoot,
  env.GOOGLE_SERVICE_ACCOUNT_KEY_PATH
);

if (!env.GOOGLE_SHEETS_SPREADSHEET_ID) {
  throw new Error('GOOGLE_SHEETS_SPREADSHEET_ID is missing in backend/.env');
}

const auth = new google.auth.GoogleAuth({
  keyFile: credentialsPath,
  scopes: ['https://www.googleapis.com/auth/spreadsheets'],
});

export const sheets = google.sheets({
  version: 'v4',
  auth,
});

export const spreadsheetId = env.GOOGLE_SHEETS_SPREADSHEET_ID;

export const sheetTabName = env.GOOGLE_SHEETS_TAB_NAME;
