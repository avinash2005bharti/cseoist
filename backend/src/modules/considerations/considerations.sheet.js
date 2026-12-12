import ConsiderationRequest from '../../models/ConsiderationRequest.js';
import {
  sheets,
  considerationsSpreadsheetId,
} from '../../config/googleSheets.js';
import {
  ALL_SECTIONS_TAB_TITLE,
  buildGroupedDateSheetRows,
  getClassTabTitle,
  getInclusiveDateKeys,
  getSectionLabel,
  getSemesterGroupTitle,
  compareRowsByDateDescending,
  compareRowsByRollNumber,
  toSheetDateValue,
  formatPeriodList,
  isDateInRange,
  sortDateTabTitlesDescending,
} from '../googleSheets/sheets.utils.js';
import {
  runGoogleSheetsRequest,
  runQuotaAwareWrite,
} from '../googleSheets/quotaAwareSheets.js';
import {
  replaceWorksheetContents,
  syncRowsToWorksheets,
} from '../googleSheets/worksheetSync.js';
import { getTodayIST } from '../../utils/dates.js';
import { enqueueSheetsSync } from '../googleSheets/syncService.js';

export const CONSIDERATION_SHEET_HEADERS = [
  'Request ID',
  'Student Name',
  'Roll Number',
  'Section',
  'Semester',
  'Event Title',
  'Application Type',
  'Applied Date',
  'Start Date',
  'End Date',
  'Time [From - To]',
  'Periods Applied',
  'Approved Lectures / Period',
  'Status',
  'Reason / Description',
  'Tutor Guardian (TG)',
  'Approving Authority',
  'Decision Date',
];

const toSheetDateTime = (date) => (date ? toSheetDateValue(new Date(date)) : '');

const getDecisionLabel = (status) => {
  const labels = {
    PENDING: 'Pending',
    RECOMMENDED_BY_TG: 'Awaiting HOD',
    APPROVED_BY_HOD: 'Approved',
    REJECTED: 'Rejected',
    CANCELLED: 'Cancelled',
  };
  return labels[status] || status || '';
};

const getClassSnapshot = (request, student) => request.classSnapshot?.semester
  ? request.classSnapshot
  : {
      semester: student?.semester,
      sectionName: student?.section?.name || '',
      sectionCode: student?.section?.code || '',
    };

const getRequestRow = (request) => {
  const student = request.student;
  const classSnapshot = getClassSnapshot(request, student);

  return {
    classTabTitle: getClassTabTitle(classSnapshot),
    classSnapshot,
    sectionLabel: getSectionLabel(classSnapshot),
    row: [
      request._id.toString(),
      student?.user?.name || '',
      student?.rollNumber || '',
      getSectionLabel(classSnapshot),
      classSnapshot.semester ?? '',
      request.eventTitle || '',
      request.eventType || '',
      toSheetDateTime(request.createdAt),
      toSheetDateValue(request.startDate),
      toSheetDateValue(request.endDate),
      [request.timeFrom, request.timeTo].filter(Boolean).join(' - '),
      formatPeriodList(request.selectedPeriods),
      request.hodReview?.approvedPeriods ?? '',
      getDecisionLabel(request.status),
      request.hodReview?.remarks || request.description || '',
      request.tg?.user?.name || 'Not assigned',
      request.hodReview?.reviewedBy?.name || 'HOD',
      toSheetDateTime(request.hodReview?.reviewedAt || request.tgReview?.reviewedAt),
    ],
  };
};

let sheetSyncQueue = Promise.resolve();

const withSheetSyncLock = (work) => {
  const operation = sheetSyncQueue.catch(() => {}).then(work);
  sheetSyncQueue = operation.catch(() => {});
  return operation;
};

const isSectionTab = (title) => (
  title === 'UNASSIGNED' || /^(I|II|III|IV|V|VI|VII|VIII)-[A-H]$/.test(title)
);

const getDateGroupTitle = (requestData) => (
  getSemesterGroupTitle(requestData.classSnapshot?.semester)
);

const sortDateRowsByRollNumber = compareRowsByRollNumber(2, [1]);

