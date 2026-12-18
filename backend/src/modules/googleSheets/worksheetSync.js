import {
  runGoogleSheetsRequest,
  runQuotaAwareWrite,
} from './quotaAwareSheets.js';
import { ALL_SECTIONS_TAB_TITLE, buildGroupedDateSheetRows, getSemesterGroupTitle, orderWorksheetTabs } from './sheets.utils.js';

const locks = new Map();
const worksheetCache = new Map();
const WORKSHEET_CACHE_MS = 60 * 1000;

const readRequest = (operation, name) => runGoogleSheetsRequest(operation, name);
const writeRequest = (operation, name, options) => runQuotaAwareWrite(operation, name, options);

const columnName = (columnNumber) => {
  let number = columnNumber;
  let result = '';
  while (number > 0) {
    const remainder = (number - 1) % 26;
    result = String.fromCharCode(65 + remainder) + result;
    number = Math.floor((number - 1) / 26);
  }
  return result;
};

const quoteTitle = (title) => `'${String(title).replace(/'/g, "''")}'`;
const rowValuesEqual = (left = [], right = []) => (
  left.length === right.length
  && left.every((value, index) => (
    typeof value === 'number'
    && typeof right[index] === 'number'
      ? Math.abs(value - right[index]) < 1e-9
      : String(value ?? '') === String(right[index] ?? '')
  ))
);

const TITLE_ROW_FORMAT = {
  backgroundColor: { red: 0.1, green: 0.29, blue: 0.47 },
  wrapStrategy: 'CLIP',
  horizontalAlignment: 'CENTER',
  textFormat: {
    foregroundColor: { red: 1, green: 1, blue: 1 },
    bold: true,
    fontSize: 16,
  },
  verticalAlignment: 'MIDDLE',
};

const HEADER_ROW_FORMAT = {
  backgroundColor: { red: 0.84, green: 0.9, blue: 0.96 },
  textFormat: {
    foregroundColor: { red: 0.08, green: 0.16, blue: 0.25 },
    bold: true,
    fontSize: 10,
  },
  verticalAlignment: 'MIDDLE',
};

const rowFormatRequest = (sheetId, rowIndex, columnCount, format, fields) => ({
  repeatCell: {
    range: {
      sheetId,
      startRowIndex: rowIndex,
      endRowIndex: rowIndex + 1,
      startColumnIndex: 0,
      endColumnIndex: columnCount,
    },
    cell: { userEnteredFormat: format },
    fields,
  },
});

const dateColumnFormatRequests = (sheetId, headers) => headers.flatMap((header, index) => (
  /date/i.test(header)
    ? [{
        repeatCell: {
          range: {
            sheetId,
            startColumnIndex: index,
            endColumnIndex: index + 1,
          },
          cell: {
            userEnteredFormat: {
              numberFormat: { type: 'DATE', pattern: 'dd-mm-yyyy' },
            },
          },
          fields: 'userEnteredFormat.numberFormat',
        },
      }]
    : []
));

const MIN_COLUMN_PIXEL_WIDTH = 95;
const MAX_COLUMN_PIXEL_WIDTH = 380;

const computeColumnPixelWidths = (headers, rows = [], titleRows = []) => {
  const titleRowSet = new Set(titleRows);
  return headers.map((header, colIndex) => {
    const isDateCol = /date/i.test(String(header || ''));
    const headerLen = String(header ?? '').length;
    let maxPx = Math.ceil(headerLen * 9.5 + 32);

    rows.forEach((row, rowIndex) => {
      if (titleRowSet.has(rowIndex) || rowValuesEqual(row, headers)) return;
      const cell = row?.[colIndex];
      if (cell === undefined || cell === null || cell === '') return;
      let textLen = 0;
      if (isDateCol && typeof cell === 'number' && Number.isFinite(cell)) {
        textLen = 10; // DD-MM-YYYY
      } else {
        const lines = String(cell).split(/\r?\n/);
        textLen = Math.max(...lines.map((line) => line.length));
      }
      const cellPx = Math.ceil(textLen * 8.6 + 28);
      if (cellPx > maxPx) maxPx = cellPx;
    });

    return Math.min(MAX_COLUMN_PIXEL_WIDTH, Math.max(MIN_COLUMN_PIXEL_WIDTH, maxPx));
  });
};

