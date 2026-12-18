import { randomUUID } from 'node:crypto';
import mongoose from 'mongoose';
import Section from '../../models/Section.js';
import Department from '../../models/Department.js';
import Student from '../../models/Student.js';
import MentorGroup from '../../models/MentorGroup.js';
import Teacher from '../../models/Teacher.js';
import User from '../../models/User.js';
import AuditLog from '../../models/AuditLog.js';
import StudentMovementHistory from '../../models/StudentMovementHistory.js';
import SystemSetting from '../../models/SystemSetting.js';
import ApiError from '../../utils/ApiError.js';
import { getClassTabTitle } from '../googleSheets/sheets.utils.js';
import { enqueueSheetsSync } from '../googleSheets/syncService.js';

const DEFAULT_ACADEMIC_YEAR = '2026-27';
const inFlightSectionLocks = new Set();

export const getSectionLetter = (sectionOrText) => {
  if (!sectionOrText) return null;
  const code = typeof sectionOrText === 'string' ? sectionOrText : sectionOrText.code;
  const name = typeof sectionOrText === 'string' ? '' : sectionOrText.name;

  if (code) {
    const cleanedCode = String(code)
      .trim()
      .toUpperCase()
      .replace(/(?:-S|-SEM)\d+$/i, '')
      .replace(/-(?:B?\d{4}|\d{4}-\d{2})$/i, '')
      .replace(/(?:-S|-SEM)\d+$/i, '');
    const codeMatch = cleanedCode.match(/(?:^|[-_\s]|\d)([A-Z])$/i);
    if (codeMatch) return codeMatch[1].toUpperCase();
  }

  if (name) {
    const cleanedName = String(name)
      .trim()
      .toUpperCase()
      .replace(/(?:-S|-SEM)\d+$/i, '');
    const nameMatch = cleanedName.match(/(?:^|SECTION\s+|[-_\s]|\d)([A-Z])$/i);
    if (nameMatch) return nameMatch[1].toUpperCase();
  }

  return null;
};

export const getSectionIdentity = ({ name, code } = {}) => {
  const letter = getSectionLetter({ name, code });
  if (letter) return letter;
  const source = String(code || name || '')
    .toUpperCase()
    .replace(/^SECTION\s*/i, '')
    .replace(/(?:-S|-SEM)\d+$/i, '');
  return source.replace(/[^A-Z0-9]/g, '');
};

export const findExistingSectionInSemester = async ({ departmentId, semester, name = '', code = '' }) => {
  const sameSemesterSections = await Section.find({
    department: departmentId,
    semester: Number(semester),
  });
  const targetIdentity = getSectionIdentity({ name, code });
  const normName = String(name || '').trim().toUpperCase();
  const normCode = String(code || '').trim().toUpperCase();

  return sameSemesterSections.find((candidate) => {
    const candIdentity = getSectionIdentity(candidate);
    if (targetIdentity && candIdentity && candIdentity === targetIdentity) return true;
    if (normName && String(candidate.name || '').trim().toUpperCase() === normName) return true;
    if (normCode && String(candidate.code || '').trim().toUpperCase() === normCode) return true;
    return false;
  }) || null;
};

export const createUniqueSectionInSemester = async ({
  departmentId,
  departmentCode = 'CSE',
  year,
  semester,
  name,
  code,
  capacity = 90,
  academicYear = '',
  batchKey = '',
  throwOnDuplicate = false,
}) => {
  const existing = await findExistingSectionInSemester({ departmentId, semester, name, code });
  if (existing) {
    if (throwOnDuplicate) {
      const label = getSectionIdentity({ name, code }) || name || code;
      throw ApiError.conflict(
        `Section ${label} already exists in Semester ${semester} for this department (${existing.code}).`
      );
    }
    return { section: existing, created: false };
  }

  const targetLetter = getSectionLetter({ name, code });
  const cleanName = targetLetter
    ? `Section ${targetLetter}`
    : (String(name || code || 'A').replace(/^Section\s*/i, '').trim() ? `Section ${String(name || code).replace(/^Section\s*/i, '').trim()}` : 'Section A');
  const resolvedCode = targetLetter
    ? await buildUniqueSectionCode({
        departmentId,
        departmentCode,
        letter: targetLetter,
        batchKey,
        targetSemester: semester,
      })
    : (code
        ? String(code).trim().toUpperCase()
        : await buildUniqueSectionCode({
            departmentId,
            departmentCode,
            letter: cleanName.replace(/^Section\s*/i, ''),
            batchKey,
            targetSemester: semester,
          }));

  const section = await Section.create({
    department: departmentId,
    year: Number(year) || Math.ceil(Number(semester) / 2) || 1,
    semester: Number(semester),
    name: cleanName,
    code: resolvedCode,
    capacity,
    academicYear,
    batchKey,
  });

  return { section, created: true };
};

export const shiftAcademicYear = (academicYear, deltaYears = 0) => {
  const normalized = String(academicYear || DEFAULT_ACADEMIC_YEAR).trim();
  if (!deltaYears) return normalized;
  const match = normalized.match(/^(\d{4})-(\d{2}|\d{4})$/);
  if (!match) return normalized;
  const startYear = Number(match[1]) + deltaYears;
  const endFull = startYear + 1;
  const endPart = match[2].length === 2 ? String(endFull).slice(-2).padStart(2, '0') : String(endFull);
  return `${startYear}-${endPart}`;
};

export const deriveBatchKey = ({ section, students = [], academicYear = DEFAULT_ACADEMIC_YEAR, year = 1 }) => {
  if (section?.batchKey) return String(section.batchKey).trim();

  const distinctEnrollYears = [...new Set(
    students.map((s) => s.enrollmentYear).filter((yr) => Number.isInteger(yr) && yr > 1990)
  )];
  if (distinctEnrollYears.length === 1) {
    return `BATCH-${distinctEnrollYears[0]}`;
  }
  if (distinctEnrollYears.length > 1) {
    const counts = new Map();
    students.forEach((s) => {
      if (s.enrollmentYear) counts.set(s.enrollmentYear, (counts.get(s.enrollmentYear) || 0) + 1);
    });
    const topYear = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
    if (topYear) return `BATCH-${topYear}`;
  }

  const startMatch = String(academicYear || '').match(/^(\d{4})-/);
  const startYear = startMatch ? Number(startMatch[1]) : 2026;
  const inferredCohort = startYear - Math.max(0, Number(year || 1) - 1);
  return `BATCH-${inferredCohort}`;
};

export const formatSectionCodeForSemester = ({
  departmentCode = 'CSE',
  letter,
  existingCode = '',
  batchKey = '',
  targetSemester,
  includeBatchTag = false,
}) => {
  const dept = String(departmentCode || 'CSE').toUpperCase().trim();
  const cleanLetter = String(letter || 'A').toUpperCase().trim();
  const batchTag = String(batchKey || '').replace(/^BATCH-/i, '').replace(/[^A-Z0-9]/gi, '');

  if (!includeBatchTag && existingCode) {
    if (/-S\d+$/i.test(existingCode)) {
      return existingCode.replace(/-S\d+$/i, `-S${targetSemester}`).toUpperCase();
    }
    if (/-SEM\d+$/i.test(existingCode)) {
      return existingCode.replace(/-SEM\d+$/i, `-SEM${targetSemester}`).toUpperCase();
    }
    return existingCode.toUpperCase();
  }

  if (includeBatchTag && batchTag) {
    return `${dept}-${cleanLetter}-${batchTag}-S${targetSemester}`.toUpperCase();
  }
  return `${dept}-${cleanLetter}-S${targetSemester}`.toUpperCase();
};

export const resolveTransitionTarget = ({ currentSemester, direction, targetSemester }) => {
  const currentSem = Number(currentSemester);
  if (!Number.isInteger(currentSem) || currentSem < 1 || currentSem > 8) {
    throw ApiError.badRequest(`Invalid current semester: ${currentSemester}`);
  }

  let newSemester;
  if (targetSemester !== undefined && targetSemester !== null && targetSemester !== '') {
    newSemester = Number(targetSemester);
  } else if (direction === 'next' || direction === 'forward') {
    newSemester = currentSem + 1;
  } else if (direction === 'previous' || direction === 'prev' || direction === 'backward') {
    newSemester = currentSem - 1;
  } else {
    throw ApiError.badRequest('Please specify direction as "next" or "previous", or provide a valid targetSemester');
  }

  if (!Number.isInteger(newSemester) || newSemester < 1 || newSemester > 8) {
    throw ApiError.badRequest(
      `Semester out of bounds (1-8). Current: Semester ${currentSem}, Attempted: Semester ${newSemester}`
    );
  }

  if (newSemester === currentSem) {
    throw ApiError.badRequest(`Section is already in Semester ${currentSem}`);
  }

  if (Math.abs(newSemester - currentSem) !== 1) {
    throw ApiError.badRequest(
      `Invalid semester jump from Semester ${currentSem} to Semester ${newSemester}. Sections must progress or demote one semester at a time.`
    );
  }

  const prevYear = Math.ceil(currentSem / 2);
  const newYear = Math.ceil(newSemester / 2);
  const operationType = newSemester > currentSem ? 'PROMOTE' : 'DEMOTE';
  const isPromotion = operationType === 'PROMOTE';
  const yearChanged = newYear !== prevYear;

  return {
    currentSem,
    newSemester,
    prevYear,
    newYear,
    operationType,
    isPromotion,
    yearChanged,
  };
};

