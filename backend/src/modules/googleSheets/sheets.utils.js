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

const ROMAN_TO_SEMESTER = Object.fromEntries(
  Object.entries(SEMESTER_ROMAN).map(([num, roman]) => [roman, Number(num)])
);

export const ALL_SECTIONS_TAB_TITLE = 'All Sections';

export const semesterToRoman = (semester) => SEMESTER_ROMAN[Number(semester)] || null;

export const getSemesterGroupTitle = (semester, fallback = 'UNASSIGNED') => {
  const roman = semesterToRoman(semester);
  return `SEMESTER ${roman || semester || fallback}`;
};

export const getSemesterOrderFromTitle = (title) => {
  const text = String(title || '').trim().toUpperCase();
  if (text === 'STAFF') return 1000;
  const match = text.match(/^SEMESTER\s+([IVX]+|\d+)/);
  if (!match) return 999;
  const token = match[1];
  return ROMAN_TO_SEMESTER[token] || (Number.isFinite(Number(token)) ? Number(token) : 999);
};

export const getSectionLetter = (classSnapshot) => {
  const candidates = [classSnapshot?.sectionCode, classSnapshot?.sectionName];
  for (const candidate of candidates) {
    const cleaned = String(candidate || '')
      .trim()
      .replace(/(?:[\s\-_]*(?:SEM|S)\s*\d+)$/i, '')
      .trim();
    const match = cleaned.match(/(?:^|[-\s_]|\d)([A-Z])$/i);
    if (match) return match[1].toUpperCase();
  }
  return null;
};

const SECTION_TAB_PATTERN = /^(I|II|III|IV|V|VI|VII|VIII)-([A-Z]+)$/i;
const DATE_TAB_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export const parseSectionTabTitle = (title) => {
  const match = String(title || '').trim().match(SECTION_TAB_PATTERN);
  if (!match) return null;
  const semester = ROMAN_TO_SEMESTER[match[1].toUpperCase()] || 999;
  const section = match[2].toUpperCase();
  return { semester, section };
};

export const isSemesterSectionTabTitle = (title) => Boolean(parseSectionTabTitle(title));

export const compareSectionTabTitles = (leftTitle, rightTitle) => {
  const left = parseSectionTabTitle(leftTitle);
  const right = parseSectionTabTitle(rightTitle);
  if (left && right) {
    return (
      left.semester - right.semester
      || left.section.localeCompare(right.section, undefined, { numeric: true, sensitivity: 'base' })
    );
  }
  return String(leftTitle || '').localeCompare(String(rightTitle || ''), undefined, { sensitivity: 'base' });
};

export const orderWorksheetTabs = (tabs = []) => {
  const overviewTabs = [];
  const sectionTabs = [];
  const unassignedTabs = [];
  const otherNonDateTabs = [];
  const dateTabs = [];

  for (const sheet of tabs) {
    const title = sheet?.properties?.title || '';
    if (title === ALL_SECTIONS_TAB_TITLE) {
      overviewTabs.push(sheet);
    } else if (DATE_TAB_PATTERN.test(title)) {
      dateTabs.push(sheet);
    } else if (isSemesterSectionTabTitle(title)) {
      sectionTabs.push(sheet);
    } else if (title === 'UNASSIGNED' || title === 'STAFF') {
      unassignedTabs.push(sheet);
    } else {
      otherNonDateTabs.push(sheet);
    }
  }

  sectionTabs.sort((a, b) => compareSectionTabTitles(a.properties?.title, b.properties?.title));
  dateTabs.sort((a, b) => (b.properties?.title || '').localeCompare(a.properties?.title || ''));

  return [
    ...overviewTabs,
    ...sectionTabs,
    ...unassignedTabs,
    ...otherNonDateTabs,
    ...dateTabs,
  ];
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

export const toSheetDateValue = (value) => {
  if (!value) return '';
  const timestamp = value instanceof Date ? value.getTime() : Date.parse(String(value));
  if (!Number.isFinite(timestamp)) {
    throw new Error(`Invalid date for Google Sheets: ${String(value)}`);
  }
  return timestamp / 86_400_000 + 25_569;
};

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

const normalizeDateForComparison = (value) => {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return (value - 25_569) * 86_400_000;
  }
  if (!value) return Number.NEGATIVE_INFINITY;
  const date = String(value || '');
  const match = date.match(/^(\d{2})[\/-](\d{2})[\/-](\d{4})(?: (\d{2}):(\d{2}):(\d{2}))?$/);
  if (match) {
    return Date.UTC(
      Number(match[3]),
      Number(match[2]) - 1,
      Number(match[1]),
      Number(match[4] || 0),
      Number(match[5] || 0),
      Number(match[6] || 0)
    );
  }
  const timestamp = Date.parse(date);
  return Number.isFinite(timestamp) ? timestamp : date;
};

export const compareRowsByDate = (dateIndexes) => (left, right) => {
  for (const index of dateIndexes) {
    const leftValue = normalizeDateForComparison(left[index]);
    const rightValue = normalizeDateForComparison(right[index]);
    const difference = typeof leftValue === 'number' && typeof rightValue === 'number'
      ? leftValue - rightValue
      : String(leftValue).localeCompare(String(rightValue));
    if (difference) return difference;
  }
  return String(left[0] || '').localeCompare(String(right[0] || ''));
};

export const compareRowsByDateDescending = (dateIndexes) => {
  const compare = compareRowsByDate(dateIndexes);
  return (left, right) => compare(right, left);
};

export const compareRowsByRollNumber = (rollIndex, fallbackIndexes = []) => (left, right) => {
  const leftRoll = String(left?.[rollIndex] ?? '').trim();
  const rightRoll = String(right?.[rollIndex] ?? '').trim();
  if (leftRoll && rightRoll) {
    const cmp = leftRoll.localeCompare(rightRoll, undefined, { numeric: true, sensitivity: 'base' });
    if (cmp !== 0) return cmp;
  } else if (leftRoll || rightRoll) {
    return leftRoll ? -1 : 1;
  }
  for (const idx of fallbackIndexes) {
    const cmp = String(left?.[idx] ?? '').localeCompare(String(right?.[idx] ?? ''), undefined, { sensitivity: 'base' });
    if (cmp !== 0) return cmp;
  }
  return String(left?.[0] ?? '').localeCompare(String(right?.[0] ?? ''));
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
  const resolveTitle = (group) => group.title || getSemesterGroupTitle(group.semester);
  const sortedGroups = [...groups].sort((left, right) => {
    const leftTitle = resolveTitle(left);
    const rightTitle = resolveTitle(right);
    return (
      getSemesterOrderFromTitle(leftTitle) - getSemesterOrderFromTitle(rightTitle)
      || leftTitle.localeCompare(rightTitle)
    );
  });
  const rows = [];
  const titleRows = [];
  const headerRows = [];

  for (const group of sortedGroups) {
    const title = resolveTitle(group);
    titleRows.push(rows.length);
    rows.push([title]);
    headerRows.push(rows.length);
    rows.push(headers);
    rows.push(...group.rows);
  }

  return { rows, titleRows, headerRows };
};