const columnWidthRequests = ({ sheetId, headers, rows = [], titleRows = [] }) => (
  computeColumnPixelWidths(headers, rows, titleRows).map((pixelSize, colIndex) => ({
    updateDimensionProperties: {
      range: {
        sheetId,
        dimension: 'COLUMNS',
        startIndex: colIndex,
        endIndex: colIndex + 1,
      },
      properties: { pixelSize },
      fields: 'pixelSize',
    },
  }))
);

const isGroupTitleRow = (row, headers) => {
  const firstCell = String(row?.[0] || '').trim();
  if (!firstCell || rowValuesEqual(row, headers)) return false;
  return (
    firstCell.startsWith('SEMESTER ')
    || firstCell === 'STAFF'
    || (row.length === 1 && firstCell !== headers[0])
  );
};

const ensureWorksheet = async (client, spreadsheetId, title, index) => {
  const cacheKey = `${spreadsheetId}:${title}`;
  const cached = worksheetCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.sheet;

  const getSheets = async () => {
    const response = await readRequest(() => client.spreadsheets.get({
      spreadsheetId,
      fields: 'sheets.properties(sheetId,title)',
    }), 'spreadsheets.get');
    return response.data.sheets || [];
  };

  let sheet = (await getSheets()).find((item) => item.properties?.title === title);
  if (sheet) {
    worksheetCache.set(cacheKey, { sheet, expiresAt: Date.now() + WORKSHEET_CACHE_MS });
    return sheet;
  }

  try {
    await writeRequest(() => client.spreadsheets.batchUpdate({
      spreadsheetId,
      requestBody: {
        requests: [{
          addSheet: {
            properties: {
              title,
              ...(index === undefined ? {} : { index }),
            },
          },
        }],
      },
    }), 'spreadsheets.batchUpdate addSheet');
  } catch (error) {
    sheet = (await getSheets()).find((item) => item.properties?.title === title);
    if (!sheet) throw error;
    worksheetCache.set(cacheKey, { sheet, expiresAt: Date.now() + WORKSHEET_CACHE_MS });
    return sheet;
  }

  sheet = (await getSheets()).find((item) => item.properties?.title === title);
  if (!sheet) throw new Error(`Google Sheets did not create the worksheet "${title}".`);
  worksheetCache.set(cacheKey, { sheet, expiresAt: Date.now() + WORKSHEET_CACHE_MS });
  return sheet;
};

const validateHeader = (existingRows, headers) => {
  if (existingRows.length === 0) return;
  const firstRow = existingRows[0] || [];
  const headerRow = isGroupTitleRow(firstRow, headers) && existingRows[1]
    ? existingRows[1]
    : firstRow;
  if (headers.some((header, index) => headerRow[index] !== header)) {
    throw new Error(`Worksheet header does not match the expected format: "${headers[0]}".`);
  }
};

