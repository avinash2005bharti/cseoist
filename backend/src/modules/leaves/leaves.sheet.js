import LeaveApplication from '../../models/LeaveApplication.js';
import {
  sheets,
  leavesSpreadsheetId,
} from '../../config/googleSheets.js';
import {
  ALL_SECTIONS_TAB_TITLE,
  getClassTabTitle,
  getInclusiveDateKeys,
  getSemesterGroupTitle,
  compareRowsByDate,
  compareRowsByRollNumber,
  toSheetDateValue,
} from '../googleSheets/sheets.utils.js';
import { syncRowsToWorksheets, reorderSpreadsheetTabs } from '../googleSheets/worksheetSync.js';
import { enqueueSheetsSync } from '../googleSheets/syncService.js';

export const LEAVE_SHEET_HEADERS = [
  'Leave ID',
  'Applicant Name',
  'Applicant Role',
  'Roll Number',
  'Department',
  'Semester',
  'Section',
  'Application Date',
  'Leave Start Date',
  'Leave End Date',
  'Leave Type',
  'Total Days',
  'Requested Periods',
  'Approved Periods',
  'Status',
  'Decision Date',
  'Decision Remarks',
];

const toSheetDateTime = (date) => (date ? toSheetDateValue(new Date(date)) : '');

const getClassSnapshot = (leave, student) => leave.classSnapshot?.semester
  ? leave.classSnapshot
  : {
      semester: student?.semester,
      sectionName: student?.section?.name || '',
      sectionCode: student?.section?.code || '',
    };

const getLeaveDateGroupTitle = (leave, classSnapshot) => (
  leave.applicantRole === 'STUDENT'
    ? getSemesterGroupTitle(classSnapshot?.semester)
    : 'STAFF'
);

const sortLeaveDateRowsByRollNumber = compareRowsByRollNumber(3, [1]);

const getLeaveRow = (leave) => {
  const classSnapshot = getClassSnapshot(leave, leave.student);
  const classTabTitle = leave.applicantRole === 'STUDENT'
    ? getClassTabTitle(classSnapshot)
    : 'STAFF';
  const dateGroupTitle = getLeaveDateGroupTitle(leave, classSnapshot);
  const applicantName = leave.applicant?.name
    || leave.student?.user?.name
    || leave.teacher?.user?.name
    || '';
  const departmentName = leave.student?.department?.name
    || leave.teacher?.department?.name
    || '';
  const decision = leave.finalReview || leave.tgReview || {};
  const row = [
    leave._id.toString(),
    applicantName,
    leave.applicantRole || '',
    leave.student?.rollNumber || '',
    departmentName,
    leave.applicantRole === 'STUDENT' ? (classSnapshot.semester ?? '') : '',
    leave.applicantRole === 'STUDENT' ? classTabTitle : '',
    toSheetDateTime(leave.createdAt),
    toSheetDateValue(leave.startDate),
    toSheetDateValue(leave.endDate),
    leave.leaveType || '',
    leave.totalDays ?? '',
    (leave.totalDays || 1) * 8,
    leave.finalReview?.approvedPeriods ?? '',
    leave.status || '',
    toSheetDateTime(decision.reviewedAt),
    decision.remarks || '',
  ];
  return {
    row,
    groupTitle: dateGroupTitle,
    worksheets: [
      { title: ALL_SECTIONS_TAB_TITLE, index: 0 },
      { title: classTabTitle, index: 1 },
      ...getInclusiveDateKeys(leave.startDate, leave.endDate).map((title) => ({
        title,
        grouped: true,
        groupTitle: dateGroupTitle,
      })),
    ],
  };
};

const populateLeaves = (query) => query
  .populate('applicant', 'name role')
  .populate({
    path: 'student',
    populate: [
      { path: 'user', select: 'name' },
      { path: 'department', select: 'name' },
      { path: 'section', select: 'name code semester' },
    ],
  })
  .populate({
    path: 'teacher',
    populate: [
      { path: 'user', select: 'name' },
      { path: 'department', select: 'name' },
    ],
  });

export const processLeaveSyncBatch = async (leaveIds, { forceFormat = false } = {}) => {
  if (!leavesSpreadsheetId) {
    throw new Error('Set GOOGLE_SHEETS_LEAVES_SPREADSHEET_ID in backend/.env.');
  }
  if (leaveIds.length === 0) return;

  const leaves = await populateLeaves(LeaveApplication.find({ _id: { $in: leaveIds } }));
  const items = leaves.map((leave) => getLeaveRow(leave));
  await syncRowsToWorksheets({
    client: sheets,
    spreadsheetId: leavesSpreadsheetId,
    items,
    headers: LEAVE_SHEET_HEADERS,
    sortRows: compareRowsByDate([7, 8]),
    sortGroupRows: sortLeaveDateRowsByRollNumber,
    forceFormat,
  });
  await reorderSpreadsheetTabs({
    client: sheets,
    spreadsheetId: leavesSpreadsheetId,
  });
  console.info(`[Google Sheets] Synchronized ${items.length} leave record(s) in a batch.`);
};

export const syncLeaveToSheet = async (leaveId) => {
  const leave = await LeaveApplication.findById(leaveId).select('_id updatedAt');
  if (!leave) throw new Error(`Leave application not found: ${leaveId}`);
  await enqueueSheetsSync({
    operation: 'LEAVE',
    recordId: leave._id.toString(),
    sourceUpdatedAt: leave.updatedAt,
  });
};

export const runLeaveReconciliation = async ({ forceFormat = false } = {}) => {
  let processed = 0;
  for (;;) {
    const leaves = await LeaveApplication.find()
      .select('_id')
      .sort({ createdAt: 1, _id: 1 })
      .skip(processed)
      .limit(200)
      .allowDiskUse(true)
      .lean();
    const leaveIds = leaves.map((leave) => leave._id.toString());
    if (leaveIds.length === 0) break;
    await processLeaveSyncBatch(leaveIds, { forceFormat });
    processed += leaveIds.length;
  }
  return processed;
};

export const syncAllLeavesToSheets = async () => {
  return enqueueSheetsSync({ operation: 'RECONCILE_LEAVES', force: true });
};