const attachSession = (query, session) => (session ? query.session(session) : query);

const isTransactionUnsupportedError = (error) => {
  const msg = String(error?.message || '');
  return (
    error?.code === 20
    || /Transaction numbers are only allowed on a replica set/i.test(msg)
    || /startSession|withTransaction/i.test(msg) && /replica/i.test(msg)
  );
};

const runWithOptionalTransaction = async (fn) => {
  let session = null;
  try {
    session = await mongoose.startSession();
    let result;
    await session.withTransaction(async () => {
      result = await fn(session);
    });
    return result;
  } catch (error) {
    if (isTransactionUnsupportedError(error)) {
      return fn(null);
    }
    throw error;
  } finally {
    if (session) {
      await session.endSession().catch(() => {});
    }
  }
};

const getDefaultAcademicYear = async () => {
  const setting = await SystemSetting.findOne({ key: 'CURRENT_ACADEMIC_YEAR' }).select('value').lean();
  return setting?.value || DEFAULT_ACADEMIC_YEAR;
};

const resolveExplicitTeacher = async ({ tgId, departmentId }) => {
  if (!tgId) return null;
  let teacher = await Teacher.findById(tgId).populate('user', 'name email role isActive');
  if (!teacher) {
    teacher = await Teacher.findOne({ user: tgId }).populate('user', 'name email role isActive');
  }
  if (!teacher || !teacher.user || !teacher.user.isActive) {
    throw ApiError.notFound('Selected Tutor Guardian account was not found or is inactive.');
  }
  if (teacher.department && departmentId && teacher.department.toString() !== departmentId.toString()) {
    throw ApiError.badRequest('Selected Tutor Guardian belongs to a different department.');
  }
  return teacher;
};

const resolveLegacyDepartmentTg = async ({ deptCode, newYear, letter, departmentId }) => {
  if (!deptCode || !letter) return null;
  const email = `tg${deptCode.toLowerCase()}${newYear}${letter.toLowerCase()}@oist.in`;
  const user = await User.findOne({ email, role: 'TEACHER', isActive: true }).select('_id name email');
  if (!user) return null;
  const teacher = await Teacher.findOne({ user: user._id, department: departmentId }).populate('user', 'name email isActive');
  return teacher || null;
};

const checkBatchCompatibilityForCandidate = async ({ candidate, batchKey, sourceStudents }) => {
  if (candidate.batchKey && batchKey && candidate.batchKey !== batchKey) {
    return false;
  }
  const existingStudents = await Student.find({ section: candidate._id }).select('enrollmentYear batch').lean();
  if (existingStudents.length === 0) return true;

  const sourceBatchMatch = String(batchKey || '').match(/^BATCH-(\d{4})$/);
  const expectedEnrollYear = sourceBatchMatch ? Number(sourceBatchMatch[1]) : null;
  const sourceEnrollYears = new Set(sourceStudents.map((s) => s.enrollmentYear).filter(Boolean));

  return existingStudents.every((s) => {
    if (expectedEnrollYear && s.enrollmentYear) {
      return s.enrollmentYear === expectedEnrollYear;
    }
    if (sourceEnrollYears.size > 0 && s.enrollmentYear) {
      return sourceEnrollYears.has(s.enrollmentYear);
    }
    return true;
  });
};

const buildUniqueSectionCode = async ({
  departmentId,
  departmentCode,
  letter,
  batchKey,
  targetSemester,
  preferredCode = '',
}) => {
  const baseCode = preferredCode || formatSectionCodeForSemester({
    departmentCode,
    letter,
    batchKey,
    targetSemester,
    includeBatchTag: false,
  });
  const baseExists = await Section.findOne({
    department: departmentId,
    semester: targetSemester,
    code: baseCode,
  }).lean();
  if (!baseExists) return baseCode;

  const batchCode = formatSectionCodeForSemester({
    departmentCode,
    letter,
    batchKey,
    targetSemester,
    includeBatchTag: true,
  });
  const batchExists = await Section.findOne({
    department: departmentId,
    semester: targetSemester,
    code: batchCode,
  }).lean();
  if (!batchExists) return batchCode;

  return `${batchCode}-${Date.now().toString(36).slice(-4).toUpperCase()}`;
};

const findSafeDestinationSection = async ({
  departmentId,
  letter,
  newYear,
  newSemester,
  newAcademicYear,
  batchKey,
  sourceStudents,
}) => {
  const candidates = await Section.find({
    department: departmentId,
    year: newYear,
    semester: newSemester,
  }).sort({ createdAt: 1 });

  const letterMatches = candidates.filter((c) => getSectionLetter(c) === letter);
  for (const candidate of letterMatches) {
    if (candidate.batchKey === batchKey) {
      const safe = await checkBatchCompatibilityForCandidate({ candidate, batchKey, sourceStudents });
      if (safe) return candidate;
    }
  }

  for (const candidate of letterMatches) {
    if (!candidate.batchKey && (!candidate.academicYear || candidate.academicYear === newAcademicYear)) {
      const count = await Student.countDocuments({ section: candidate._id });
      const activeOtherGroup = await MentorGroup.findOne({
        section: candidate._id,
        academicYear: { $ne: newAcademicYear },
        isActive: true,
      }).lean();
      if (count === 0 && !activeOtherGroup) {
        return candidate;
      }
      const safe = await checkBatchCompatibilityForCandidate({ candidate, batchKey, sourceStudents });
      if (safe && count > 0) return candidate;
    }
  }

  return null;
};

const findDemotionSourceSection = async ({
  currentSection,
  departmentId,
  letter,
  newYear,
  newSemester,
  newAcademicYear,
  batchKey,
  students,
}) => {
  const historyRows = await StudentMovementHistory.find({
    destinationSection: currentSection._id,
    newSemester: currentSection.semester,
    operationType: 'PROMOTE',
    revertedAt: null,
  })
    .sort({ createdAt: -1 })
    .lean();

  if (historyRows.length > 0) {
    const latestBatchId = historyRows[0].movementBatchId;
    const batchHistory = historyRows.filter((row) => row.movementBatchId === latestBatchId);
    const sourceSectionDoc = await Section.findById(batchHistory[0].sourceSection);
    if (sourceSectionDoc) {
      const incompatible = !(await checkBatchCompatibilityForCandidate({
        candidate: sourceSectionDoc,
        batchKey,
        sourceStudents: students,
      }));
      if (incompatible) {
        throw ApiError.conflict(
          `Cannot demote: original section ${sourceSectionDoc.code} now holds a different student batch.`
        );
      }
      const intendedStudentIds = batchHistory.map((r) => r.student).filter(Boolean);
      const historyGroupId = batchHistory[0].previousMentorGroup || null;
      return {
        targetSection: sourceSectionDoc,
        historyRows: batchHistory,
        intendedStudentIds,
        historyGroupId,
      };
    }
  }

  // Fallback only when a unique, unambiguous same-batch empty section exists in the previous year/semester
  const candidates = await Section.find({
    department: departmentId,
    year: newYear,
    semester: newSemester,
    batchKey,
  });
  const matching = candidates.filter((c) => getSectionLetter(c) === letter);
  if (matching.length === 1) {
    const candidate = matching[0];
    const safe = await checkBatchCompatibilityForCandidate({
      candidate,
      batchKey,
      sourceStudents: students,
    });
    if (!safe) {
      throw ApiError.conflict(
        `Cannot demote: target section ${candidate.code} belongs to a different batch.`
      );
    }
    return {
      targetSection: candidate,
      historyRows: [],
      intendedStudentIds: students.map((s) => s._id),
      historyGroupId: null,
    };
  }

  throw ApiError.conflict(
    `Cannot safely demote ${currentSection.code || currentSection.name} from Semester ${currentSection.semester} to Semester ${newSemester}: original batch source section could not be unambiguously verified.`
  );
};

