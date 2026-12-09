const locks = new Map();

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

const ensureWorksheet = async (client, spreadsheetId, title, index) => {
  const getSheets = async () => {
    const response = await client.spreadsheets.get({
      spreadsheetId,
      fields: 'sheets.properties(sheetId,title)',
    });
    return response.data.sheets || [];
  };

  let sheet = (await getSheets()).find((item) => item.properties?.title === title);
  if (sheet) return sheet;

  try {
    await client.spreadsheets.batchUpdate({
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
    });
  } catch (error) {
    sheet = (await getSheets()).find((item) => item.properties?.title === title);
    if (!sheet) throw error;
    return sheet;
  }

  sheet = (await getSheets()).find((item) => item.properties?.title === title);
  if (!sheet) throw new Error(`Google Sheets did not create the worksheet "${title}".`);
  return sheet;
};

const validateHeader = (existingRows, headers) => {
  if (existingRows.length === 0) return;
  const existingHeader = existingRows[0] || [];
  if (headers.some((header, index) => existingHeader[index] !== header)) {
    throw new Error(`Worksheet header does not match the expected format: "${headers[0]}".`);
  }
};

const formatWorksheet = async ({
  client,
  spreadsheetId,
  sheetId,
  headers,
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

  requests.push({
    autoResizeDimensions: {
      dimensions: {
        sheetId,
        dimension: 'COLUMNS',
        startIndex: 0,
        endIndex: headers.length,
      },
    },
  });

  [
    { header: 'Student Name', pixelSize: 180 },
    { header: 'Roll Number', pixelSize: 220 },
    { header: 'Application Type', pixelSize: 190 },
    { header: 'Start Date', pixelSize: 160 },
    { header: 'End Date', pixelSize: 160 },
  ].forEach(({ header, pixelSize }) => {
    const index = headers.indexOf(header);
    if (index >= 0) {
      requests.push({
        updateDimensionProperties: {
          range: {
            sheetId,
            dimension: 'COLUMNS',
            startIndex: index,
            endIndex: index + 1,
          },
          properties: { pixelSize },
          fields: 'pixelSize',
        },
      });
    }
  });

  headers.forEach((header, index) => {
    if (/(reason|description|remarks?)/i.test(header)) {
      requests.push({
        updateDimensionProperties: {
          range: {
            sheetId,
            dimension: 'COLUMNS',
            startIndex: index,
            endIndex: index + 1,
          },
          properties: { pixelSize: 320 },
          fields: 'pixelSize',
        },
      });
    }
  });

  for (const rowIndex of titleRows) {
    requests.push({
      repeatCell: {
        range: {
          sheetId,
          startRowIndex: rowIndex,
          endRowIndex: rowIndex + 1,
          startColumnIndex: 0,
          endColumnIndex: headers.length,
        },
        cell: {
          userEnteredFormat: {
            backgroundColor: { red: 0.1, green: 0.29, blue: 0.47 },
            wrapStrategy: 'CLIP',
            horizontalAlignment: 'CENTER',
            textFormat: {
              foregroundColor: { red: 1, green: 1, blue: 1 },
              bold: true,
              fontSize: 16,
            },
            verticalAlignment: 'MIDDLE',
          },
        },
        fields: 'userEnteredFormat(backgroundColor,wrapStrategy,horizontalAlignment,textFormat,verticalAlignment)',
      },
    });
  }

  for (const rowIndex of headerRows) {
    requests.push({
      repeatCell: {
        range: {
          sheetId,
          startRowIndex: rowIndex,
          endRowIndex: rowIndex + 1,
          startColumnIndex: 0,
          endColumnIndex: headers.length,
        },
        cell: {
          userEnteredFormat: {
            backgroundColor: { red: 0.84, green: 0.9, blue: 0.96 },
            textFormat: {
              foregroundColor: { red: 0.08, green: 0.16, blue: 0.25 },
              bold: true,
              fontSize: 10,
            },
            verticalAlignment: 'MIDDLE',
          },
        },
        fields: 'userEnteredFormat(backgroundColor,textFormat,verticalAlignment)',
      },
    });
  }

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
  }

  await client.spreadsheets.batchUpdate({
    spreadsheetId,
    requestBody: { requests },
  });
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

    const quotedTitle = quoteTitle(title);
    await client.spreadsheets.values.clear({
      spreadsheetId,
      range: `${quotedTitle}!A:Z`,
    });
    if (rows.length > 0) {
      await client.spreadsheets.values.update({
        spreadsheetId,
        range: `${quotedTitle}!A1`,
        valueInputOption: 'RAW',
        requestBody: { values: rows },
      });
    }
    await formatWorksheet({
      client,
      spreadsheetId,
      sheetId,
      headers,
      rowCount: Math.max(rows.length, 1),
      titleRows,
      headerRows,
      resetStyles: true,
      freezeHeader,
      mergeTitleRows,
    });
  });

  locks.set(lockKey, operation);
  try {
    await operation;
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
}) => {
  if (!spreadsheetId) {
    throw new Error('Google Sheets spreadsheet ID is not configured.');
  }
  const sheet = await ensureWorksheet(client, spreadsheetId, title, index);

  const lastColumn = columnName(headers.length);
  const quotedTitle = quoteTitle(title);
  const response = await client.spreadsheets.values.get({
    spreadsheetId,
    range: `${quotedTitle}!A:${lastColumn}`,
  });
  let existingRows = response.data.values || [];

  if (existingRows.length === 0) {
    await client.spreadsheets.values.update({
      spreadsheetId,
      range: `${quotedTitle}!A1`,
      valueInputOption: 'RAW',
      requestBody: { values: [headers] },
    });
    existingRows = [headers];
  }
  validateHeader(existingRows, headers);
  return { existingRows, sheetId: sheet.properties?.sheetId };
};

