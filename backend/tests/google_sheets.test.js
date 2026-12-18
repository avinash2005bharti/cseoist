import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { types } from 'node:util';
import { sheets } from '../src/config/googleSheets.js';
import SystemSetting from '../src/models/SystemSetting.js';
import {
  ALL_SECTIONS_TAB_TITLE,
  compareRowsByDate,
  compareRowsByDateDescending,
  compareRowsByRollNumber,
  buildGroupedDateSheetRows,
  getClassTabTitle,
  getInclusiveDateKeys,
  getRequestWorksheets,
  getSectionLabel,
  getSemesterGroupTitle,
  toSheetDateValue,
  formatPeriodList,
  isDateInRange,
  orderWorksheetTabs,
  sortDateTabTitlesDescending,
  semesterToRoman,
} from '../src/modules/googleSheets/sheets.utils.js';
import {
  ensureWorksheetWithHeaders,
  replaceWorksheetContents,
  syncRowsToWorksheets,
  syncRowToWorksheets,
} from '../src/modules/googleSheets/worksheetSync.js';
import {
  isRetryableGoogleSheetsError,
  retryGoogleSheetsWrite,
  runGoogleSheetsRequest,
  runQuotaAwareWrite,
} from '../src/modules/googleSheets/quotaAwareSheets.js';
import {
  CONSIDERATION_SHEET_HEADERS,
  reorderConsiderationDateTabs,
} from '../src/modules/considerations/considerations.sheet.js';

beforeEach((t) => {
  t.mock.method(SystemSetting.collection, 'findOneAndUpdate', async (_filter, pipeline) => {
    const [reservation] = pipeline[1].$set['value.requests'].$cond[1].$concatArrays[1];
    return {
      value: {
        key: 'google_sheets_write_quota',
        value: { requests: [reservation] },
      },
    };
  });
});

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
  assert.deepEqual(sortDateTabTitlesDescending(['2026-12-01', '2026-12-10', '2026-11-30']), [
    '2026-12-10',
    '2026-12-01',
    '2026-11-30',
  ]);
});

test('exports the reusable Google Sheets client without wrapping its resource objects', () => {
  assert.equal(types.isProxy(sheets), false);
  assert.equal(types.isProxy(sheets.spreadsheets), false);
  assert.equal(sheets.spreadsheets, Object.getOwnPropertyDescriptor(sheets, 'spreadsheets')?.value);
});

test('moves date tabs to newest-first order without changing non-date tab order', async (t) => {
  const updates = [];
  t.mock.method(sheets.spreadsheets, 'get', async () => ({
    data: {
      sheets: [
        { properties: { sheetId: 1, title: ALL_SECTIONS_TAB_TITLE } },
        { properties: { sheetId: 2, title: '2026-12-01' } },
        { properties: { sheetId: 3, title: 'V-B' } },
        { properties: { sheetId: 4, title: '2026-12-10' } },
        { properties: { sheetId: 5, title: 'Sheet1' } },
      ],
    },
  }));
  t.mock.method(sheets.spreadsheets, 'batchUpdate', async (parameters) => {
    updates.push(parameters.requestBody.requests);
    return { data: {} };
  });

  await reorderConsiderationDateTabs();

  assert.deepEqual(updates[0].map((request) => [
    request.updateSheetProperties.properties.sheetId,
    request.updateSheetProperties.properties.index,
  ]), [[1, 0], [3, 1], [5, 2], [4, 3], [2, 4]]);
});

test('expands inclusive event date ranges into ISO worksheet names', () => {
  assert.deepEqual(
    getInclusiveDateKeys('2026-12-30', '2027-01-01'),
    ['2026-12-30', '2026-12-31', '2027-01-01']
  );
  assert.throws(() => getInclusiveDateKeys('2026-02-31', '2026-03-01'), /Invalid Google Sheets date range/);
});

test('converts sheet dates to numeric values for dd-mm-yyyy display and chronological sorting', () => {
  const date = toSheetDateValue('2026-12-10');
  const timestamp = toSheetDateValue('2026-12-10T17:35:12.000Z');
  const expected = Date.UTC(2026, 11, 10) / 86_400_000 + 25_569;
  assert.equal(date, expected);
  assert.ok(Math.abs(
    timestamp - (expected + (17 * 3600 + 35 * 60 + 12) / 86_400)
  ) < 1e-8);

  const rows = [
    ['newer', timestamp],
    ['older', toSheetDateValue('2026-12-09T08:15:00.000Z')],
  ];
  assert.deepEqual(rows.sort(compareRowsByDate([1])).map((row) => row[0]), ['older', 'newer']);
});