const prepareProgressionPlan = async ({
  sectionId,
  direction,
  targetSemester,
  tgId = null,
  allowUnassignedTg = false,
  actorUser,
}) => {
  const sourceSection = await Section.findById(sectionId).populate('department');
  if (!sourceSection) {
    throw ApiError.notFound('Section not found');
  }

  const secDeptId = sourceSection.department?._id || sourceSection.department;
  if (
    actorUser?.role === 'HOD'
    && actorUser.departmentId
    && secDeptId
    && secDeptId.toString() !== actorUser.departmentId.toString()
  ) {
    throw ApiError.forbidden('Forbidden: Cannot move sections in another department');
  }

  const departmentDoc = sourceSection.department?.code
    ? sourceSection.department
    : await Department.findById(secDeptId).lean();
  const deptCode = (departmentDoc?.code || 'CSE').toUpperCase().trim();

  const transition = resolveTransitionTarget({
    currentSemester: sourceSection.semester || 5,
    direction,
    targetSemester,
  });

  const letter = getSectionLetter(sourceSection);
  if (transition.yearChanged && !letter) {
    throw ApiError.badRequest(
      `Cannot determine section letter for '${sourceSection.code || sourceSection.name}'. Expected a format like ${deptCode}-A or Section A.`
    );
  }

  const students = await Student.find({ section: sourceSection._id })
    .select('_id user rollNumber semester enrollmentYear batch mentorGroup academicYear');
  const mismatchedSemesterCount = students.filter(
    (s) => Number(s.semester) !== transition.currentSem
  ).length;

  const sourceGroup = await MentorGroup.findOne({
    section: sourceSection._id,
    isActive: true,
    isHistorical: { $ne: true },
  }).populate({ path: 'tg', populate: { path: 'user', select: 'name email' } });

  const defaultAcademicYear = await getDefaultAcademicYear();
  const prevAcademicYear = sourceSection.academicYear || sourceGroup?.academicYear || defaultAcademicYear;
  const newAcademicYear = shiftAcademicYear(
    prevAcademicYear,
    transition.yearChanged ? (transition.isPromotion ? 1 : -1) : 0
  );
  const batchKey = deriveBatchKey({
    section: sourceSection,
    students,
    academicYear: prevAcademicYear,
    year: transition.prevYear,
  });

  const explicitTeacher = tgId
    ? await resolveExplicitTeacher({ tgId, departmentId: secDeptId })
    : null;

  // Scenario A & Same-Year Demotion (!yearChanged)
  if (!transition.yearChanged) {
    const candidateCode = formatSectionCodeForSemester({
      departmentCode: deptCode,
      letter: letter || 'A',
      existingCode: sourceSection.code,
      batchKey,
      targetSemester: transition.newSemester,
      includeBatchTag: false,
    });

    let resolvedCode = candidateCode;
    const collision = await Section.findOne({
      _id: { $ne: sourceSection._id },
      department: secDeptId,
      semester: transition.newSemester,
      code: candidateCode,
    });

    if (collision) {
      const sameBatchCollision =
        (collision.batchKey && collision.batchKey === batchKey)
        || (!collision.batchKey && (!collision.academicYear || collision.academicYear === newAcademicYear));
      if (sameBatchCollision) {
        throw ApiError.conflict(
          `Cannot move section: Target section code '${candidateCode}' already exists in Semester ${transition.newSemester} for this batch.`
        );
      }
      resolvedCode = await buildUniqueSectionCode({
        departmentId: secDeptId,
        departmentCode: deptCode,
        letter: letter || 'A',
        batchKey,
        targetSemester: transition.newSemester,
        preferredCode: formatSectionCodeForSemester({
          departmentCode: deptCode,
          letter: letter || 'A',
          batchKey,
          targetSemester: transition.newSemester,
          includeBatchTag: true,
        }),
      });
    }

    const targetTeacher = explicitTeacher || sourceGroup?.tg || null;
    return {
      mode: 'IN_PLACE',
      ...transition,
      sourceSection,
      destinationSection: sourceSection,
      willCreateDestination: false,
      replicatedSiblings: [],
      secDeptId,
      deptCode,
      letter,
      batchKey,
      prevAcademicYear,
      newAcademicYear,
      students,
      intendedStudentIds: students.map((s) => s._id),
      mismatchedSemesterCount,
      sourceGroup,
      targetTeacher,
      resolvedCode,
    };
  }

  // Scenario B & C: Cross-Year Promotion
  if (transition.isPromotion) {
    if (students.length === 0) {
      const priorActivePromotion = await StudentMovementHistory.findOne({
        sourceSection: sourceSection._id,
        previousSemester: transition.currentSem,
        newSemester: transition.newSemester,
        operationType: 'PROMOTE',
        revertedAt: null,
      });
      if (priorActivePromotion) {
        throw ApiError.conflict(
          `${sourceSection.code || sourceSection.name} has already been promoted from Semester ${transition.currentSem} to Semester ${transition.newSemester}.`
        );
      }
    }

    const existingDestination = await findSafeDestinationSection({
      departmentId: secDeptId,
      letter,
      newYear: transition.newYear,
      newSemester: transition.newSemester,
      newAcademicYear,
      batchKey,
      sourceStudents: students,
    });

    let destinationGroup = null;
    if (existingDestination) {
      destinationGroup = await MentorGroup.findOne({
        section: existingDestination._id,
        academicYear: newAcademicYear,
        isActive: true,
        isHistorical: { $ne: true },
      }).populate({ path: 'tg', populate: { path: 'user', select: 'name email' } });
    }

    let targetTeacher = explicitTeacher || destinationGroup?.tg || null;
    if (!targetTeacher) {
      targetTeacher = await resolveLegacyDepartmentTg({
        deptCode,
        newYear: transition.newYear,
        letter,
        departmentId: secDeptId,
      });
    }

    if (!targetTeacher && !allowUnassignedTg) {
      throw ApiError.notFound(
        `No active Tutor Guardian (TG) is assigned for ${deptCode} Year ${transition.newYear}, Section ${letter} (${newAcademicYear}). Select a TG or allow HOD-direct routing before promoting.`
      );
    }

    const destinationCode = existingDestination
      ? existingDestination.code
      : await buildUniqueSectionCode({
          departmentId: secDeptId,
          departmentCode: deptCode,
          letter,
          batchKey,
          targetSemester: transition.newSemester,
        });

    // Identify sibling sections in the same semester to replicate missing year structure cleanly
    const siblingSections = await Section.find({
      _id: { $ne: sourceSection._id },
      department: secDeptId,
      semester: transition.currentSem,
    }).lean();
    const replicatedSiblings = [];
    for (const sibling of siblingSections) {
      if (sibling.batchKey && sibling.batchKey !== batchKey) continue;
      if (sibling.academicYear && sibling.academicYear !== prevAcademicYear) continue;
      const sibLetter = getSectionLetter(sibling);
      if (!sibLetter || sibLetter === letter) continue;
      const sibStudents = await Student.find({ section: sibling._id }).select('enrollmentYear').lean();
      const sibBatchKey = deriveBatchKey({
        section: sibling,
        students: sibStudents,
        academicYear: prevAcademicYear,
        year: transition.prevYear,
      });
      if (sibBatchKey !== batchKey) continue;
      const existingSibDest = await findSafeDestinationSection({
        departmentId: secDeptId,
        letter: sibLetter,
        newYear: transition.newYear,
        newSemester: transition.newSemester,
        newAcademicYear,
        batchKey: sibBatchKey,
        sourceStudents: sibStudents,
      });
      if (!existingSibDest) {
        replicatedSiblings.push({
          letter: sibLetter,
          capacity: sibling.capacity || 90,
          batchKey: sibBatchKey,
        });
      }
    }

    return {
      mode: 'CROSS_YEAR_PROMOTE',
      ...transition,
      sourceSection,
      destinationSection: existingDestination,
      willCreateDestination: !existingDestination,
      replicatedSiblings,
      secDeptId,
      deptCode,
      letter,
      batchKey,
      prevAcademicYear,
      newAcademicYear,
      students,
      intendedStudentIds: students.map((s) => s._id),
      mismatchedSemesterCount,
      sourceGroup,
      destinationGroup,
      targetTeacher,
      resolvedCode: destinationCode,
    };
  }

  // Scenario D: Cross-Year Demotion (Exact reverse of promotion)
  const demotionTarget = await findDemotionSourceSection({
    currentSection: sourceSection,
    departmentId: secDeptId,
    letter,
    newYear: transition.newYear,
    newSemester: transition.newSemester,
    newAcademicYear,
    batchKey,
    students,
  });

  const targetSection = demotionTarget.targetSection;
  let restoredGroup = null;
  if (demotionTarget.historyGroupId) {
    restoredGroup = await MentorGroup.findById(demotionTarget.historyGroupId)
      .populate({ path: 'tg', populate: { path: 'user', select: 'name email' } });
  }
  if (!restoredGroup) {
    restoredGroup = await MentorGroup.findOne({
      section: targetSection._id,
      academicYear: newAcademicYear,
    })
      .sort({ updatedAt: -1 })
      .populate({ path: 'tg', populate: { path: 'user', select: 'name email' } });
  }

  const targetTeacher = explicitTeacher || restoredGroup?.tg || null;

  return {
    mode: 'CROSS_YEAR_DEMOTE',
    ...transition,
    sourceSection,
    destinationSection: targetSection,
    willCreateDestination: false,
    replicatedSiblings: [],
    secDeptId,
    deptCode,
    letter,
    batchKey,
    prevAcademicYear,
    newAcademicYear: targetSection.academicYear || newAcademicYear,
    students,
    intendedStudentIds: demotionTarget.intendedStudentIds,
    historyRows: demotionTarget.historyRows,
    mismatchedSemesterCount,
    sourceGroup,
    restoredGroup,
    targetTeacher,
    resolvedCode: targetSection.code,
  };
};

