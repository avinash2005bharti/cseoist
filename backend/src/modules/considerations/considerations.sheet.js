
import ConsiderationRequest from '../../models/ConsiderationRequest.js';
import {
  sheets,
  spreadsheetId,
  sheetTabName,
} from '../../config/googleSheets.js';

const HEADERS = [
  'Request ID',
  'Student Name',
  'Roll Number',
  'Department',
  'Semester',
  'Application Date',
  'Requested Periods',
  'Selected Periods',
  'Approved Periods',
  'HOD Decision',
  'Decision Date',
  'Remarks',
];

const formatDate = (date) => {
  if (!date) return '';

  return new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata',
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(new Date(date));
};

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

const getRequestRow = (request) => {
  const student = request.student;

  return [
    request._id.toString(),
    student?.user?.name || '',
    student?.rollNumber || '',
    student?.department?.name || '',
    student?.semester ?? '',
    formatDate(request.createdAt),
    request.requestedPeriods ?? '',
    (request.selectedPeriods || []).join(', '),
    request.hodReview?.approvedPeriods ?? '',
    getDecisionLabel(request.status),
    formatDate(request.hodReview?.reviewedAt),
    request.hodReview?.remarks || '',
  ];
};

export const syncConsiderationToSheet = async (requestId) => {
  const request = await ConsiderationRequest.findById(requestId).populate({
    path: 'student',
    populate: [
      { path: 'user', select: 'name' },
      { path: 'department', select: 'name' },
    ],
  });

  if (!request) {
    throw new Error(`Consideration request not found: ${requestId}`);
  }

  // Only sync the master record for group applications.
  if (request.isGroup && !request.isGroupMaster) {
    return;
  }

  const range = `'${sheetTabName}'!A:L`;

  const response = await sheets.spreadsheets.values.get({
    spreadsheetId,
    range,
  });

  const rows = response.data.values || [];

  // Find the existing row using the unique Request ID.
  const existingRowIndex = rows.findIndex(
    (row, index) => index > 0 && row[0] === request._id.toString()
  );

  const rowData = getRequestRow(request);

  if (existingRowIndex !== -1) {
    // Update the existing row instead of creating a duplicate.
    const sheetRowNumber = existingRowIndex + 1;

    await sheets.spreadsheets.values.update({
      spreadsheetId,
      range: `'${sheetTabName}'!A${sheetRowNumber}:L${sheetRowNumber}`,
      valueInputOption: 'USER_ENTERED',
      requestBody: {
        values: [rowData],
      },
    });
  } else {
    // Append a new request.
    await sheets.spreadsheets.values.append({
      spreadsheetId,
      range,
      valueInputOption: 'USER_ENTERED',
      insertDataOption: 'INSERT_ROWS',
      requestBody: {
        values: [rowData],
      },
    });
  }

  console.log(`Google Sheets synced: ${request._id}`);
};
