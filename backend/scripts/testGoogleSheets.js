
import {
  sheets,
  spreadsheetId,
  sheetTabName,
} from '../src/config/googleSheets.js';

async function testGoogleSheetsConnection() {
  console.log('1. Test script started');
  console.log('2. Spreadsheet ID:', spreadsheetId);
  console.log('3. Configured tab:', sheetTabName);

  try {
    console.log('\n4. Requesting spreadsheet metadata...');

    // This request automatically triggers authentication.
    const response = await sheets.spreadsheets.get({
      spreadsheetId,
      fields: 'spreadsheetId,properties.title,sheets.properties',
    });

    console.log('\nSUCCESS: Google Sheets connection established!');
    console.log('Spreadsheet:', response.data.properties.title);
    console.log('Spreadsheet ID:', response.data.spreadsheetId);

    console.log('\nAvailable tabs:');

    for (const sheet of response.data.sheets || []) {
      console.log(`- ${sheet.properties.title}`);
    }

    const tabExists = response.data.sheets?.some(
      (sheet) => sheet.properties.title === sheetTabName
    );

    if (!tabExists) {
      throw new Error(
        `Configured tab "${sheetTabName}" does not exist.`
      );
    }

    console.log(`\nSUCCESS: "${sheetTabName}" tab exists.`);
  } catch (error) {
    console.error('\nCONNECTION TEST FAILED');
    console.error('Error:', error.message);
    console.error('HTTP Status:', error.response?.status);
    console.error(
      'Google API details:',
      JSON.stringify(error.response?.data || {}, null, 2)
    );

    process.exitCode = 1;
  }
}

testGoogleSheetsConnection();