test('matches event dates inclusively and groups date-sheet rows by semester only', () => {
  assert.equal(isDateInRange('2026-12-09', '2026-12-08', '2026-12-10'), true);
  assert.equal(isDateInRange('2026-12-11', '2026-12-08', '2026-12-10'), false);
  assert.equal(getSemesterGroupTitle(5), 'SEMESTER V');

  const headers = ['Request ID', 'Student Name', 'Roll Number', 'Section'];
  const result = buildGroupedDateSheetRows([
    { semester: 5, rows: [['b-request', 'B Student', '0105CS241092', 'CSE-B']] },
    { title: 'STAFF', rows: [['staff-leave', 'Dr. Faculty', '', '']] },
    { semester: 3, rows: [['a-request', 'A Student', '0105CS251010', 'CSE-A']] },
  ], headers);

  assert.deepEqual(result.rows, [
    ['SEMESTER III'],
    headers,
    ['a-request', 'A Student', '0105CS251010', 'CSE-A'],
    ['SEMESTER V'],
    headers,
    ['b-request', 'B Student', '0105CS241092', 'CSE-B'],
    ['STAFF'],
    headers,
    ['staff-leave', 'Dr. Faculty', '', ''],
  ]);
  assert.deepEqual(result.titleRows, [0, 3, 6]);
  assert.deepEqual(result.headerRows, [1, 4, 7]);
});

