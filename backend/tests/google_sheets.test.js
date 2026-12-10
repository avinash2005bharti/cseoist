import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ALL_SECTIONS_TAB_TITLE,
  compareRowsByDate,
  buildGroupedDateSheetRows,
  getClassTabTitle,
  getInclusiveDateKeys,
  getRequestWorksheets,
  getSectionLabel,
  formatPeriodList,
  isDateInRange,
  semesterToRoman,
} from '../src/modules/googleSheets/sheets.utils.js';
import {
  replaceWorksheetContents,
  syncRowsToWorksheets,
  syncRowToWorksheets,
} from '../src/modules/googleSheets/worksheetSync.js';
import { retryGoogleSheetsWrite } from '../src/modules/googleSheets/quotaAwareSheets.js';
import { CONSIDERATION_SHEET_HEADERS } from '../src/modules/considerations/considerations.sheet.js';

const makeFakeSheets = () => {
  const tabs = [];
  const data = new Map();
  const updates = [];
  const formattingRequests = [];
  const titleFromRange = (range) => range.match(/^'((?:[^']|'')+)'!/)?.[1].replace(/''/g, "'") || '';

  const client = {
    spreadsheets: {
      get: async () => ({ data: { sheets: [...tabs] } }),
      batchUpdate: async ({ requestBody }) => {
        for (const request of requestBody.requests) {
          if (request.addSheet) {
            tabs.push({ properties: { ...request.addSheet.properties, sheetId: tabs.length + 1 } });
          } else {
            formattingRequests.push(request);
          }
        }
      },
      values: {
        get: async ({ range }) => ({ data: { values: data.get(titleFromRange(range)) || [] } }),
        update: async ({ range, requestBody }) => {
          const title = titleFromRange(range);
          updates.push({ title, range, values: requestBody.values });
          if (range.endsWith('!A1')) {
            data.set(title, requestBody.values);
          } else {
            const existing = data.get(title) || [];
            data.set(title, [existing[0], ...requestBody.values]);
          }
        },
        batchUpdate: async ({ requestBody }) => {
          for (const update of requestBody.data) {
            const match = update.range.match(/!A(\d+):[A-Z]+(\d+)$/);
            const startRow = Number(match?.[1]) - 1;
            const title = titleFromRange(update.range);
            const existing = data.get(title) || [];
            update.values.forEach((row, index) => {
              existing[startRow + index] = row;
            });
            data.set(title, existing);
            updates.push({ title, range: update.range, values: update.values });
          }
        },
        append: async ({ range, requestBody }) => {
          const title = titleFromRange(range);
          const existing = data.get(title) || [];
          data.set(title, [...existing, ...requestBody.values]);
          updates.push({ title, range, values: requestBody.values });
        },
        clear: async ({ range }) => {
          const title = titleFromRange(range);
          const existing = data.get(title) || [];
          data.set(title, range.endsWith('!A:Z')
            ? []
            : (existing.length ? [existing[0]] : []));
        },
        batchClear: async ({ requestBody }) => {
          for (const range of requestBody.ranges) {
            const title = titleFromRange(range);
            const existing = data.get(title) || [];
            const match = range.match(/!A(\d+):[A-Z]+(\d+)$/);
            const startRow = Number(match?.[1]) - 1;
            const endRow = Number(match?.[2]) - 1;
            for (let index = startRow; index <= endRow; index += 1) existing[index] = [];
            data.set(title, existing);
          }
        },
      },
    },
  };

  return { client, data, tabs, updates, formattingRequests };
};