export const previewSectionSemesterMove = async (params) => {
  const plan = await prepareProgressionPlan({
    ...params,
    allowUnassignedTg: true, // Preview reports missing TG gracefully instead of throwing
  });

  const tgTeacher = plan.targetTeacher;
  const tgName = tgTeacher?.user?.name || null;
  const tgEmail = tgTeacher?.user?.email || null;
  const tgMissingOnCrossYearPromote = plan.mode === 'CROSS_YEAR_PROMOTE' && !tgTeacher;

  return {
    mode: plan.mode,
    operationType: plan.operationType,
    sourceSection: {
      _id: plan.sourceSection._id,
      name: plan.sourceSection.name,
      code: plan.sourceSection.code,
      semester: plan.currentSem,
      year: plan.prevYear,
      academicYear: plan.prevAcademicYear,
      batchKey: plan.batchKey,
    },
    destination: {
      sectionId: plan.destinationSection?._id || null,
      code: plan.resolvedCode,
      name: plan.destinationSection?.name || `Section ${plan.letter}`,
      semester: plan.newSemester,
      year: plan.newYear,
      academicYear: plan.newAcademicYear,
      batchKey: plan.batchKey,
      willCreateSection: plan.willCreateDestination,
      replicatedSectionsCount: plan.replicatedSiblings.length,
    },
    affectedStudents: plan.intendedStudentIds.length,
    mismatchedSemesterCount: plan.mismatchedSemesterCount,
    tgAssignment: {
      teacherId: tgTeacher?._id || null,
      name: tgName,
      email: tgEmail,
      requiresSelection: tgMissingOnCrossYearPromote,
      status: tgTeacher
        ? `Will assign TG: ${tgName || tgEmail}`
        : plan.mode === 'CROSS_YEAR_PROMOTE'
          ? 'No active TG found for target section (select a TG or confirm HOD-direct routing)'
          : 'No TG assigned (HOD direct routing)',
    },
  };
};