const formatWorksheet = async ({
  client,
  spreadsheetId,
  sheetId,
  headers,
  rows = [],
  rowCount,
  titleRows = [],
  headerRows = [],
  resetStyles = false,
  freezeHeader = false,
  mergeTitleRows = false,
}) => {
  const requests = [];
  if (mergeTitleRows) {
    requests.push({
      unmergeCells: {
        range: {
          sheetId,
          startRowIndex: 0,
          endRowIndex: 1000,
          startColumnIndex: 0,
          endColumnIndex: headers.length,
        },
      },
    });
  }
  requests.push(...dateColumnFormatRequests(sheetId, headers));
  requests.push({
    repeatCell: {
      range: {
        sheetId,
        startColumnIndex: 0,
        endColumnIndex: headers.length,
      },
      cell: {
        userEnteredFormat: {
          wrapStrategy: 'WRAP',
          ...(resetStyles ? {
            backgroundColor: { red: 1, green: 1, blue: 1 },
            textFormat: {
              foregroundColor: { red: 0, green: 0, blue: 0 },
              bold: false,
              fontSize: 10,
            },
          } : {}),
        },
      },
      fields: resetStyles
        ? 'userEnteredFormat(wrapStrategy,backgroundColor,textFormat)'
        : 'userEnteredFormat.wrapStrategy',
    },
  });

  for (const rowIndex of titleRows) {
    if (mergeTitleRows) {
      requests.push({
        mergeCells: {
          range: {
            sheetId,
            startRowIndex: rowIndex,
            endRowIndex: rowIndex + 1,
            startColumnIndex: 0,
            endColumnIndex: headers.length,
          },
          mergeType: 'MERGE_ALL',
        },
      });
    }
    requests.push(rowFormatRequest(
      sheetId,
      rowIndex,
      headers.length,
      TITLE_ROW_FORMAT,
      'userEnteredFormat(backgroundColor,wrapStrategy,horizontalAlignment,textFormat,verticalAlignment)'
    ));
  }

  for (const rowIndex of headerRows) {
    requests.push(rowFormatRequest(
      sheetId,
      rowIndex,
      headers.length,
      HEADER_ROW_FORMAT,
      'userEnteredFormat(backgroundColor,textFormat,verticalAlignment)'
    ));
  }

  requests.push(...columnWidthRequests({
    sheetId,
    headers,
    rows: rows.length > 0 ? rows : [headers],
    titleRows,
  }));

  requests.push({
    autoResizeDimensions: {
      dimensions: {
        sheetId,
        dimension: 'ROWS',
        startIndex: 0,
        endIndex: rowCount,
      },
    },
  });
  if (freezeHeader) {
    requests.push({
      updateSheetProperties: {
        properties: { sheetId, gridProperties: { frozenRowCount: 1 } },
        fields: 'gridProperties.frozenRowCount',
      },
    });
  } else if (resetStyles) {
    requests.push({
      updateSheetProperties: {
        properties: { sheetId, gridProperties: { frozenRowCount: 0 } },
        fields: 'gridProperties.frozenRowCount',
      },
    });
  }

  await writeRequest(() => client.spreadsheets.batchUpdate({
    spreadsheetId,
    requestBody: { requests },
  }), 'spreadsheets.batchUpdate formatWorksheet');
};

const readWorksheetRows = async (client, spreadsheetId, title, headers) => {
  const lastColumn = columnName(headers.length);
  const response = await readRequest(() => client.spreadsheets.values.get({
    spreadsheetId,
    range: `${quoteTitle(title)}!A:${lastColumn}`,
    valueRenderOption: 'UNFORMATTED_VALUE',
  }), 'spreadsheets.values.get');
  return response.data.values || [];
};

const writeReplacedRows = async ({
  client,
  spreadsheetId,
  sheetId,
  title,
  headers,
  existingRows,
  rows,
  titleRows = [],
  headerRows = [],
  freezeHeader = false,
  mergeTitleRows = false,
  resetStyles = existingRows.length === 0,
  forceFormat = false,
}) => {
  const quotedTitle = quoteTitle(title);
  const changedRanges = [];
  const sharedLength = Math.min(existingRows.length, rows.length);
  let rangeStart = null;
  let rangeValues = [];

  for (let index = 0; index < sharedLength; index += 1) {
    if (rowValuesEqual(existingRows[index], rows[index])) {
      if (rangeStart !== null) {
        changedRanges.push({
          range: `${quotedTitle}!A${rangeStart + 1}:${
            columnName(headers.length)
          }${rangeStart + rangeValues.length}`,
          values: rangeValues,
        });
        rangeStart = null;
        rangeValues = [];
      }
    } else {
      if (rangeStart === null) rangeStart = index;
      rangeValues.push(rows[index]);
    }
  }
  if (rangeStart !== null) {
    changedRanges.push({
      range: `${quotedTitle}!A${rangeStart + 1}:${columnName(headers.length)}${rangeStart + rangeValues.length}`,
      values: rangeValues,
    });
  }

  if (changedRanges.length > 0) {
    await writeRequest(() => client.spreadsheets.values.batchUpdate({
      spreadsheetId,
      requestBody: { valueInputOption: 'RAW', data: changedRanges },
    }), 'spreadsheets.values.batchUpdate');
  }
  if (rows.length > existingRows.length) {
    await writeRequest(() => client.spreadsheets.values.append({
      spreadsheetId,
      range: `${quotedTitle}!A:${columnName(headers.length)}`,
      valueInputOption: 'RAW',
      insertDataOption: 'INSERT_ROWS',
      requestBody: { values: rows.slice(existingRows.length) },
    }), 'spreadsheets.values.append', { retryAmbiguous: false });
  } else if (existingRows.length > rows.length) {
    const clearRanges = [`${quotedTitle}!A${rows.length + 1}:${columnName(headers.length)}${existingRows.length}`];
    await writeRequest(() => client.spreadsheets.values.batchClear({
      spreadsheetId,
      requestBody: { ranges: clearRanges },
    }), 'spreadsheets.values.batchClear');
  }
  if (forceFormat || changedRanges.length > 0 || existingRows.length !== rows.length) {
    await formatWorksheet({
      client,
      spreadsheetId,
      sheetId,
      headers,
      rows,
      rowCount: Math.max(rows.length, 1),
      titleRows,
      headerRows,
      resetStyles,
      freezeHeader,
      mergeTitleRows,
    });
  }
};