test('maps semester and section snapshots to Roman numeral worksheet names', () => {
  assert.equal(semesterToRoman(5), 'V');
  assert.equal(semesterToRoman(8), 'VIII');
  assert.equal(getClassTabTitle({ semester: 5, sectionName: 'Section A', sectionCode: 'CSE-A-SEM5' }), 'V-A');
  assert.equal(getClassTabTitle({ semester: 8, sectionName: 'Section B', sectionCode: 'CSE-B-SEM8' }), 'VIII-B');
  assert.equal(getClassTabTitle({ semester: 9, sectionName: 'Section A' }), 'UNASSIGNED');
  assert.equal(getSectionLabel({ sectionName: 'Section A', sectionCode: 'CSE-A-SEM5' }), 'CSE-A');
  assert.deepEqual(getRequestWorksheets('V-A', ['2026-12-01']), [
    { title: ALL_SECTIONS_TAB_TITLE, index: 0 },
    { title: 'V-A', index: 1 },
    { title: '2026-12-01' },
  ]);
  assert.ok(CONSIDERATION_SHEET_HEADERS.includes('Section'));
  assert.ok(CONSIDERATION_SHEET_HEADERS.includes('Tutor Guardian (TG)'));
  assert.ok(CONSIDERATION_SHEET_HEADERS.includes('Periods Applied'));
  assert.equal(formatPeriodList(['P1', 'P2', 'P3']), 'P1, P2, P3');
  assert.equal(formatPeriodList([]), 'Not recorded');
});

test('expands inclusive event date ranges into ISO worksheet names', () => {
  assert.deepEqual(
    getInclusiveDateKeys('2026-12-30', '2027-01-01'),
    ['2026-12-30', '2026-12-31', '2027-01-01']
  );
  assert.throws(() => getInclusiveDateKeys('2026-02-31', '2026-03-01'), /Invalid Google Sheets date range/);
});

test('matches event dates inclusively and groups date-sheet rows by semester and section', () => {
  assert.equal(isDateInRange('2026-12-09', '2026-12-08', '2026-12-10'), true);
  assert.equal(isDateInRange('2026-12-11', '2026-12-08', '2026-12-10'), false);

  const headers = ['Request ID', 'Student Name'];
  const result = buildGroupedDateSheetRows([
    { semester: 5, sectionLabel: 'CSE-B', rows: [['b-request', 'B Student']] },
    { semester: 3, sectionLabel: 'CSE-A', rows: [['a-request', 'A Student']] },
  ], headers);

  assert.deepEqual(result.rows, [
    ['SEMESTER III - SECTION CSE-A'],
    headers,
    ['a-request', 'A Student'],
    ['SEMESTER V - SECTION CSE-B'],
    headers,
    ['b-request', 'B Student'],
  ]);
  assert.deepEqual(result.titleRows, [0, 3]);
  assert.deepEqual(result.headerRows, [1, 4]);
});

test('sorts sheet rows by application date and then event date', () => {
  const compare = compareRowsByDate([2, 3]);
  const rows = [
    ['later', '', '2026-12-09T10:00:00.000Z', '2026-12-10'],
    ['same-later-event', '', '2026-12-08T10:00:00.000Z', '2026-12-09'],
    ['same-earlier-event', '', '2026-12-08T10:00:00.000Z', '2026-12-08'],
  ];
  assert.deepEqual(rows.sort(compare).map((row) => row[0]), [
    'same-earlier-event',
    'same-later-event',
    'later',
  ]);
});