export const executeSectionSemesterMove = async ({
  sectionId,
  direction,
  targetSemester,
  tgId = null,
  allowUnassignedTg = false,
  actorUser = null,
}) => {
  const lockKey = String(sectionId);
  if (inFlightSectionLocks.has(lockKey)) {
    throw ApiError.conflict('A semester progression update for this section is already in progress. Please wait.');
  }
  inFlightSectionLocks.add(lockKey);

  try {
    const plan = await prepareProgressionPlan({
      sectionId,
      direction,
      targetSemester,
      tgId,
      allowUnassignedTg,
      actorUser,
    });

    const movementBatchId = randomUUID();
    const now = new Date();
    const actorId = actorUser?._id || actorUser?.id || null;

    const outcome = await runWithOptionalTransaction(async (session) => {
      let finalDestinationSection = plan.destinationSection;
      let finalDestinationGroup = null;

      if (plan.mode === 'IN_PLACE') {
        plan.sourceSection.code = plan.resolvedCode;
        plan.sourceSection.semester = plan.newSemester;
        plan.sourceSection.year = plan.newYear;
        plan.sourceSection.academicYear = plan.newAcademicYear;
        plan.sourceSection.batchKey = plan.batchKey;
        await plan.sourceSection.save(session ? { session } : undefined);
        finalDestinationSection = plan.sourceSection;

        await attachSession(
          Student.updateMany(
            { _id: { $in: plan.intendedStudentIds } },
            { $set: { semester: plan.newSemester, academicYear: plan.newAcademicYear } }
          ),
          session
        );

        if (plan.sourceGroup) {
          plan.sourceGroup.semester = plan.newSemester;
          plan.sourceGroup.academicYear = plan.newAcademicYear;
          if (plan.targetTeacher && plan.sourceGroup.tg?.toString() !== plan.targetTeacher._id.toString()) {
            plan.sourceGroup.tg = plan.targetTeacher._id;
          }
          plan.sourceGroup.students = plan.intendedStudentIds;
          await plan.sourceGroup.save(session ? { session } : undefined);
          finalDestinationGroup = plan.sourceGroup;
        } else if (plan.targetTeacher) {
          const [created] = await MentorGroup.create(
            [{
              department: plan.secDeptId,
              tg: plan.targetTeacher._id,
              academicYear: plan.newAcademicYear,
              semester: plan.newSemester,
              section: plan.sourceSection._id,
              students: plan.intendedStudentIds,
              isActive: true,
              isHistorical: false,
            }],
            session ? { session } : undefined
          );
          finalDestinationGroup = created;
          await attachSession(
            Student.updateMany(
              { _id: { $in: plan.intendedStudentIds } },
              { $set: { mentorGroup: created._id } }
            ),
            session
          );
          await attachSession(
            Teacher.findByIdAndUpdate(plan.targetTeacher._id, { $set: { isTG: true } }),
            session
          );
        }
      } else if (plan.mode === 'CROSS_YEAR_PROMOTE') {
        // Keep sourceSection historical metadata accurate without mutating its semester/year!
        if (!plan.sourceSection.batchKey || !plan.sourceSection.academicYear) {
          plan.sourceSection.batchKey = plan.batchKey;
          plan.sourceSection.academicYear = plan.prevAcademicYear;
          await plan.sourceSection.save(session ? { session } : undefined);
        }

        if (!finalDestinationSection) {
          const [createdDest] = await Section.create(
            [{
              department: plan.secDeptId,
              year: plan.newYear,
              semester: plan.newSemester,
              name: `Section ${plan.letter}`,
              code: plan.resolvedCode,
              capacity: plan.sourceSection.capacity || 90,
              academicYear: plan.newAcademicYear,
              batchKey: plan.batchKey,
            }],
            session ? { session } : undefined
          );
          finalDestinationSection = createdDest;
        } else {
          finalDestinationSection.year = plan.newYear;
          finalDestinationSection.semester = plan.newSemester;
          finalDestinationSection.academicYear = plan.newAcademicYear;
          finalDestinationSection.batchKey = plan.batchKey;
          await finalDestinationSection.save(session ? { session } : undefined);
        }

        // Replicate missing sibling sections for the promoted academic year/batch
        for (const sib of plan.replicatedSiblings) {
          const sibCode = await buildUniqueSectionCode({
            departmentId: plan.secDeptId,
            departmentCode: plan.deptCode,
            letter: sib.letter,
            batchKey: sib.batchKey,
            targetSemester: plan.newSemester,
          });
          await Section.create(
            [{
              department: plan.secDeptId,
              year: plan.newYear,
              semester: plan.newSemester,
              name: `Section ${sib.letter}`,
              code: sibCode,
              capacity: sib.capacity,
              academicYear: plan.newAcademicYear,
              batchKey: sib.batchKey,
            }],
            session ? { session } : undefined
          );
        }

        // Archive previous academic year MentorGroups on destinationSection (if any)
        await attachSession(
          MentorGroup.updateMany(
            {
              section: finalDestinationSection._id,
              academicYear: { $ne: plan.newAcademicYear },
              isActive: true,
            },
            { $set: { isActive: false, isHistorical: true, archivedAt: now } }
          ),
          session
        );

        if (plan.targetTeacher) {
          // Ensure targetTeacher isn't holding duplicate active groups on a different section in the same academicYear
          await attachSession(
            MentorGroup.updateMany(
              {
                tg: plan.targetTeacher._id,
                academicYear: plan.newAcademicYear,
                section: { $ne: finalDestinationSection._id },
                isActive: true,
              },
              { $set: { isActive: false, isHistorical: true, archivedAt: now } }
            ),
            session
          );

          finalDestinationGroup = await attachSession(
            MentorGroup.findOneAndUpdate(
              { section: finalDestinationSection._id, academicYear: plan.newAcademicYear },
              {
                $set: {
                  department: plan.secDeptId,
                  tg: plan.targetTeacher._id,
                  semester: plan.newSemester,
                  isActive: true,
                  isHistorical: false,
                  archivedAt: null,
                },
                $setOnInsert: { section: finalDestinationSection._id, students: [] },
              },
              { returnDocument: 'after', upsert: true, setDefaultsOnInsert: true }
            ),
            session
          );

          if (plan.intendedStudentIds.length > 0) {
            await attachSession(
              MentorGroup.findByIdAndUpdate(finalDestinationGroup._id, {
                $addToSet: { students: { $each: plan.intendedStudentIds } },
              }),
              session
            );
          }

          await attachSession(
            Teacher.findByIdAndUpdate(plan.targetTeacher._id, { $set: { isTG: true } }),
            session
          );
        }

        // Mark source section's MentorGroup historical (preserving its TG & historical roster)
        await attachSession(
          MentorGroup.updateMany(
            { section: plan.sourceSection._id, isActive: true },
            { $set: { isActive: false, isHistorical: true, archivedAt: now } }
          ),
          session
        );

        if (plan.intendedStudentIds.length > 0) {
          await attachSession(
            Student.updateMany(
              { _id: { $in: plan.intendedStudentIds } },
              {
                $set: {
                  section: finalDestinationSection._id,
                  semester: plan.newSemester,
                  academicYear: plan.newAcademicYear,
                  mentorGroup: finalDestinationGroup?._id || null,
                },
              }
            ),
            session
          );
        }
      } else {
        // CROSS_YEAR_DEMOTE: move students back to original batch section & restore TG/MentorGroup
        if (plan.restoredGroup || plan.targetTeacher) {
          await attachSession(
            MentorGroup.updateMany(
              {
                section: finalDestinationSection._id,
                isActive: true,
                ...(plan.restoredGroup ? { _id: { $ne: plan.restoredGroup._id } } : {}),
              },
              { $set: { isActive: false, isHistorical: true, archivedAt: now } }
            ),
            session
          );

          if (plan.restoredGroup) {
            plan.restoredGroup.isActive = true;
            plan.restoredGroup.isHistorical = false;
            plan.restoredGroup.archivedAt = null;
            plan.restoredGroup.semester = plan.newSemester;
            if (plan.targetTeacher) plan.restoredGroup.tg = plan.targetTeacher._id;
            await plan.restoredGroup.save(session ? { session } : undefined);
            finalDestinationGroup = plan.restoredGroup;
          } else if (plan.targetTeacher) {
            finalDestinationGroup = await attachSession(
              MentorGroup.findOneAndUpdate(
                { section: finalDestinationSection._id, academicYear: plan.newAcademicYear },
                {
                  $set: {
                    department: plan.secDeptId,
                    tg: plan.targetTeacher._id,
                    semester: plan.newSemester,
                    isActive: true,
                    isHistorical: false,
                    archivedAt: null,
                  },
                  $setOnInsert: { section: finalDestinationSection._id, students: [] },
                },
                { returnDocument: 'after', upsert: true, setDefaultsOnInsert: true }
              ),
              session
            );
          }

          if (finalDestinationGroup && plan.intendedStudentIds.length > 0) {
            await attachSession(
              MentorGroup.findByIdAndUpdate(finalDestinationGroup._id, {
                $addToSet: { students: { $each: plan.intendedStudentIds } },
              }),
              session
            );
          }
          if (plan.targetTeacher) {
            await attachSession(
              Teacher.findByIdAndUpdate(plan.targetTeacher._id, { $set: { isTG: true } }),
              session
            );
          }
        }

        // Archive the Year above MentorGroup where students were mistakenly promoted
        await attachSession(
          MentorGroup.updateMany(
            { section: plan.sourceSection._id, isActive: true },
            { $set: { isActive: false, isHistorical: true, archivedAt: now } }
          ),
          session
        );

        if (plan.intendedStudentIds.length > 0) {
          await attachSession(
            Student.updateMany(
              { _id: { $in: plan.intendedStudentIds } },
              {
                $set: {
                  section: finalDestinationSection._id,
                  semester: plan.newSemester,
                  academicYear: plan.newAcademicYear,
                  mentorGroup: finalDestinationGroup?._id || null,
                },
              }
            ),
            session
          );
        }

        if (plan.historyRows?.length > 0) {
          await attachSession(
            StudentMovementHistory.updateMany(
              { _id: { $in: plan.historyRows.map((h) => h._id) } },
              { $set: { revertedAt: now } }
            ),
            session
          );
        }
      }

      // Persist immutable StudentMovementHistory records (including section-level entry when 0 students)
      const historyPayloads = plan.intendedStudentIds.length > 0
        ? plan.intendedStudentIds.map((studentId) => ({
            movementBatchId,
            student: studentId,
            department: plan.secDeptId,
            batchKey: plan.batchKey,
            sourceSection: plan.sourceSection._id,
            destinationSection: finalDestinationSection._id,
            previousSemester: plan.currentSem,
            newSemester: plan.newSemester,
            previousYear: plan.prevYear,
            newYear: plan.newYear,
            previousAcademicYear: plan.prevAcademicYear,
            newAcademicYear: plan.newAcademicYear,
            previousMentorGroup: plan.sourceGroup?._id || null,
            newMentorGroup: finalDestinationGroup?._id || null,
            operationType: plan.operationType,
            actor: actorId,
          }))
        : [{
            movementBatchId,
            student: null,
            department: plan.secDeptId,
            batchKey: plan.batchKey,
            sourceSection: plan.sourceSection._id,
            destinationSection: finalDestinationSection._id,
            previousSemester: plan.currentSem,
            newSemester: plan.newSemester,
            previousYear: plan.prevYear,
            newYear: plan.newYear,
            previousAcademicYear: plan.prevAcademicYear,
            newAcademicYear: plan.newAcademicYear,
            previousMentorGroup: plan.sourceGroup?._id || null,
            newMentorGroup: finalDestinationGroup?._id || null,
            operationType: plan.operationType,
            actor: actorId,
          }];

      await StudentMovementHistory.insertMany(historyPayloads, session ? { session } : undefined);

      await AuditLog.create(
        [{
          actor: actorId,
          action: plan.operationType === 'PROMOTE' ? 'PROMOTE_SECTION_SEMESTER' : 'DEMOTE_SECTION_SEMESTER',
          entityType: 'Section',
          entityId: finalDestinationSection._id,
          before: {
            sectionId: plan.sourceSection._id,
            sectionCode: plan.sourceSection.code,
            semester: plan.currentSem,
            year: plan.prevYear,
            academicYear: plan.prevAcademicYear,
            batchKey: plan.batchKey,
          },
          after: {
            sectionId: finalDestinationSection._id,
            semester: plan.newSemester,
            year: plan.newYear,
            academicYear: plan.newAcademicYear,
            batchKey: plan.batchKey,
            destinationSection: finalDestinationSection.code,
            destinationMentorGroup: finalDestinationGroup?._id || null,
            affectedStudents: plan.intendedStudentIds.length,
            sectionCode: finalDestinationSection.code,
            sectionName: finalDestinationSection.name,
            movementBatchId,
            replicatedSiblings: plan.replicatedSiblings.length,
          },
        }],
        session ? { session } : undefined
      );

      return { finalDestinationSection, finalDestinationGroup };
    });

    const classTabTitle = getClassTabTitle({
      semester: plan.newSemester,
      sectionName: outcome.finalDestinationSection.name,
      sectionCode: outcome.finalDestinationSection.code,
    });
    try {
      await enqueueSheetsSync({
        operation: 'ENSURE_CLASS_TABS',
        recordId: classTabTitle,
        payload: { classTabTitle },
      });
    } catch (error) {
      console.error(`[Google Sheets Sync Error] Could not queue section tabs ${classTabTitle}:`, error.message);
    }

    const affectedStudents = plan.intendedStudentIds.length;
    const tgLabel = plan.targetTeacher?.user?.name || (plan.targetTeacher ? 'assigned TG' : 'HOD direct routing');
    return {
      section: outcome.finalDestinationSection,
      sourceSection: plan.sourceSection,
      previousSemester: plan.currentSem,
      newSemester: plan.newSemester,
      previousYear: plan.prevYear,
      newYear: plan.newYear,
      academicYear: plan.newAcademicYear,
      batchKey: plan.batchKey,
      operationType: plan.operationType,
      movementBatchId,
      destinationMentorGroup: outcome.finalDestinationGroup?._id || null,
      affectedStudents,
      replicatedSectionsCount: plan.replicatedSiblings.length,
      message: `${affectedStudents} student(s) moved from Semester ${plan.currentSem} to Semester ${plan.newSemester} (Year ${plan.newYear}, ${plan.newAcademicYear}) in ${outcome.finalDestinationSection.code || outcome.finalDestinationSection.name} (${tgLabel}).`,
    };
  } finally {
    inFlightSectionLocks.delete(lockKey);
  }
};

