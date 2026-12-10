import {
  runGoogleSheetsRequest,
  runQuotaAwareWrite,
} from './quotaAwareSheets.js';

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
  && left.every((value, index) => String(value ?? '') === String(right[index] ?? ''))
);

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
  }), 'spreadsheets.values.get');
  return response.data.values || [];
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
    const existingRows = await readWorksheetRows(client, spreadsheetId, title, headers);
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
    if (changedRanges.length > 0 || existingRows.length !== rows.length) {
      await formatWorksheet({
        client,
        spreadsheetId,
        sheetId,
        headers,
        rowCount: Math.max(rows.length, 1),
        titleRows,
        headerRows,
        resetStyles: existingRows.length === 0,
        freezeHeader,
        mergeTitleRows,
      });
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
      rowCount: 1,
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
      if (!worksheet.groupTitle) validateHeader(existingRows, headers);

      const lastColumn = columnName(headers.length);
      const quotedTitle = quoteTitle(worksheet.title);
      const existingRecordIndexes = new Map();
      existingRows.forEach((existingRow, index) => {
        const recordId = String(existingRow?.[0] || '');
        if (recordId && recordId !== headers[0] && !recordId.startsWith('SEMESTER ')) {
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

      if (sortRows && !worksheet.groupTitle && additions.length > 0) {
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
            rowCount: sortedRows.length + 1,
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
      let appendedTitles = 0;
      let appendedHeaders = 0;
      const appendedTitleRows = [];
      const appendedHeaderRows = [];
      if (additions.length > 0) {
        if (worksheet.groupTitle) {
          const grouped = new Map();
          for (const item of additions) {
            const title = item.groupTitle || worksheet.groupTitle;
            const groupItems = grouped.get(title) || [];
            groupItems.push(item.row);
            grouped.set(title, groupItems);
          }
          let lastGroupTitle = '';
          for (const existingRow of existingRows) {
            if (String(existingRow?.[0] || '').startsWith('SEMESTER ')) {
              lastGroupTitle = String(existingRow[0]);
            }
          }
          const orderedGroups = [...grouped.entries()];
          orderedGroups.sort(([leftTitle], [rightTitle]) => (
            Number(rightTitle === lastGroupTitle) - Number(leftTitle === lastGroupTitle)
          ));
          for (const [title, groupRows] of orderedGroups) {
            const addTitle = title !== lastGroupTitle || existingRows.length === 0;
            if (addTitle) {
              appendedTitleRows.push(existingRows.length + appendedRows.length);
              appendedHeaderRows.push(existingRows.length + appendedRows.length + 1);
              appendedRows.push([title], headers);
              appendedTitles += 1;
              appendedHeaders += 1;
            }
            appendedRows.push(...groupRows);
            lastGroupTitle = title;
          }
        } else {
          appendedRows = additions.map((item) => item.row);
        }

        await writeRequest(() => client.spreadsheets.values.append({
          spreadsheetId,
          range: `${quotedTitle}!A:${lastColumn}`,
          valueInputOption: 'RAW',
          insertDataOption: 'INSERT_ROWS',
          requestBody: { values: appendedRows },
        }), 'spreadsheets.values.append', { retryAmbiguous: false });
      }

      if (updates.length > 0 || additions.length > 0) {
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
        const requests = [{
          repeatCell: {
            range: {
              sheetId,
              startColumnIndex: 0,
              endColumnIndex: headers.length,
              startRowIndex: firstChangedRow,
              endRowIndex: Math.max(firstChangedRow + 1, lastChangedRow),
            },
            cell: { userEnteredFormat: { wrapStrategy: 'WRAP' } },
            fields: 'userEnteredFormat.wrapStrategy',
          },
        }, {
          autoResizeDimensions: {
            dimensions: {
              sheetId,
              dimension: 'ROWS',
              startIndex: firstChangedRow,
              endIndex: Math.max(firstChangedRow + 1, lastChangedRow),
            },
          },
        }, {
          autoResizeDimensions: {
            dimensions: {
              sheetId,
              dimension: 'COLUMNS',
              startIndex: 0,
              endIndex: headers.length,
            },
          },
        }];

        if (worksheet.groupTitle && additions.length > 0) {
          for (let groupIndex = 0; groupIndex < appendedTitles; groupIndex += 1) {
            const titleRow = appendedTitleRows[groupIndex];
            const headerRow = appendedHeaderRows[groupIndex];
            requests.push({
              mergeCells: {
                range: {
                  sheetId,
                  startRowIndex: titleRow,
                  endRowIndex: titleRow + 1,
                  startColumnIndex: 0,
                  endColumnIndex: headers.length,
                },
                mergeType: 'MERGE_ALL',
              },
            }, {
              repeatCell: {
                range: {
                  sheetId,
                  startRowIndex: titleRow,
                  endRowIndex: titleRow + 1,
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
            }, {
              repeatCell: {
                range: {
                  sheetId,
                  startRowIndex: headerRow,
                  endRowIndex: headerRow + 1,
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
        }
        if (appendedHeaders > 0 && existingRows.length === 0) {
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
        }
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