export const replaceWorksheetContents = async ({
  client,
  spreadsheetId,
  title,
  headers,
  rows,
  titleRows = [],
  headerRows = [],
  index,
  freezeHeader = false,
  mergeTitleRows = false,
  forceFormat = false,
}) => {
  if (!spreadsheetId) {
    throw new Error('Google Sheets spreadsheet ID is not configured.');
  }

  const lockKey = `${spreadsheetId}:${title}`;
  const previous = locks.get(lockKey) || Promise.resolve();
  const operation = previous.catch(() => {}).then(async () => {
    const sheet = await ensureWorksheet(client, spreadsheetId, title, index);
    const sheetId = sheet.properties?.sheetId;
    if (sheetId === undefined) {
      throw new Error(`Google Sheets did not return an ID for worksheet "${title}".`);
    }

    const existingRows = await readWorksheetRows(client, spreadsheetId, title, headers);
    await writeReplacedRows({
      client,
      spreadsheetId,
      sheetId,
      title,
      headers,
      existingRows,
      rows,
      titleRows,
      headerRows,
      freezeHeader,
      mergeTitleRows,
      forceFormat,
    });
  });

  locks.set(lockKey, operation);
  try {
    await operation;
  } catch (error) {
    worksheetCache.delete(lockKey);
    throw error;
  } finally {
    if (locks.get(lockKey) === operation) locks.delete(lockKey);
  }
};

export const ensureWorksheetWithHeaders = async ({
  client,
  spreadsheetId,
  title,
  headers,
  index,
  existingSheet,
}) => {
  if (!spreadsheetId) {
    throw new Error('Google Sheets spreadsheet ID is not configured.');
  }
  const sheet = existingSheet || await ensureWorksheet(client, spreadsheetId, title, index);
  const sheetId = sheet.properties?.sheetId;
  if (sheetId === undefined) {
    throw new Error(`Google Sheets did not return an ID for worksheet "${title}".`);
  }

  const lastColumn = columnName(headers.length);
  const quotedTitle = quoteTitle(title);
  const response = await readRequest(() => client.spreadsheets.values.get({
    spreadsheetId,
    range: `${quotedTitle}!A:${lastColumn}`,
    valueRenderOption: 'UNFORMATTED_VALUE',
  }), 'spreadsheets.values.get');
  let existingRows = response.data.values || [];
  let createdHeader = false;

  if (existingRows.length === 0) {
    await writeRequest(() => client.spreadsheets.values.update({
      spreadsheetId,
      range: `${quotedTitle}!A1`,
      valueInputOption: 'RAW',
      requestBody: { values: [headers] },
    }), 'spreadsheets.values.update headers');
    existingRows = [headers];
    createdHeader = true;
    await formatWorksheet({
      client,
      spreadsheetId,
      sheetId,
      headers,
      rows: existingRows,
      rowCount: 1,
      headerRows: [0],
    });
  }
  validateHeader(existingRows, headers);
  return { existingRows, sheetId, createdHeader };
};