export const ensurePairedStaticSection = async ({ section, departmentCode, academicYear = '' }) => {
  if (!section) return null;
  const currentSem = Number(section.semester);
  if (!Number.isInteger(currentSem) || currentSem < 1 || currentSem > 8) return null;

  const pairedSem = currentSem % 2 === 1 ? currentSem + 1 : currentSem - 1;
  const pairedYear = Math.ceil(pairedSem / 2);
  const secDeptId = section.department?._id || section.department;
  const letter = getSectionLetter(section);
  const identity = getSectionIdentity(section);

  const existingInPaired = await Section.find({
    department: secDeptId,
    semester: pairedSem,
  }).lean();
  const alreadyExists = existingInPaired.find((candidate) => (
    letter
      ? getSectionLetter(candidate) === letter
      : getSectionIdentity(candidate) === identity
  ));
  if (alreadyExists) return alreadyExists;

  const deptCode = String(departmentCode || 'CSE').toUpperCase().trim();
  const cleanLabel = letter || section.name?.replace(/^Section\s*/i, '').trim() || identity;
  const pairedCode = await buildUniqueSectionCode({
    departmentId: secDeptId,
    departmentCode: deptCode,
    letter: cleanLabel,
    batchKey: section.batchKey || '',
    targetSemester: pairedSem,
  });

  return Section.create({
    department: secDeptId,
    year: pairedYear,
    semester: pairedSem,
    name: `Section ${cleanLabel}`,
    code: pairedCode,
    capacity: section.capacity || 90,
    academicYear: academicYear || section.academicYear || '',
    batchKey: section.batchKey || '',
  });
};

const prepareWholeSemesterPlan = async ({
  departmentId = null,
  sourceSemester,
  direction,
  targetSemester,
  tgMappings = {},
  allowUnassignedTg = false,
  actorUser = null,
}) => {
  let resolvedDeptId = departmentId;
  if (actorUser?.role === 'HOD' && actorUser.departmentId) {
    if (resolvedDeptId && resolvedDeptId.toString() !== actorUser.departmentId.toString()) {
      throw ApiError.forbidden('Forbidden: Cannot move semesters in another department');
    }
    resolvedDeptId = actorUser.departmentId;
  }

  let departmentDoc = resolvedDeptId ? await Department.findById(resolvedDeptId).lean() : null;
  if (!departmentDoc && !resolvedDeptId) {
    departmentDoc = (await Department.findOne({ code: 'CSE' }).lean()) || (await Department.findOne().lean());
    resolvedDeptId = departmentDoc?._id || null;
  }
  if (!departmentDoc || !resolvedDeptId) {
    throw ApiError.notFound('Department not found');
  }
  const deptCode = String(departmentDoc.code || 'CSE').toUpperCase().trim();

  const transition = resolveTransitionTarget({
    currentSemester: sourceSemester,
    direction,
    targetSemester,
  });

  const sourceSections = await Section.find({
    department: resolvedDeptId,
    semester: transition.currentSem,
  }).sort({ name: 1, code: 1 });

  if (sourceSections.length === 0) {
    throw ApiError.notFound(`No sections found in Semester ${transition.currentSem} for ${deptCode}.`);
  }

  const destSections = await Section.find({
    department: resolvedDeptId,
    semester: transition.newSemester,
  }).sort({ name: 1, code: 1 });

  const destSectionIds = destSections.map((s) => s._id);
  const destOccupiedCount = destSectionIds.length > 0
    ? await Student.countDocuments({ section: { $in: destSectionIds } })
    : 0;

  const defaultAcademicYear = await getDefaultAcademicYear();
  const mappings = [];
  const overlappingSections = [];
  let totalAffectedStudents = 0;
  let totalMismatchedStudents = 0;
  let willCreateSectionsCount = 0;

  const usedDestIds = new Set();

  for (const srcSec of sourceSections) {
    const letter = getSectionLetter(srcSec) || getSectionIdentity(srcSec);
    const students = await Student.find({ section: srcSec._id })
      .select('_id user rollNumber semester enrollmentYear batch mentorGroup academicYear');
    const mismatchedCount = students.filter((s) => Number(s.semester) !== transition.currentSem).length;
    totalAffectedStudents += students.length;
    totalMismatchedStudents += mismatchedCount;

    const sourceGroup = await MentorGroup.findOne({
      section: srcSec._id,
      isActive: true,
      isHistorical: { $ne: true },
    }).populate({ path: 'tg', populate: { path: 'user', select: 'name email' } });

    const prevAcademicYear = srcSec.academicYear || sourceGroup?.academicYear || defaultAcademicYear;
    const newAcademicYear = shiftAcademicYear(
      prevAcademicYear,
      transition.yearChanged ? (transition.isPromotion ? 1 : -1) : 0
    );
    const batchKey = deriveBatchKey({
      section: srcSec,
      students,
      academicYear: prevAcademicYear,
      year: transition.prevYear,
    });

    // Match static counterpart section by section letter/identity
    let destSec = destSections.find((candidate) => (
      !usedDestIds.has(String(candidate._id))
      && (getSectionLetter(candidate) || getSectionIdentity(candidate)) === letter
    )) || null;
    if (destSec) {
      usedDestIds.add(String(destSec._id));
    }

    const willCreateDest = !destSec;
    if (willCreateDest) willCreateSectionsCount += 1;

    const resolvedDestCode = destSec
      ? destSec.code
      : await buildUniqueSectionCode({
          departmentId: resolvedDeptId,
          departmentCode: deptCode,
          letter,
          batchKey,
          targetSemester: transition.newSemester,
        });

    let destGroup = null;
    let destStudentCount = 0;
    if (destSec) {
      destStudentCount = await Student.countDocuments({ section: destSec._id });
      destGroup = await MentorGroup.findOne({
        section: destSec._id,
        academicYear: newAcademicYear,
        isActive: true,
        isHistorical: { $ne: true },
      }).populate({ path: 'tg', populate: { path: 'user', select: 'name email' } });
    }

    const isOverlapping = students.length > 0 && destStudentCount > 0;
    if (isOverlapping) {
      overlappingSections.push({
        letter,
        sourceCode: srcSec.code,
        destinationCode: destSec.code,
        sourceCount: students.length,
        destCount: destStudentCount,
      });
    }

    // Resolve target TG
    const overrideTgId = tgMappings?.[letter] || tgMappings?.[String(srcSec._id)] || null;
    let targetTeacher = overrideTgId
      ? await resolveExplicitTeacher({ tgId: overrideTgId, departmentId: resolvedDeptId })
      : null;
    let historyRows = [];
    let restoredGroup = null;

    if (!transition.yearChanged) {
      targetTeacher = targetTeacher || sourceGroup?.tg || destGroup?.tg || null;
    } else if (transition.isPromotion) {
      targetTeacher = targetTeacher || destGroup?.tg || null;
      if (!targetTeacher) {
        targetTeacher = await resolveLegacyDepartmentTg({
          deptCode,
          newYear: transition.newYear,
          letter,
          departmentId: resolvedDeptId,
        });
      }
    } else {
      const recentHist = await StudentMovementHistory.find({
        destinationSection: srcSec._id,
        newSemester: transition.currentSem,
        operationType: 'PROMOTE',
        revertedAt: null,
      })
        .sort({ createdAt: -1 })
        .lean();
      if (recentHist.length > 0) {
        const batchId = recentHist[0].movementBatchId;
        historyRows = recentHist.filter((h) => h.movementBatchId === batchId);
        const histGroupId = historyRows[0].previousMentorGroup || null;
        if (histGroupId) {
          restoredGroup = await MentorGroup.findById(histGroupId)
            .populate({ path: 'tg', populate: { path: 'user', select: 'name email' } });
        }
      }
      if (!restoredGroup && destSec) {
        restoredGroup = await MentorGroup.findOne({
          section: destSec._id,
          academicYear: newAcademicYear,
        })
          .sort({ updatedAt: -1 })
          .populate({ path: 'tg', populate: { path: 'user', select: 'name email' } });
      }
      targetTeacher = targetTeacher || restoredGroup?.tg || null;
    }

    mappings.push({
      letter,
      sourceSection: srcSec,
      destinationSection: destSec,
      willCreateDest,
      resolvedDestCode,
      students,
      studentIds: students.map((s) => s._id),
      destStudentCount,
      isOverlapping,
      mismatchedCount,
      sourceGroup,
      destGroup,
      restoredGroup,
      historyRows,
      targetTeacher,
      prevAcademicYear,
      newAcademicYear,
      batchKey,
    });
  }

  const populatedMappings = mappings.filter((m) => m.studentIds.length > 0);
  const tgValidationTargets = populatedMappings.length > 0 ? populatedMappings : mappings;
  const missingTgSectionsCount = transition.yearChanged && transition.isPromotion
    ? tgValidationTargets.filter((m) => !m.targetTeacher).length
    : 0;

  return {
    ...transition,
    departmentId: resolvedDeptId,
    deptCode,
    sourceSectionsCount: sourceSections.length,
    existingDestinationSectionsCount: destSections.length,
    destOccupiedCount,
    overlappingSections,
    willCreateSectionsCount,
    totalAffectedStudents,
    totalMismatchedStudents,
    missingTgSectionsCount,
    mappings,
  };
};