test('creates overview, class, and date tabs and upserts records in date order', async () => {
  const fake = makeFakeSheets();
  const headers = ['ID', 'Name', 'Application Date', 'Event Date', 'Reason / Description'];
  const sync = (row) => syncRowToWorksheets({
    client: fake.client,
    spreadsheetId: 'spreadsheet',
    worksheets: getRequestWorksheets('V-A', ['2026-12-04']),
    headers,
    row,
    sortRows: compareRowsByDate([2, 3]),
  });

  await sync(['request-2', 'Second', '2026-12-02T10:00:00.000Z', '2026-12-04', 'Long explanation']);
  await sync(['request-1', 'First', '2026-12-01T10:00:00.000Z', '2026-12-05', 'Another explanation']);
  await sync(['request-2', 'Second updated', '2026-12-02T10:00:00.000Z', '2026-12-04', 'Updated explanation']);

  assert.deepEqual(fake.tabs.map((tab) => tab.properties.title), [
    ALL_SECTIONS_TAB_TITLE,
    'V-A',
    '2026-12-04',
  ]);
  const expectedRows = [
    headers,
    ['request-1', 'First', '2026-12-01T10:00:00.000Z', '2026-12-05', 'Another explanation'],
    ['request-2', 'Second updated', '2026-12-02T10:00:00.000Z', '2026-12-04', 'Updated explanation'],
  ];
  for (const title of [ALL_SECTIONS_TAB_TITLE, 'V-A', '2026-12-04']) {
    assert.deepEqual(fake.data.get(title), expectedRows);
  }

  assert.ok(fake.formattingRequests.some((request) => (
    request.repeatCell?.cell.userEnteredFormat.wrapStrategy === 'WRAP'
  )));
  assert.ok(fake.formattingRequests.some((request) => (
    request.autoResizeDimensions?.dimensions.dimension === 'ROWS'
      && request.autoResizeDimensions.dimensions.endIndex === 3
  )));
  assert.ok(fake.formattingRequests.some((request) => (
    request.updateDimensionProperties?.properties.pixelSize === 320
  )));
});

test('batches multiple new rows and makes repeated upserts idempotent', async () => {
  const fake = makeFakeSheets();
  const headers = ['Request ID', 'Student Name'];
  const items = [
    { row: ['request-1', 'A Student'], worksheets: [{ title: 'All Sections', index: 0 }] },
    { row: ['request-2', 'B Student'], worksheets: [{ title: 'All Sections', index: 0 }] },
  ];
  const sync = () => syncRowsToWorksheets({
    client: fake.client,
    spreadsheetId: 'spreadsheet',
    items,
    headers,
  });

  await sync();
  const appendCount = fake.updates.filter((update) => update.range.endsWith('!A:B')).length;
  assert.equal(appendCount, 1);
  assert.deepEqual(fake.data.get('All Sections'), [
    headers,
    ['request-1', 'A Student'],
    ['request-2', 'B Student'],
  ]);

  await sync();
  assert.equal(
    fake.updates.filter((update) => update.range.endsWith('!A:B')).length,
    appendCount
  );
  assert.equal(fake.data.get('All Sections').length, 3);
});

test('appends grouped date rows in one request and auto-sizes wrapped rows', async () => {
  const fake = makeFakeSheets();
  const headers = ['Request ID', 'Reason / Description'];
  const groupTitle = 'SEMESTER V - SECTION CSE-A';
  await syncRowsToWorksheets({
    client: fake.client,
    spreadsheetId: 'spreadsheet',
    headers,
    items: [
      {
        row: ['request-1', 'A long reason that should wrap to multiple lines'],
        groupTitle,
        worksheets: [{ title: '2026-12-10', groupTitle }],
      },
      {
        row: ['request-2', 'Another long explanation'],
        groupTitle,
        worksheets: [{ title: '2026-12-10', groupTitle }],
      },
    ],
  });

  assert.deepEqual(fake.data.get('2026-12-10'), [
    [`${groupTitle}`],
    headers,
    ['request-1', 'A long reason that should wrap to multiple lines'],
    ['request-2', 'Another long explanation'],
  ]);
  assert.equal(fake.updates.filter((update) => update.range.endsWith('!A:B')).length, 1);
  assert.ok(fake.formattingRequests.some((request) => (
    request.repeatCell?.cell.userEnteredFormat.wrapStrategy === 'WRAP'
  )));
  assert.ok(fake.formattingRequests.some((request) => (
    request.autoResizeDimensions?.dimensions.dimension === 'ROWS'
  )));
});

test('retries HTTP 429 a bounded number of times and then succeeds', async () => {
  let attempts = 0;
  const delays = [];
  const result = await retryGoogleSheetsWrite(async () => {
    attempts += 1;
    if (attempts < 3) {
      const error = new Error('Rate limited');
      error.response = { status: 429, headers: { 'retry-after': '0' } };
      throw error;
    }
    return 'ok';
  }, 'values.append', async (delay) => delays.push(delay));

  assert.equal(result, 'ok');
  assert.equal(attempts, 3);
  assert.equal(delays.length, 2);
  assert.ok(delays.every((delay) => delay >= 0 && delay < 500));
});

