import LeaveApplication from '../../models/LeaveApplication.js';
import {
  sheets,
  leavesSpreadsheetId,
} from '../../config/googleSheets.js';
import {
  getClassTabTitle,
  getInclusiveDateKeys,
  getRequestWorksheets,
  compareRowsByDate,
} from '../googleSheets/sheets.utils.js';
import { syncRowToWorksheets } from '../googleSheets/worksheetSync.js';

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

const toIsoDateTime = (date) => (date ? new Date(date).toISOString() : '');

const getClassSnapshot = (leave, student) => leave.classSnapshot?.semester
  ? leave.classSnapshot
  : {
      semester: student?.semester,
      sectionName: student?.section?.name || '',
      sectionCode: student?.section?.code || '',
    };

export const syncLeaveToSheet = async (leaveId) => {
  if (!leavesSpreadsheetId) {
    throw new Error('Set GOOGLE_SHEETS_LEAVES_SPREADSHEET_ID in backend/.env.');
  }

  const leave = await LeaveApplication.findById(leaveId)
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

  if (!leave) {
    throw new Error(`Leave application not found: ${leaveId}`);
  }

  const classSnapshot = getClassSnapshot(leave, leave.student);
  const classTabTitle = leave.applicantRole === 'STUDENT'
    ? getClassTabTitle(classSnapshot)
    : 'STAFF';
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
    toIsoDateTime(leave.createdAt),
    leave.startDate || '',
    leave.endDate || '',
    leave.leaveType || '',
    leave.totalDays ?? '',
    (leave.totalDays || 1) * 8,
    leave.finalReview?.approvedPeriods ?? '',
    leave.status || '',
    toIsoDateTime(decision.reviewedAt),
    decision.remarks || '',
  ];
  const eventDates = getInclusiveDateKeys(leave.startDate, leave.endDate);
  const worksheets = getRequestWorksheets(classTabTitle, eventDates);

  await syncRowToWorksheets({
    client: sheets,
    spreadsheetId: leavesSpreadsheetId,
    worksheets,
    headers: LEAVE_SHEET_HEADERS,
    row,
    sortRows: compareRowsByDate([7, 8]),
  });
};

export const syncAllLeavesToSheets = async () => {
  const leaves = await LeaveApplication.find().select('_id').sort({ createdAt: 1 });
  for (const leave of leaves) {
    await syncLeaveToSheet(leave._id);
  }
  return leaves.length;
};