export const previewWholeSemesterMove = async (params) => {
  const plan = await prepareWholeSemesterPlan({ ...params, allowUnassignedTg: true });
  const isBlocked = plan.overlappingSections.length > 0;
  const overlapDetails = plan.overlappingSections
    .map((o) => `Section ${o.letter} (${o.sourceCount} in Sem ${plan.currentSem} & ${o.destCount} in Sem ${plan.newSemester})`)
    .join(', ');
  const blockingReason = isBlocked
    ? `Cannot ${plan.operationType === 'PROMOTE' ? 'promote' : 'demote'} Semester ${plan.currentSem} to Semester ${plan.newSemester}: overlapping students exist in ${overlapDetails}. Move overlapping section(s) in Semester ${plan.newSemester} first so batches never mix.`
    : null;

  return {
    mode: 'WHOLE_SEMESTER',
    operationType: plan.operationType,
    yearChanged: plan.yearChanged,
    departmentCode: plan.deptCode,
    sourceSemester: plan.currentSem,
    destinationSemester: plan.newSemester,
    sourceYear: plan.prevYear,
    destinationYear: plan.newYear,
    totalSections: plan.sourceSectionsCount,
    destinationStaticSectionsCount: Math.max(plan.sourceSectionsCount, plan.existingDestinationSectionsCount),
    willCreateSectionsCount: plan.willCreateSectionsCount,
    affectedStudents: plan.totalAffectedStudents,
    mismatchedSemesterCount: plan.totalMismatchedStudents,
    destOccupiedCount: plan.destOccupiedCount,
    overlappingSections: plan.overlappingSections,
    canProceed: !isBlocked,
    blockingReason,
    requiresTgConfirmation: plan.yearChanged && plan.isPromotion && plan.missingTgSectionsCount > 0,
    missingTgSectionsCount: plan.missingTgSectionsCount,
    sections: plan.mappings.map((m) => ({
      letter: m.letter,
      sourceSectionId: m.sourceSection._id,
      sourceCode: m.sourceSection.code,
      sourceName: m.sourceSection.name,
      destinationSectionId: m.destinationSection?._id || null,
      destinationCode: m.resolvedDestCode,
      willCreate: m.willCreateDest,
      studentCount: m.students.length,
      destStudentCount: m.destStudentCount,
      isOverlapping: m.isOverlapping,
      batchKey: m.batchKey,
      prevAcademicYear: m.prevAcademicYear,
      newAcademicYear: m.newAcademicYear,
      tgTeacherId: m.targetTeacher?._id || null,
      tgName: m.targetTeacher?.user?.name || null,
      tgEmail: m.targetTeacher?.user?.email || null,
    })),
  };
};