export const reorderConsiderationDateTabs = async () => {
  const response = await runGoogleSheetsRequest(() => sheets.spreadsheets.get({
    spreadsheetId: considerationsSpreadsheetId,
    fields: 'sheets.properties(sheetId,title,index)',
  }), 'spreadsheets.get reorder date tabs');
  const tabs = response.data.sheets || [];
  const dateTabs = tabs.filter((sheet) => /^\d{4}-\d{2}-\d{2}$/.test(sheet.properties?.title || ''));
  if (dateTabs.length < 2) return;

  const dateTitles = new Set(dateTabs.map((sheet) => sheet.properties.title));
  const nonDateTabs = tabs.filter((sheet) => !dateTitles.has(sheet.properties?.title));
  const orderedTabs = [
    ...nonDateTabs,
    ...sortDateTabTitlesDescending([...dateTitles]).map((title) => (
      dateTabs.find((sheet) => sheet.properties.title === title)
    )),
  ];
  if (orderedTabs.every((sheet, index) => tabs[index]?.properties?.sheetId === sheet.properties?.sheetId)) {
    return;
  }

  await runQuotaAwareWrite(() => sheets.spreadsheets.batchUpdate({
    spreadsheetId: considerationsSpreadsheetId,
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

const syncApprovedConsiderations = ({ forceFormat = false } = {}) => withSheetSyncLock(async () => {
  if (!considerationsSpreadsheetId) {
    throw new Error(
      'Set GOOGLE_SHEETS_CONSIDERATIONS_SPREADSHEET_ID or the legacy GOOGLE_SHEETS_SPREADSHEET_ID in backend/.env.'
    );
  }

  const requests = await ConsiderationRequest.find({ status: 'APPROVED_BY_HOD' })
    .sort({ createdAt: 1 })
    .populate({
      path: 'student',
      populate: [
        { path: 'user', select: 'name' },
        { path: 'section', select: 'name code semester' },
      ],
    })
    .populate({ path: 'tg', populate: { path: 'user', select: 'name' } })
    .populate('tgReview.reviewedBy', 'name')
    .populate('hodReview.reviewedBy', 'name')
    .allowDiskUse(true);

  const sheetMetadata = await runGoogleSheetsRequest(() => sheets.spreadsheets.get({
    spreadsheetId: considerationsSpreadsheetId,
    fields: 'sheets.properties(sheetId,title)',
  }), 'spreadsheets.get reconciliation');
  const existingTitles = (sheetMetadata.data.sheets || [])
    .map((sheet) => sheet.properties?.title)
    .filter(Boolean);
  const today = getTodayIST();
  const sectionRows = new Map();
  const dateGroups = new Map();

  for (const request of requests) {
    const requestData = getRequestRow(request);
    const eventDates = getInclusiveDateKeys(request.startDate, request.endDate);

    if (isDateInRange(today, request.startDate, request.endDate)) {
      const currentRows = sectionRows.get(requestData.classTabTitle) || [];
      currentRows.push(requestData.row);
      sectionRows.set(requestData.classTabTitle, currentRows);
    }

    for (const date of eventDates) {
      const groups = dateGroups.get(date) || new Map();
      const groupTitle = getDateGroupTitle(requestData);
      const group = groups.get(groupTitle) || {
        title: groupTitle,
        semester: requestData.classSnapshot.semester,
        rows: [],
      };
      group.rows.push(requestData.row);
      groups.set(groupTitle, group);
      dateGroups.set(date, groups);
    }
  }

  const sortRows = compareRowsByDateDescending([7, 8]);
  for (const rows of sectionRows.values()) rows.sort(sortRows);
  const currentOverviewRows = [...sectionRows.values()].flat().sort(sortRows);
  const sectionTitles = new Set([
    ...existingTitles.filter(isSectionTab),
    ...sectionRows.keys(),
  ]);
  const dateTitles = new Set([
    ...existingTitles.filter((title) => /^\d{4}-\d{2}-\d{2}$/.test(title)),
    ...dateGroups.keys(),
  ]);

  await replaceWorksheetContents({
    client: sheets,
    spreadsheetId: considerationsSpreadsheetId,
    title: ALL_SECTIONS_TAB_TITLE,
    headers: CONSIDERATION_SHEET_HEADERS,
    rows: [CONSIDERATION_SHEET_HEADERS, ...currentOverviewRows],
    headerRows: [0],
    index: 0,
    freezeHeader: true,
    forceFormat,
  });

  for (const title of sectionTitles) {
    await replaceWorksheetContents({
      client: sheets,
      spreadsheetId: considerationsSpreadsheetId,
      title,
      headers: CONSIDERATION_SHEET_HEADERS,
      rows: [
        CONSIDERATION_SHEET_HEADERS,
        ...(sectionRows.get(title) || []),
      ],
      headerRows: [0],
      index: 1,
      freezeHeader: true,
      forceFormat,
    });
  }

  for (const title of sortDateTabTitlesDescending([...dateTitles])) {
    const groups = [...(dateGroups.get(title)?.values() || [])]
      .map((group) => ({ ...group, rows: group.rows.sort(sortDateRowsByRollNumber) }));
    const groupedRows = buildGroupedDateSheetRows(groups, CONSIDERATION_SHEET_HEADERS);
    await replaceWorksheetContents({
      client: sheets,
      spreadsheetId: considerationsSpreadsheetId,
      title,
      headers: CONSIDERATION_SHEET_HEADERS,
      rows: groupedRows.rows,
      titleRows: groupedRows.titleRows,
      headerRows: groupedRows.headerRows,
      mergeTitleRows: true,
      forceFormat,
    });
  }

  await reorderConsiderationDateTabs();
  return requests.length;
});

const populateRequests = (query) => query
  .populate({
    path: 'student',
    populate: [
      { path: 'user', select: 'name' },
      { path: 'section', select: 'name code semester' },
    ],
  })
  .populate({ path: 'tg', populate: { path: 'user', select: 'name' } })
  .populate('tgReview.reviewedBy', 'name')
  .populate('hodReview.reviewedBy', 'name');

export const processConsiderationSyncBatch = async (requestIds) => {
  if (!considerationsSpreadsheetId) {
    throw new Error('Google Sheets considerations spreadsheet ID is not configured.');
  }
  if (requestIds.length === 0) return;

  const initialRequests = await populateRequests(
    ConsiderationRequest.find({ _id: { $in: requestIds } })
  );
  const groupIds = initialRequests.map((request) => request.groupId).filter(Boolean);
  const groupedRequests = groupIds.length > 0
    ? await populateRequests(ConsiderationRequest.find({
        groupId: { $in: groupIds },
        _id: { $nin: initialRequests.map((request) => request._id) },
      }))
    : [];
  const requests = [...initialRequests, ...groupedRequests];
  const items = requests.map((request) => {
    const requestData = getRequestRow(request);
    const dateGroupTitle = getDateGroupTitle(requestData);
    const dateKeys = getInclusiveDateKeys(request.startDate, request.endDate);
    return {
      row: requestData.row,
      remove: request.status !== 'APPROVED_BY_HOD',
      groupTitle: dateGroupTitle,
      worksheets: [
        { title: ALL_SECTIONS_TAB_TITLE, index: 0 },
        { title: requestData.classTabTitle, index: 1 },
        ...dateKeys.map((title) => ({
          title,
          grouped: true,
          groupTitle: dateGroupTitle,
        })),
      ],
    };
  });

  await syncRowsToWorksheets({
    client: sheets,
    spreadsheetId: considerationsSpreadsheetId,
    items,
    headers: CONSIDERATION_SHEET_HEADERS,
    sortRows: compareRowsByDateDescending([7, 8]),
    sortGroupRows: sortDateRowsByRollNumber,
  });
  await reorderConsiderationDateTabs();
  console.info(`[Google Sheets] Synchronized ${items.length} consideration record(s) in a batch.`);
};

export const runConsiderationReconciliation = async (options = {}) => (
  syncApprovedConsiderations(options)
);

export const syncConsiderationToSheet = async (requestId) => {
  const request = await ConsiderationRequest.findById(requestId).select('_id updatedAt');
  if (!request) throw new Error(`Consideration request not found: ${requestId}`);
  await enqueueSheetsSync({
    operation: 'CONSIDERATION',
    recordId: request._id.toString(),
    sourceUpdatedAt: request.updatedAt,
  });
};

export const syncAllConsiderationsToSheets = async () => {
  return enqueueSheetsSync({ operation: 'RECONCILE_CONSIDERATIONS', force: true });
};