test('does not retry HTTP 429 indefinitely', async () => {
  let attempts = 0;
  await assert.rejects(retryGoogleSheetsWrite(async () => {
    attempts += 1;
    const error = new Error('Rate limited');
    error.response = { status: 429, headers: { 'retry-after': '0' } };
    throw error;
  }, 'values.batchUpdate', async () => {}), /Rate limited/);
  assert.equal(attempts, 6);
});

test('replaces grouped date-sheet contents and formats semester headings', async () => {
  const fake = makeFakeSheets();
  const headers = [
    'ID',
    'Student Name',
    'Roll Number',
    'Application Type',
    'Start Date',
    'End Date',
    'Reason / Description',
  ];
  const grouped = buildGroupedDateSheetRows([
    {
      semester: 5,
      sectionLabel: 'CSE-B',
      rows: [['id-1', 'A Student', '0105CS241101', 'CULTURAL', '2026-12-09', '2026-12-09', 'Approved']],
    },
  ], headers);

  await replaceWorksheetContents({
    client: fake.client,
    spreadsheetId: 'spreadsheet',
    title: '2026-12-09',
    headers,
    ...grouped,
    mergeTitleRows: true,
  });

  assert.deepEqual(fake.data.get('2026-12-09'), [
    ['SEMESTER V - SECTION CSE-B'],
    headers,
    ['id-1', 'A Student', '0105CS241101', 'CULTURAL', '2026-12-09', '2026-12-09', 'Approved'],
  ]);
  assert.ok(fake.formattingRequests.some((request) => (
    request.repeatCell?.cell.userEnteredFormat.textFormat?.fontSize === 16
  )));
  assert.ok(fake.formattingRequests.some((request) => (
    request.repeatCell?.cell.userEnteredFormat.horizontalAlignment === 'CENTER'
  )));
  assert.ok(fake.formattingRequests.some((request) => (
    request.repeatCell?.cell.userEnteredFormat.backgroundColor?.red === 0.1
  )));
  assert.ok(fake.formattingRequests.some((request) => request.mergeCells?.mergeType === 'MERGE_ALL'));
  assert.ok(fake.formattingRequests.some((request) => request.unmergeCells));
  assert.ok(fake.formattingRequests.some((request) => (
    request.updateDimensionProperties?.range.startIndex === 1
      && request.updateDimensionProperties.properties.pixelSize === 180
  )));
  assert.ok(fake.formattingRequests.some((request) => (
    request.updateDimensionProperties?.range.startIndex === 2
      && request.updateDimensionProperties.properties.pixelSize === 220
  )));
  assert.ok(fake.formattingRequests.some((request) => (
    request.updateDimensionProperties?.range.startIndex === 3
      && request.updateDimensionProperties.properties.pixelSize === 190
  )));
  assert.ok(fake.formattingRequests.some((request) => (
    request.updateDimensionProperties?.range.startIndex === 4
      && request.updateDimensionProperties.properties.pixelSize === 160
  )));
  assert.ok(fake.formattingRequests.some((request) => (
    request.updateDimensionProperties?.range.startIndex === 5
      && request.updateDimensionProperties.properties.pixelSize === 160
  )));

  const writesBeforeNoopReconcile = fake.updates.length;
  const formatsBeforeNoopReconcile = fake.formattingRequests.length;
  await replaceWorksheetContents({
    client: fake.client,
    spreadsheetId: 'spreadsheet',
    title: '2026-12-09',
    headers,
    ...grouped,
    mergeTitleRows: true,
  });
  assert.equal(fake.updates.length, writesBeforeNoopReconcile);
  assert.equal(fake.formattingRequests.length, formatsBeforeNoopReconcile);
});