export const executeWholeSemesterMove = async ({
  departmentId = null,
  sourceSemester,
  direction,
  targetSemester,
  tgMappings = {},
  allowUnassignedTg = false,
  actorUser = null,
}) => {
  const plan = await prepareWholeSemesterPlan({
    departmentId,
    sourceSemester,
    direction,
    targetSemester,
    tgMappings,
    allowUnassignedTg,
    actorUser,
  });

  const lockKey = `WHOLE_SEM:${plan.departmentId}:${plan.currentSem}->${plan.newSemester}`;
  if (inFlightSectionLocks.has(lockKey)) {
    throw ApiError.conflict(`A semester move for Semester ${plan.currentSem} is already in progress.`);
  }
  inFlightSectionLocks.add(lockKey);

  try {
    if (plan.overlappingSections.length > 0) {
      const overlapDetails = plan.overlappingSections
        .map((o) => `Section ${o.letter} (${o.sourceCount} in Sem ${plan.currentSem} & ${o.destCount} in Sem ${plan.newSemester})`)
        .join(', ');
      throw ApiError.conflict(
        `Cannot ${plan.operationType === 'PROMOTE' ? 'promote' : 'demote'} Semester ${plan.currentSem} to Semester ${plan.newSemester}: overlapping students exist in ${overlapDetails}. Move overlapping section(s) in Semester ${plan.newSemester} first so batches never mix.`
      );
    }

    if (plan.yearChanged && plan.isPromotion && plan.missingTgSectionsCount > 0 && !allowUnassignedTg) {
      const populatedOrAll = plan.totalAffectedStudents > 0
        ? plan.mappings.filter((m) => m.studentIds.length > 0 && !m.targetTeacher)
        : plan.mappings.filter((m) => !m.targetTeacher);
      const missingLetters = populatedOrAll.map((m) => m.letter).join(', ');
      throw ApiError.notFound(
        `No active Tutor Guardian (TG) found for Year ${plan.newYear} section(s): ${missingLetters}. Select TGs or enable HOD-direct routing before promoting.`
      );
    }

    const movementBatchId = randomUUID();
    const now = new Date();
    const actorId = actorUser?._id || actorUser?.id || null;

    const movedResults = await runWithOptionalTransaction(async (session) => {
      const perSectionResults = [];
      const historyPayloads = [];

      for (const m of plan.mappings) {
        // Non-overlapping preservation: if this source section is empty (0 students) while
        // the destination section already holds active students from another batch, skip
        // modifying that destination section or its active MentorGroup/TG.
        if (m.studentIds.length === 0 && m.destStudentCount > 0 && m.destinationSection) {
          perSectionResults.push({
            letter: m.letter,
            sourceSectionId: m.sourceSection._id,
            destinationSection: m.destinationSection,
            affectedStudents: 0,
            preservedOccupiedDestination: true,
          });
          continue;
        }

        // Keep source section static in source semester!
        let destSection = m.destinationSection;
        if (!destSection) {
          const [createdDest] = await Section.create(
            [{
              department: plan.departmentId,
              year: plan.newYear,
              semester: plan.newSemester,
              name: `Section ${m.letter}`,
              code: m.resolvedDestCode,
              capacity: m.sourceSection.capacity || 90,
              academicYear: m.newAcademicYear,
              batchKey: m.batchKey,
            }],
            session ? { session } : undefined
          );
          destSection = createdDest;
        } else {
          destSection.year = plan.newYear;
          destSection.semester = plan.newSemester;
          destSection.academicYear = m.newAcademicYear;
          destSection.batchKey = m.batchKey;
          await destSection.save(session ? { session } : undefined);
        }

        let finalDestGroup = null;

        if (!plan.yearChanged) {
          // Same-year cut-and-paste: keep the same year's TG/MentorGroup, move pointer to destSection!
          if (m.sourceGroup) {
            await attachSession(
              MentorGroup.updateMany(
                {
                  section: destSection._id,
                  isActive: true,
                  _id: { $ne: m.sourceGroup._id },
                },
                { $set: { isActive: false, isHistorical: true, archivedAt: now } }
              ),
              session
            );
            m.sourceGroup.section = destSection._id;
            m.sourceGroup.semester = plan.newSemester;
            m.sourceGroup.academicYear = m.newAcademicYear;
            if (m.targetTeacher && m.sourceGroup.tg?.toString() !== m.targetTeacher._id.toString()) {
              m.sourceGroup.tg = m.targetTeacher._id;
            }
            m.sourceGroup.students = m.studentIds;
            await m.sourceGroup.save(session ? { session } : undefined);
            finalDestGroup = m.sourceGroup;
          } else if (m.targetTeacher) {
            finalDestGroup = await attachSession(
              MentorGroup.findOneAndUpdate(
                { section: destSection._id, academicYear: m.newAcademicYear },
                {
                  $set: {
                    department: plan.departmentId,
                    tg: m.targetTeacher._id,
                    semester: plan.newSemester,
                    students: m.studentIds,
                    isActive: true,
                    isHistorical: false,
                    archivedAt: null,
                  },
                },
                { returnDocument: 'after', upsert: true, setDefaultsOnInsert: true }
              ),
              session
            );
          }
        } else if (plan.isPromotion) {
          // Cross-year promotion: preserve source year's historical MentorGroup & assign new year's TG
          await attachSession(
            MentorGroup.updateMany(
              { section: destSection._id, academicYear: { $ne: m.newAcademicYear }, isActive: true },
              { $set: { isActive: false, isHistorical: true, archivedAt: now } }
            ),
            session
          );

          if (m.targetTeacher) {
            await attachSession(
              MentorGroup.updateMany(
                {
                  tg: m.targetTeacher._id,
                  academicYear: m.newAcademicYear,
                  section: { $ne: destSection._id },
                  isActive: true,
                },
                { $set: { isActive: false, isHistorical: true, archivedAt: now } }
              ),
              session
            );
            finalDestGroup = await attachSession(
              MentorGroup.findOneAndUpdate(
                { section: destSection._id, academicYear: m.newAcademicYear },
                {
                  $set: {
                    department: plan.departmentId,
                    tg: m.targetTeacher._id,
                    semester: plan.newSemester,
                    isActive: true,
                    isHistorical: false,
                    archivedAt: null,
                  },
                  $setOnInsert: { section: destSection._id, students: [] },
                },
                { returnDocument: 'after', upsert: true, setDefaultsOnInsert: true }
              ),
              session
            );
            if (m.studentIds.length > 0) {
              await attachSession(
                MentorGroup.findByIdAndUpdate(finalDestGroup._id, {
                  $addToSet: { students: { $each: m.studentIds } },
                }),
                session
              );
            }
            await attachSession(
              Teacher.findByIdAndUpdate(m.targetTeacher._id, { $set: { isTG: true } }),
              session
            );
          }

          await attachSession(
            MentorGroup.updateMany(
              { section: m.sourceSection._id, isActive: true },
              { $set: { isActive: false, isHistorical: true, archivedAt: now } }
            ),
            session
          );
        } else {
          // Cross-year demotion: restore previous year's MentorGroup & archive current year group
          if (m.restoredGroup || m.targetTeacher) {
            await attachSession(
              MentorGroup.updateMany(
                {
                  section: destSection._id,
                  isActive: true,
                  ...(m.restoredGroup ? { _id: { $ne: m.restoredGroup._id } } : {}),
                },
                { $set: { isActive: false, isHistorical: true, archivedAt: now } }
              ),
              session
            );
            if (m.restoredGroup) {
              m.restoredGroup.isActive = true;
              m.restoredGroup.isHistorical = false;
              m.restoredGroup.archivedAt = null;
              m.restoredGroup.semester = plan.newSemester;
              if (m.targetTeacher) m.restoredGroup.tg = m.targetTeacher._id;
              await m.restoredGroup.save(session ? { session } : undefined);
              finalDestGroup = m.restoredGroup;
            } else if (m.targetTeacher) {
              finalDestGroup = await attachSession(
                MentorGroup.findOneAndUpdate(
                  { section: destSection._id, academicYear: m.newAcademicYear },
                  {
                    $set: {
                      department: plan.departmentId,
                      tg: m.targetTeacher._id,
                      semester: plan.newSemester,
                      isActive: true,
                      isHistorical: false,
                      archivedAt: null,
                    },
                    $setOnInsert: { section: destSection._id, students: [] },
                  },
                  { returnDocument: 'after', upsert: true, setDefaultsOnInsert: true }
                ),
                session
              );
            }
            if (finalDestGroup && m.studentIds.length > 0) {
              await attachSession(
                MentorGroup.findByIdAndUpdate(finalDestGroup._id, {
                  $addToSet: { students: { $each: m.studentIds } },
                }),
                session
              );
            }
          }

          await attachSession(
            MentorGroup.updateMany(
              { section: m.sourceSection._id, isActive: true },
              { $set: { isActive: false, isHistorical: true, archivedAt: now } }
            ),
            session
          );

          if (m.historyRows?.length > 0) {
            await attachSession(
              StudentMovementHistory.updateMany(
                { _id: { $in: m.historyRows.map((h) => h._id) } },
                { $set: { revertedAt: now } }
              ),
              session
            );
          }
        }

        // Cut-and-paste students into destination static section (0 left in source section!)
        if (m.studentIds.length > 0) {
          await attachSession(
            Student.updateMany(
              { _id: { $in: m.studentIds } },
              {
                $set: {
                  section: destSection._id,
                  semester: plan.newSemester,
                  academicYear: m.newAcademicYear,
                  mentorGroup: finalDestGroup?._id || null,
                },
              }
            ),
            session
          );
          for (const studentId of m.studentIds) {
            historyPayloads.push({
              movementBatchId,
              student: studentId,
              department: plan.departmentId,
              batchKey: m.batchKey,
              sourceSection: m.sourceSection._id,
              destinationSection: destSection._id,
              previousSemester: plan.currentSem,
              newSemester: plan.newSemester,
              previousYear: plan.prevYear,
              newYear: plan.newYear,
              previousAcademicYear: m.prevAcademicYear,
              newAcademicYear: m.newAcademicYear,
              previousMentorGroup: m.sourceGroup?._id || null,
              newMentorGroup: finalDestGroup?._id || null,
              operationType: plan.operationType,
              actor: actorId,
            });
          }
        } else {
          historyPayloads.push({
            movementBatchId,
            student: null,
            department: plan.departmentId,
            batchKey: m.batchKey,
            sourceSection: m.sourceSection._id,
            destinationSection: destSection._id,
            previousSemester: plan.currentSem,
            newSemester: plan.newSemester,
            previousYear: plan.prevYear,
            newYear: plan.newYear,
            previousAcademicYear: m.prevAcademicYear,
            newAcademicYear: m.newAcademicYear,
            previousMentorGroup: m.sourceGroup?._id || null,
            newMentorGroup: finalDestGroup?._id || null,
            operationType: plan.operationType,
            actor: actorId,
          });
        }

        perSectionResults.push({
          letter: m.letter,
          sourceSectionId: m.sourceSection._id,
          destinationSection: destSection,
          affectedStudents: m.studentIds.length,
        });
      }

      if (historyPayloads.length > 0) {
        await StudentMovementHistory.insertMany(historyPayloads, session ? { session } : undefined);
      }

      await AuditLog.create(
        [{
          actor: actorId,
          action: plan.operationType === 'PROMOTE' ? 'PROMOTE_SEMESTER' : 'DEMOTE_SEMESTER',
          entityType: 'Department',
          entityId: plan.departmentId,
          before: { semester: plan.currentSem, year: plan.prevYear, sections: plan.sourceSectionsCount },
          after: {
            semester: plan.newSemester,
            year: plan.newYear,
            sections: perSectionResults.length,
            affectedStudents: plan.totalAffectedStudents,
            movementBatchId,
          },
        }],
        session ? { session } : undefined
      );

      return perSectionResults;
    });

    for (const r of movedResults) {
      const classTabTitle = getClassTabTitle({
        semester: plan.newSemester,
        sectionName: r.destinationSection.name,
        sectionCode: r.destinationSection.code,
      });
      try {
        await enqueueSheetsSync({
          operation: 'ENSURE_CLASS_TABS',
          recordId: classTabTitle,
          payload: { classTabTitle },
        });
      } catch (error) {
        console.error(`[Google Sheets Sync Error] Could not queue section tabs ${classTabTitle}:`, error.message);
      }
    }

    return {
      mode: 'WHOLE_SEMESTER',
      operationType: plan.operationType,
      previousSemester: plan.currentSem,
      newSemester: plan.newSemester,
      previousYear: plan.prevYear,
      newYear: plan.newYear,
      sectionsMoved: movedResults.length,
      affectedStudents: plan.totalAffectedStudents,
      movementBatchId,
      message: `Moved all ${movedResults.length} section(s) (${plan.totalAffectedStudents} student(s)) from Semester ${plan.currentSem} to Semester ${plan.newSemester}. Both semesters retain equal static sections.`,
    };
  } finally {
    inFlightSectionLocks.delete(lockKey);
  }
};

export default {
  getSectionLetter,
  getSectionIdentity,
  shiftAcademicYear,
  deriveBatchKey,
  formatSectionCodeForSemester,
  resolveTransitionTarget,
  ensurePairedStaticSection,
  findExistingSectionInSemester,
  createUniqueSectionInSemester,
  previewSectionSemesterMove,
  executeSectionSemesterMove,
  previewWholeSemesterMove,
  executeWholeSemesterMove,
};