test('sorts rows ascending by roll number within grouped sheets', () => {
  const compare = compareRowsByRollNumber(2, [1]);
  const rows = [
    ['id-3', 'Manas', '0105CS241217'],
    ['id-1', 'Ashutosh', '0105CS241092'],
    ['id-2', 'Ayushman', '0105CS241114'],
    ['id-staff', 'Faculty', ''],
  ];
  assert.deepEqual(rows.sort(compare).map((row) => row[0]), [
    'id-1',
    'id-2',
    'id-3',
    'id-staff',
  ]);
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

test('sorts consideration rows newest-first for overview and section worksheets', () => {
  const rows = [
    ['older', '', '2026-12-08T10:00:00.000Z', '2026-12-09'],
    ['newer', '', '2026-12-09T10:00:00.000Z', '2026-12-10'],
  ];
  assert.deepEqual(rows.sort(compareRowsByDateDescending([2, 3])).map((row) => row[0]), [
    'newer',
    'older',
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
    request.repeatCell?.cell.userEnteredFormat.textFormat?.bold === true
      && request.repeatCell.cell.userEnteredFormat.backgroundColor?.red === 0.84
  )));
  assert.ok(fake.formattingRequests.some((request) => (
    request.repeatCell?.cell.userEnteredFormat.numberFormat?.pattern === 'dd-mm-yyyy'
  )));
  const colWidthUpdates = fake.formattingRequests.filter((request) => (
    request.updateDimensionProperties?.dimensions === undefined
      && request.updateDimensionProperties?.range?.dimension === 'COLUMNS'
  ));
  assert.equal(colWidthUpdates.length > 0, true);
  assert.ok(colWidthUpdates.every((request) => (
    request.updateDimensionProperties.properties.pixelSize >= 85
      && request.updateDimensionProperties.properties.pixelSize <= 360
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

  test('creates the missing V-B tab and appends the consideration there', async () => {
    const fake = makeFakeSheets();
    const headers = ['Request ID', 'Student Name'];
    await syncRowsToWorksheets({
      client: fake.client,
      spreadsheetId: 'spreadsheet-missing-vb',
      headers,
      items: [{
        row: ['request-vb', 'Student V'],
        worksheets: [
          { title: ALL_SECTIONS_TAB_TITLE, index: 0 },
          { title: getClassTabTitle({ semester: 5, sectionCode: 'CSE-B' }), index: 1 },
        ],
      }],
    });

    assert.ok(fake.tabs.some((tab) => tab.properties.title === 'V-B'));
    assert.deepEqual(fake.data.get('V-B'), [headers, ['request-vb', 'Student V']]);
  });

  test('serializes simultaneous upserts and updates approved rows before removing rejected records', async () => {
    const fake = makeFakeSheets();
    const headers = ['Request ID', 'Status'];
    const worksheets = [{ title: 'V-B', index: 1 }];
    const sync = (row, remove = false) => syncRowsToWorksheets({
      client: fake.client,
      spreadsheetId: 'spreadsheet-concurrent-upserts',
      headers,
      items: [{ row, remove, worksheets }],
    });

    await Promise.all([
      sync(['request-approval', 'Approved']),
      sync(['request-approval', 'Approved']),
    ]);
    assert.deepEqual(fake.data.get('V-B'), [headers, ['request-approval', 'Approved']]);

    await sync(['request-approval', 'Approved - updated']);
    assert.deepEqual(fake.data.get('V-B')[1], ['request-approval', 'Approved - updated']);

    await sync(['request-approval', 'Rejected'], true);
    assert.equal(fake.data.get('V-B').some((row) => row?.[0] === 'request-approval'), false);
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

test('appends grouped date rows sorted by semester and roll number and sets explicit column widths', async () => {
  const fake = makeFakeSheets();
  const headers = ['Request ID', 'Student Name', 'Roll Number', 'Reason / Description'];
  await syncRowsToWorksheets({
    client: fake.client,
    spreadsheetId: 'spreadsheet',
    headers,
    sortGroupRows: compareRowsByRollNumber(2, [1]),
    items: [
      {
        row: ['request-2', 'Manas', '0105CS241217', 'A long reason that should wrap to multiple lines in the sheet'],
        groupTitle: 'SEMESTER V',
        worksheets: [{ title: '2026-12-10', groupTitle: 'SEMESTER V' }],
      },
      {
        row: ['request-1', 'Ashutosh', '0105CS241092', 'Short reason'],
        groupTitle: 'SEMESTER V',
        worksheets: [{ title: '2026-12-10', groupTitle: 'SEMESTER V' }],
      },
    ],
  });

  assert.deepEqual(fake.data.get('2026-12-10'), [
    ['SEMESTER V'],
    headers,
    ['request-1', 'Ashutosh', '0105CS241092', 'Short reason'],
    ['request-2', 'Manas', '0105CS241217', 'A long reason that should wrap to multiple lines in the sheet'],
  ]);
  assert.equal(fake.updates.filter((update) => update.range.endsWith('!A:D')).length, 1);

  // Incremental insertion of an earlier semester and intermediate roll number preserves semester & roll-number order
  await syncRowsToWorksheets({
    client: fake.client,
    spreadsheetId: 'spreadsheet',
    headers,
    sortGroupRows: compareRowsByRollNumber(2, [1]),
    items: [
      {
        row: ['request-sem3', 'Junior', '0105CS251005', 'Hackathon'],
        groupTitle: 'SEMESTER III',
        worksheets: [{ title: '2026-12-10', groupTitle: 'SEMESTER III' }],
      },
      {
        row: ['request-3', 'Ayushman', '0105CS241114', 'Sports'],
        groupTitle: 'SEMESTER V',
        worksheets: [{ title: '2026-12-10', groupTitle: 'SEMESTER V' }],
      },
    ],
  });

  assert.deepEqual(fake.data.get('2026-12-10'), [
    ['SEMESTER III'],
    headers,
    ['request-sem3', 'Junior', '0105CS251005', 'Hackathon'],
    ['SEMESTER V'],
    headers,
    ['request-1', 'Ashutosh', '0105CS241092', 'Short reason'],
    ['request-3', 'Ayushman', '0105CS241114', 'Sports'],
    ['request-2', 'Manas', '0105CS241217', 'A long reason that should wrap to multiple lines in the sheet'],
  ]);
  assert.ok(fake.formattingRequests.some((request) => (
    request.repeatCell?.cell.userEnteredFormat.wrapStrategy === 'WRAP'
  )));
  assert.ok(fake.formattingRequests.some((request) => (
    request.autoResizeDimensions?.dimensions.dimension === 'ROWS'
  )));
  assert.ok(fake.formattingRequests.some((request) => (
    request.updateDimensionProperties?.range?.dimension === 'COLUMNS'
      && request.updateDimensionProperties.range.startIndex === 2
      && request.updateDimensionProperties.properties.pixelSize >= 120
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

test('retries transient server and network errors but fails permanent errors immediately', async () => {
  let attempts = 0;
  const result = await runGoogleSheetsRequest(async () => {
    attempts += 1;
    if (attempts === 1) {
      const error = new Error('Service unavailable');
      error.response = { status: 503 };
      throw error;
    }
    return 'read succeeded';
  }, 'spreadsheets.values.get', async () => {});

  assert.equal(result, 'read succeeded');
  assert.equal(attempts, 2);

  const networkError = new Error('Connection reset');
  networkError.code = 'ECONNRESET';
  assert.equal(isRetryableGoogleSheetsError(networkError), true);
  const fetchError = new TypeError('Fetch failed');
  fetchError.cause = networkError;
  assert.equal(isRetryableGoogleSheetsError(fetchError), true);
  const serverError = new Error('Internal server error');
  serverError.response = { status: 500 };
  assert.equal(isRetryableGoogleSheetsError(serverError), true);

  const invalidIdError = new Error('Requested entity was not found');
  invalidIdError.response = { status: 404 };
  assert.equal(isRetryableGoogleSheetsError(invalidIdError), false);

  attempts = 0;
  await assert.rejects(runGoogleSheetsRequest(async () => {
    attempts += 1;
    throw new TypeError("'get' on proxy: property 'spreadsheets' is read-only");
  }, 'spreadsheets.get', async () => {}), /on proxy/);
  assert.equal(attempts, 1);
});

test('does not blindly retry an ambiguous append after a network timeout', async () => {
  let attempts = 0;
  await assert.rejects(runQuotaAwareWrite(async () => {
    attempts += 1;
    const error = new Error('Connection reset after append');
    error.code = 'ECONNRESET';
    throw error;
  }, 'spreadsheets.values.append', { retryAmbiguous: false }), /Connection reset/);
  assert.equal(attempts, 1);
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
    ['SEMESTER V'],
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
    request.repeatCell?.cell.userEnteredFormat.textFormat?.bold === true
      && request.repeatCell.cell.userEnteredFormat.backgroundColor?.red === 0.84
  )));
  assert.ok(fake.formattingRequests.some((request) => (
    request.repeatCell?.cell.userEnteredFormat.numberFormat?.pattern === 'dd-mm-yyyy'
  )));
  assert.ok(fake.formattingRequests.some((request) => (
    request.updateDimensionProperties?.range?.dimension === 'COLUMNS'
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

test('sorts semester-section tabs ascending while leaving date-by tabs newest-first', async (t) => {
  const inputTitles = [
    ALL_SECTIONS_TAB_TITLE,
    'V-D',
    'VI-H',
    'VI-G',
    'VI-F',
    'VI-D',
    'VI-C',
    'VI-B',
    'VI-A',
    'VI-E',
    'V-A',
    'V-B',
    'V-C',
    'V-E',
    'VII-E',
    'V-F',
    'UNASSIGNED',
    'Sheet1',
    '2026-12-18',
  ];
  const sheetsList = inputTitles.map((title, idx) => ({ properties: { sheetId: idx + 1, title } }));

  assert.deepEqual(
    orderWorksheetTabs(sheetsList).map((s) => s.properties.title),
    [
      ALL_SECTIONS_TAB_TITLE,
      'V-A',
      'V-B',
      'V-C',
      'V-D',
      'V-E',
      'V-F',
      'VI-A',
      'VI-B',
      'VI-C',
      'VI-D',
      'VI-E',
      'VI-F',
      'VI-G',
      'VI-H',
      'VII-E',
      'UNASSIGNED',
      'Sheet1',
      '2026-12-18',
    ]
  );

  // Supports sections beyond H (e.g. Section I)
  assert.equal(getClassTabTitle({ semester: 5, sectionName: 'Section I', sectionCode: 'CSE-I-S5' }), 'V-I');

  // Reorders via Google Sheets API even when there is only 1 date tab
  const batchRequests = [];
  t.mock.method(sheets.spreadsheets, 'get', async () => ({ data: { sheets: sheetsList } }));
  t.mock.method(sheets.spreadsheets, 'batchUpdate', async (params) => {
    batchRequests.push(params.requestBody.requests);
    return { data: {} };
  });

  await reorderConsiderationDateTabs();

  assert.equal(batchRequests.length, 1);
  const reorderedTitles = batchRequests[0]
    .sort((a, b) => a.updateSheetProperties.properties.index - b.updateSheetProperties.properties.index)
    .map((req) => sheetsList.find((s) => s.properties.sheetId === req.updateSheetProperties.properties.sheetId).properties.title);
  assert.deepEqual(reorderedTitles.slice(0, 7), [
    ALL_SECTIONS_TAB_TITLE,
    'V-A',
    'V-B',
    'V-C',
    'V-D',
    'V-E',
    'V-F',
  ]);
  assert.equal(reorderedTitles.at(-1), '2026-12-18');
});

test('formats All Sections by semester banner and roll number ascending while preserving empty header row', async () => {
  const fake = makeFakeSheets();
  const headers = ['Request ID', 'Student Name', 'Roll Number', 'Section', 'Semester', 'Status'];

  await syncRowsToWorksheets({
    client: fake.client,
    spreadsheetId: 'spreadsheet-all-sections-grouped',
    headers,
    sortGroupRows: compareRowsByRollNumber(2, [1]),
    items: [
      {
        row: ['req-v-2', 'Rohan', '0105CS241200', 'CSE-B', 5, 'Approved'],
        groupTitle: 'SEMESTER V',
        worksheets: [{ title: ALL_SECTIONS_TAB_TITLE, index: 0, grouped: true, groupTitle: 'SEMESTER V' }],
      },
      {
        row: ['req-iii-1', 'Ananya', '0105CS251010', 'CSE-A', 3, 'Approved'],
        groupTitle: 'SEMESTER III',
        worksheets: [{ title: ALL_SECTIONS_TAB_TITLE, index: 0, grouped: true, groupTitle: 'SEMESTER III' }],
      },
      {
        row: ['req-v-1', 'Aarav', '0105CS241050', 'CSE-A', 5, 'Approved'],
        groupTitle: 'SEMESTER V',
        worksheets: [{ title: ALL_SECTIONS_TAB_TITLE, index: 0, grouped: true, groupTitle: 'SEMESTER V' }],
      },
    ],
  });

  assert.deepEqual(fake.data.get(ALL_SECTIONS_TAB_TITLE), [
    ['SEMESTER III'],
    headers,
    ['req-iii-1', 'Ananya', '0105CS251010', 'CSE-A', 3, 'Approved'],
    ['SEMESTER V'],
    headers,
    ['req-v-1', 'Aarav', '0105CS241050', 'CSE-A', 5, 'Approved'],
    ['req-v-2', 'Rohan', '0105CS241200', 'CSE-B', 5, 'Approved'],
  ]);

  // ensureWorksheetWithHeaders must accept grouped All Sections tabs where row 1 is SEMESTER ...
  const ensured = await ensureWorksheetWithHeaders({
    client: fake.client,
    spreadsheetId: 'spreadsheet-all-sections-grouped',
    title: ALL_SECTIONS_TAB_TITLE,
    headers,
    index: 0,
  });
  assert.equal(ensured.createdHeader, false);

  // Removing all rows from All Sections preserves the header row cleanly
  await syncRowsToWorksheets({
    client: fake.client,
    spreadsheetId: 'spreadsheet-all-sections-grouped',
    headers,
    sortGroupRows: compareRowsByRollNumber(2, [1]),
    items: [
      {
        row: ['req-v-2'],
        remove: true,
        worksheets: [{ title: ALL_SECTIONS_TAB_TITLE, index: 0, grouped: true, groupTitle: 'SEMESTER V' }],
      },
      {
        row: ['req-iii-1'],
        remove: true,
        worksheets: [{ title: ALL_SECTIONS_TAB_TITLE, index: 0, grouped: true, groupTitle: 'SEMESTER III' }],
      },
      {
        row: ['req-v-1'],
        remove: true,
        worksheets: [{ title: ALL_SECTIONS_TAB_TITLE, index: 0, grouped: true, groupTitle: 'SEMESTER V' }],
      },
    ],
  });

  assert.deepEqual(
    fake.data.get(ALL_SECTIONS_TAB_TITLE).filter((row) => row.length > 0),
    [headers]
  );
});