export const syncRowToWorksheet = async ({
  client,
  spreadsheetId,
  title,
  headers,
  row,
  sortRows,
  index,
}) => syncRowsToWorksheets({
  client,
  spreadsheetId,
  items: [{ row, worksheets: [{ title, index }] }],
  headers,
  sortRows,
});

export const syncRowToWorksheets = async ({ client, spreadsheetId, worksheets, ...rowOptions }) => {
  await syncRowsToWorksheets({
    client,
    spreadsheetId,
    items: [{ row: rowOptions.row, worksheets }],
    ...rowOptions,
  });
};

export const syncRowsToWorksheets = async ({
  client,
  spreadsheetId,
  items,
  headers,
  sortRows,
  sortGroupRows,
  forceFormat = false,
}) => {
  if (!spreadsheetId) throw new Error('Google Sheets spreadsheet ID is not configured.');

  const worksheetGroups = new Map();
  for (const item of items) {
    for (const worksheet of item.worksheets || []) {
      if (!worksheet?.title) continue;
      const group = worksheetGroups.get(worksheet.title) || {
        ...worksheet,
        items: [],
      };
      group.items.push(item);
      worksheetGroups.set(worksheet.title, group);
    }
  }

  for (const worksheet of worksheetGroups.values()) {
    const lockKey = `${spreadsheetId}:${worksheet.title}`;
    const previous = locks.get(lockKey) || Promise.resolve();
    const operation = previous.catch(() => {}).then(async () => {
      const sheet = await ensureWorksheet(client, spreadsheetId, worksheet.title, worksheet.index);
      const sheetId = sheet.properties?.sheetId;
      if (sheetId === undefined) {
        throw new Error(`Google Sheets did not return an ID for worksheet "${worksheet.title}".`);
      }
      const existingRows = worksheet.groupTitle
        ? await readWorksheetRows(client, spreadsheetId, worksheet.title, headers)
        : (await ensureWorksheetWithHeaders({
            client,
            spreadsheetId,
            title: worksheet.title,
            headers,
            index: worksheet.index,
            existingSheet: sheet,
          })).existingRows;

      if (worksheet.groupTitle) {
        const groupsMap = new Map();
        const semesterColIndex = headers.findIndex((header) => /^Semester$/i.test(String(header || '').trim()));
        let currentGroupTitle = worksheet.groupTitle;
        let seenGroupBanner = false;
        for (const row of existingRows) {
          if (!row || row.length === 0 || row.every((cell) => cell === '' || cell === null || cell === undefined)) {
            continue;
          }
          if (isGroupTitleRow(row, headers)) {
            seenGroupBanner = true;
            currentGroupTitle = String(row[0]).trim();
            if (!groupsMap.has(currentGroupTitle)) groupsMap.set(currentGroupTitle, new Map());
            continue;
          }
          if (rowValuesEqual(row, headers)) continue;
          const recordId = String(row[0] || '');
          if (!recordId) continue;
          const rowGroupTitle = !seenGroupBanner && semesterColIndex >= 0 && row[semesterColIndex]
            ? getSemesterGroupTitle(row[semesterColIndex])
            : currentGroupTitle;
          if (!groupsMap.has(rowGroupTitle)) groupsMap.set(rowGroupTitle, new Map());
          groupsMap.get(rowGroupTitle).set(recordId, row);
        }

        for (const item of worksheet.items) {
          const recordId = String(item.row?.[0] || '');
          if (!recordId) continue;
          for (const groupRecords of groupsMap.values()) {
            groupRecords.delete(recordId);
          }
          if (!item.remove) {
            const targetGroup = item.groupTitle || worksheet.groupTitle;
            if (!groupsMap.has(targetGroup)) groupsMap.set(targetGroup, new Map());
            groupsMap.get(targetGroup).set(recordId, item.row);
          }
        }

        const groups = [...groupsMap.entries()]
          .filter(([, groupRecords]) => groupRecords.size > 0)
          .map(([title, groupRecords]) => {
            const groupRows = [...groupRecords.values()];
            if (sortGroupRows) groupRows.sort(sortGroupRows);
            return { title, rows: groupRows };
          });
        const keepHeaderWhenEmpty = worksheet.title === ALL_SECTIONS_TAB_TITLE && groups.length === 0;
        const grouped = keepHeaderWhenEmpty
          ? { rows: [headers], titleRows: [], headerRows: [0] }
          : buildGroupedDateSheetRows(groups, headers);

        await writeReplacedRows({
          client,
          spreadsheetId,
          sheetId,
          title: worksheet.title,
          headers,
          existingRows,
          rows: grouped.rows,
          titleRows: grouped.titleRows,
          headerRows: grouped.headerRows,
          freezeHeader: keepHeaderWhenEmpty,
          mergeTitleRows: !keepHeaderWhenEmpty,
          resetStyles: true,
          forceFormat,
        });
        return;
      }

      validateHeader(existingRows, headers);

      const lastColumn = columnName(headers.length);
      const quotedTitle = quoteTitle(worksheet.title);
      const existingRecordIndexes = new Map();
      existingRows.forEach((existingRow, index) => {
        const recordId = String(existingRow?.[0] || '');
        if (recordId && recordId !== headers[0]) {
          existingRecordIndexes.set(recordId, index);
        }
      });

      const updates = [];
      const removals = [];
      const additions = [];
      for (const item of worksheet.items) {
        const recordId = String(item.row?.[0] || '');
        if (!recordId) continue;
        const rowIndex = existingRecordIndexes.get(recordId);
        if (item.remove) {
          if (rowIndex !== undefined) removals.push(rowIndex);
        } else if (rowIndex === undefined) {
          additions.push(item);
        } else if (!rowValuesEqual(existingRows[rowIndex], item.row)) {
          updates.push({
            range: `${quotedTitle}!A${rowIndex + 1}:${lastColumn}${rowIndex + 1}`,
            values: [item.row],
          });
        }
      }

      if (sortRows && additions.length > 0) {
        const rowsById = new Map();
        for (const row of existingRows.slice(1)) {
          if (row?.[0]) rowsById.set(String(row[0]), row);
        }
        for (const item of worksheet.items) {
          if (item.remove) rowsById.delete(String(item.row?.[0] || ''));
          else if (item.row?.[0]) rowsById.set(String(item.row[0]), item.row);
        }
        const sortedRows = [...rowsById.values()].sort(sortRows);
        const currentRows = existingRows.slice(1);
        const existingRowsKeepOrder = currentRows.every((row, index) => (
          rowValuesEqual(row, sortedRows[index])
        ));
        if (!existingRowsKeepOrder) {
          await writeRequest(() => client.spreadsheets.values.update({
            spreadsheetId,
            range: `${quotedTitle}!A2:${lastColumn}`,
            valueInputOption: 'RAW',
            requestBody: { values: sortedRows },
          }), 'spreadsheets.values.update sorted rows');
          if (currentRows.length > sortedRows.length) {
            await writeRequest(() => client.spreadsheets.values.batchClear({
              spreadsheetId,
              requestBody: {
                ranges: [`${quotedTitle}!A${sortedRows.length + 2}:${lastColumn}${currentRows.length + 1}`],
              },
            }), 'spreadsheets.values.batchClear removed rows');
          }
          await formatWorksheet({
            client,
            spreadsheetId,
            sheetId,
            headers,
            rows: [headers, ...sortedRows],
            rowCount: sortedRows.length + 1,
            headerRows: [0],
          });
          return;
        }
        additions.sort((left, right) => sortRows(left.row, right.row));
      }

      if (updates.length > 0) {
        await writeRequest(() => client.spreadsheets.values.batchUpdate({
          spreadsheetId,
          requestBody: { valueInputOption: 'RAW', data: updates },
        }), 'spreadsheets.values.batchUpdate');
      }
      if (removals.length > 0) {
        await writeRequest(() => client.spreadsheets.values.batchClear({
          spreadsheetId,
          requestBody: {
            ranges: removals.map((index) => `${quotedTitle}!A${index + 1}:${lastColumn}${index + 1}`),
          },
        }), 'spreadsheets.values.batchClear');
      }

      let appendedRows = [];
      if (additions.length > 0) {
        appendedRows = additions.map((item) => item.row);
        await writeRequest(() => client.spreadsheets.values.append({
          spreadsheetId,
          range: `${quotedTitle}!A:${lastColumn}`,
          valueInputOption: 'RAW',
          insertDataOption: 'INSERT_ROWS',
          requestBody: { values: appendedRows },
        }), 'spreadsheets.values.append', { retryAmbiguous: false });
      }

      if (forceFormat || updates.length > 0 || additions.length > 0 || removals.length > 0) {
        const finalRows = existingRows.map((row) => [...row]);
        for (const item of worksheet.items) {
          const recordId = String(item.row?.[0] || '');
          const rowIndex = existingRecordIndexes.get(recordId);
          if (rowIndex !== undefined) {
            finalRows[rowIndex] = item.remove ? [] : item.row;
          }
        }
        finalRows.push(...appendedRows);

        const changedRowIndexes = [
          ...updates.map((update) => Number(update.range.match(/A(\d+):/)?.[1]) - 1),
          ...additions.map((item, index) => existingRows.length + index),
        ].filter((index) => Number.isInteger(index) && index >= 0);
        const firstChangedRow = changedRowIndexes.length > 0
          ? Math.min(...changedRowIndexes)
          : 0;
        const lastChangedRow = additions.length > 0
          ? existingRows.length + appendedRows.length
          : Math.max(firstChangedRow + 1, ...changedRowIndexes.map((index) => index + 1));
        const requests = [
          ...dateColumnFormatRequests(sheetId, headers),
          ...columnWidthRequests({ sheetId, headers, rows: finalRows }),
          {
            repeatCell: {
              range: {
                sheetId,
                startColumnIndex: 0,
                endColumnIndex: headers.length,
              },
              cell: { userEnteredFormat: { wrapStrategy: 'WRAP' } },
              fields: 'userEnteredFormat.wrapStrategy',
            },
          },
          {
            autoResizeDimensions: {
              dimensions: {
                sheetId,
                dimension: 'ROWS',
                startIndex: firstChangedRow,
                endIndex: Math.max(firstChangedRow + 1, lastChangedRow),
              },
            },
          },
          rowFormatRequest(
            sheetId,
            0,
            headers.length,
            HEADER_ROW_FORMAT,
            'userEnteredFormat(backgroundColor,textFormat,verticalAlignment)'
          ),
        ];

        await writeRequest(() => client.spreadsheets.batchUpdate({
          spreadsheetId,
          requestBody: { requests },
        }), 'spreadsheets.batchUpdate formatRows');
      }
    });

    locks.set(lockKey, operation);
    try {
      await operation;
    } catch (error) {
      worksheetCache.delete(lockKey);
      throw error;
    } finally {
      if (locks.get(lockKey) === operation) locks.delete(lockKey);
    }
  }
};

export const reorderSpreadsheetTabs = async ({ client, spreadsheetId }) => {
  if (!spreadsheetId) return;
  const response = await readRequest(() => client.spreadsheets.get({
    spreadsheetId,
    fields: 'sheets.properties(sheetId,title,index)',
  }), 'spreadsheets.get reorder date tabs');
  const tabs = response.data.sheets || [];
  if (tabs.length < 2) return;

  const orderedTabs = orderWorksheetTabs(tabs);
  if (orderedTabs.every((sheet, index) => tabs[index]?.properties?.sheetId === sheet.properties?.sheetId)) {
    return;
  }

  await writeRequest(() => client.spreadsheets.batchUpdate({
    spreadsheetId,
    requestBody: {
      requests: orderedTabs.map((sheet, index) => ({
        updateSheetProperties: {
          properties: { sheetId: sheet.properties.sheetId, index },
          fields: 'index',
        },
      })),
    },
  }), 'spreadsheets.batchUpdate reorder date tabs');
};
