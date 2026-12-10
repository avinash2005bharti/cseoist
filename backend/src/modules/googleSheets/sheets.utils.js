const SEMESTER_ROMAN = {
  1: 'I',
  2: 'II',
  3: 'III',
  4: 'IV',
  5: 'V',
  6: 'VI',
  7: 'VII',
  8: 'VIII',
};

export const ALL_SECTIONS_TAB_TITLE = 'All Sections';

export const semesterToRoman = (semester) => SEMESTER_ROMAN[Number(semester)] || null;

export const getSectionLetter = (classSnapshot) => {
  const candidates = [classSnapshot?.sectionCode, classSnapshot?.sectionName];
  for (const candidate of candidates) {
    const match = String(candidate || '').trim().match(/(?:^|[-\s])([A-H])(?:(?:-SEM|-S)\d+)?$/i);
    if (match) return match[1].toUpperCase();
  }
  return null;
};

export const getClassTabTitle = (classSnapshot, fallback = 'UNASSIGNED') => {
  const semester = semesterToRoman(classSnapshot?.semester);
  const section = getSectionLetter(classSnapshot);
  return semester && section ? `${semester}-${section}` : fallback;
};

export const getSectionLabel = (classSnapshot) => {
  const sectionCode = String(classSnapshot?.sectionCode || '')
    .trim()
    .replace(/(?:-SEM|-S)\d+$/i, '');
  return sectionCode || String(classSnapshot?.sectionName || '').trim();
};

export const getRequestWorksheets = (classTabTitle, dateKeys) => [
  { title: ALL_SECTIONS_TAB_TITLE, index: 0 },
  { title: classTabTitle, index: 1 },
  ...dateKeys.map((date) => ({ title: date })),
];

export const getInclusiveDateKeys = (startDate, endDate) => {
  const start = String(startDate || '');
  const end = String(endDate || start);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(start) || !/^\d{4}-\d{2}-\d{2}$/.test(end)) {
    throw new Error('Google Sheets date tabs require YYYY-MM-DD start and end dates.');
  }

  const startTime = Date.parse(`${start}T00:00:00.000Z`);
  const endTime = Date.parse(`${end}T00:00:00.000Z`);
  if (
    !Number.isFinite(startTime)
    || !Number.isFinite(endTime)
    || new Date(startTime).toISOString().slice(0, 10) !== start
    || new Date(endTime).toISOString().slice(0, 10) !== end
    || endTime < startTime
  ) {
    throw new Error(`Invalid Google Sheets date range: ${start} to ${end}`);
  }

  const dates = [];
  for (let time = startTime; time <= endTime; time += 24 * 60 * 60 * 1000) {
    dates.push(new Date(time).toISOString().slice(0, 10));
  }
  return dates;
};

export const compareRowsByDate = (dateIndexes) => (left, right) => {
  for (const index of dateIndexes) {
    const difference = String(left[index] || '').localeCompare(String(right[index] || ''));
    if (difference) return difference;
  }
  return String(left[0] || '').localeCompare(String(right[0] || ''));
};

export const compareRowsByDateDescending = (dateIndexes) => {
  const compare = compareRowsByDate(dateIndexes);
  return (left, right) => compare(right, left);
};

export const sortDateTabTitlesDescending = (titles) => (
  [...titles].sort((left, right) => right.localeCompare(left))
);

export const isDateInRange = (date, startDate, endDate) => (
  startDate <= date && date <= endDate
);

export const formatPeriodList = (periods) => (
  Array.isArray(periods) && periods.length > 0 ? periods.join(', ') : 'Not recorded'
);

export const buildGroupedDateSheetRows = (groups, headers) => {
  const sortedGroups = [...groups].sort((left, right) => (
    Number(left.semester || 0) - Number(right.semester || 0)
    || String(left.sectionLabel || '').localeCompare(String(right.sectionLabel || ''))
  ));
  const rows = [];
  const titleRows = [];
  const headerRows = [];

  for (const group of sortedGroups) {
    const semester = semesterToRoman(group.semester) || group.semester || 'UNASSIGNED';
    const section = group.sectionLabel || 'UNASSIGNED';
    titleRows.push(rows.length);
    rows.push([`SEMESTER ${semester} - SECTION ${section}`]);
    headerRows.push(rows.length);
    rows.push(headers);
    rows.push(...group.rows);
  }

  return { rows, titleRows, headerRows };
};