const upsertRows = (existingRows, headers, row) => {
  validateHeader(existingRows, headers);

  const rows = existingRows.slice(1).filter((existingRow) => existingRow[0] !== row[0]);
  rows.push(row);
  return rows;
};

export const syncRowToWorksheet = async ({
  client,
  spreadsheetId,
  title,
  headers,
  row,
  sortRows,
  index,
}) => {
  if (!spreadsheetId) {
    throw new Error('Google Sheets spreadsheet ID is not configured.');
  }

  const lockKey = `${spreadsheetId}:${title}`;
  const previous = locks.get(lockKey) || Promise.resolve();
  const operation = previous.catch(() => {}).then(async () => {
    const { existingRows, sheetId } = await ensureWorksheetWithHeaders({
      client,
      spreadsheetId,
      title,
      headers,
      index,
    });
    const lastColumn = columnName(headers.length);
    const quotedTitle = quoteTitle(title);

    const rows = upsertRows(existingRows, headers, row);
    rows.sort(sortRows);

    await client.spreadsheets.values.clear({
      spreadsheetId,
      range: `${quotedTitle}!A2:${lastColumn}`,
    });
    if (rows.length > 0) {
      await client.spreadsheets.values.update({
        spreadsheetId,
        range: `${quotedTitle}!A2`,
        valueInputOption: 'RAW',
        requestBody: { values: rows },
      });
    }
    await formatWorksheet({
      client,
      spreadsheetId,
      sheetId,
      headers,
      rowCount: rows.length + 1,
    });
  });

  locks.set(lockKey, operation);
  try {
    await operation;
  } finally {
    if (locks.get(lockKey) === operation) locks.delete(lockKey);
  }
};

export const syncRowToWorksheets = async ({ client, spreadsheetId, worksheets, ...rowOptions }) => {
  const seenTitles = new Set();
  for (const worksheet of worksheets) {
    if (!worksheet?.title || seenTitles.has(worksheet.title)) continue;
    seenTitles.add(worksheet.title);
    await syncRowToWorksheet({
      client,
      spreadsheetId,
      title: worksheet.title,
      index: worksheet.index,
      ...rowOptions,
    });
  }
};
