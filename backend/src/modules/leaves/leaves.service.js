import LeaveApplication from '../../models/LeaveApplication.js';
import Student from '../../models/Student.js';
import Teacher from '../../models/Teacher.js';
import MentorGroup from '../../models/MentorGroup.js';
import Section from '../../models/Section.js';
import Department from '../../models/Department.js';
import User from '../../models/User.js';
import Notification from '../../models/Notification.js';
import AuditLog from '../../models/AuditLog.js';
import ApiError from '../../utils/ApiError.js';
import { captureClassSnapshot } from '../../utils/classSnapshot.js';
import env from '../../config/env.js';
import { parsePagination, buildPaginationMeta } from '../../utils/pagination.js';
import {
  getTodayIST,
  isEndDateGteStartDate,
  calculateInclusiveDays,
  isExcessivelyBackdated,
  rangesOverlap,
} from '../../utils/dates.js';
import { emitNotification, emitRequestUpdated, emitQueueChanged } from '../../sockets/emitters.js';
import { resolveStudentTG } from '../considerations/considerations.service.js';
import { syncLeaveToSheet } from './leaves.sheet.js';

const escapeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const EXPIRED_LEAVE_STATUSES = ['PENDING', 'RECOMMENDED_BY_TG', 'APPLIED'];
const LEAVE_EXPIRY_REMARKS = 'Automatically rejected because the leave dates passed without a final decision.';
const OVERDUE_LEAVE_SCAN_COOLDOWN_MS = 60 * 1000;
let lastOverdueLeaveScanAt = 0;

const collectLeaveRefId = (value, set) => {
  if (!value) return;
  const id = value._id ? String(value._id) : String(value);
  if (id && id !== '[object Object]') set.add(id);
};

const attachLeaveVirtuals = (leave) => {
  const days = leave.totalDays || 1;
  return {
    ...leave,
    requestedPeriods: days * 8,
    approvedPeriods: leave.finalReview?.approvedPeriods || days * 8,
    selectedPeriods: ['P1', 'P2', 'P3', 'P4', 'P5', 'P6', 'P7', 'P8'],
    timeFrom: '10:00 AM',
    timeTo: '04:40 PM',
    periodTiming:
      days > 1
        ? `${days} Days • Full Day (${days * 8} Lectures considered)`
        : 'Full Day (10:00 AM – 4:40 PM • 8 Lectures)',
  };
};

export const hydrateLeaves = async (rawLeaves = []) => {
  if (!Array.isArray(rawLeaves) || rawLeaves.length === 0) return [];
  const list = rawLeaves.map((doc) => (typeof doc?.toObject === 'function' ? doc.toObject() : { ...doc }));

  const studentIds = new Set();
  const teacherIds = new Set();
  const userIds = new Set();

  for (const leave of list) {
    collectLeaveRefId(leave.applicant, userIds);
    collectLeaveRefId(leave.student, studentIds);
    collectLeaveRefId(leave.teacher, teacherIds);
    collectLeaveRefId(leave.tg, teacherIds);
    collectLeaveRefId(leave.tgReview?.reviewedBy, userIds);
    collectLeaveRefId(leave.finalReview?.reviewedBy, userIds);
  }

  const [students, teachers] = await Promise.all([
    studentIds.size > 0
      ? Student.find({ _id: { $in: [...studentIds] } })
          .select('user section department rollNumber enrollmentNumber semester year')
          .lean()
      : [],
    teacherIds.size > 0
      ? Teacher.find({ _id: { $in: [...teacherIds] } })
          .select('user designation employeeId department')
          .lean()
      : [],
  ]);

  const sectionIds = new Set();
  const departmentIds = new Set();
  students.forEach((s) => {
    collectLeaveRefId(s.user, userIds);
    collectLeaveRefId(s.section, sectionIds);
    collectLeaveRefId(s.department, departmentIds);
  });
  teachers.forEach((t) => {
    collectLeaveRefId(t.user, userIds);
  });

  const [users, sections, departments] = await Promise.all([
    userIds.size > 0
      ? User.find({ _id: { $in: [...userIds] } }).select('name email role phone profileImage').lean()
      : [],
    sectionIds.size > 0
      ? Section.find({ _id: { $in: [...sectionIds] } }).select('name code year semester').lean()
      : [],
    departmentIds.size > 0
      ? Department.find({ _id: { $in: [...departmentIds] } }).select('name code').lean()
      : [],
  ]);

  const userMap = new Map(users.map((u) => [String(u._id), u]));
  const sectionMap = new Map(sections.map((s) => [String(s._id), s]));
  const deptMap = new Map(departments.map((d) => [String(d._id), d]));

  const studentMap = new Map(
    students.map((s) => [
      String(s._id),
      {
        ...s,
        user: s.user ? userMap.get(String(s.user)) || s.user : null,
        section: s.section ? sectionMap.get(String(s.section)) || s.section : null,
        department: s.department ? deptMap.get(String(s.department)) || s.department : null,
      },
    ])
  );

  const teacherMap = new Map(
    teachers.map((t) => [
      String(t._id),
      {
        ...t,
        user: t.user ? userMap.get(String(t.user)) || t.user : null,
      },
    ])
  );

  const mapUser = (val) => (val ? userMap.get(String(val._id || val)) || val : null);

  return list.map((leave) =>
    attachLeaveVirtuals({
      ...leave,
      applicant: mapUser(leave.applicant),
      student: leave.student ? studentMap.get(String(leave.student._id || leave.student)) || leave.student : null,
      teacher: leave.teacher ? teacherMap.get(String(leave.teacher._id || leave.teacher)) || leave.teacher : null,
      tg: leave.tg ? teacherMap.get(String(leave.tg._id || leave.tg)) || leave.tg : null,
      tgReview: leave.tgReview
        ? { ...leave.tgReview, reviewedBy: mapUser(leave.tgReview.reviewedBy) }
        : leave.tgReview,
      finalReview: leave.finalReview
        ? { ...leave.finalReview, reviewedBy: mapUser(leave.finalReview.reviewedBy) }
        : leave.finalReview,
    })
  );
};

const syncLeaveBestEffort = async (leaveId, action) => {
  try {
    await syncLeaveToSheet(leaveId);
    console.log(`[Google Sheets] ${action} queued successfully.`);
  } catch (error) {
    console.error(`[Google Sheets Sync Error] ${action}:`, error.message);
  }
};

export const rejectOverdueLeaves = async (todayArg = null, nowArg = null) => {
  const isDefaultCall = todayArg === null && nowArg === null;
  if (isDefaultCall && Date.now() - lastOverdueLeaveScanAt < OVERDUE_LEAVE_SCAN_COOLDOWN_MS) {
    return 0;
  }
  const today = todayArg || getTodayIST();
  const now = nowArg || new Date();
  const filter = {
    status: { $in: EXPIRED_LEAVE_STATUSES },
    endDate: { $lt: today },
    'finalReview.reviewedAt': { $exists: false },
  };
  const overdueLeave = await LeaveApplication.exists(filter);
  if (isDefaultCall) {
    lastOverdueLeaveScanAt = Date.now();
  }
  if (!overdueLeave) return 0;

  const result = await LeaveApplication.updateMany(
    filter,
    {
      $set: {
        status: 'REJECTED',
        'finalReview.remarks': LEAVE_EXPIRY_REMARKS,
        'finalReview.reviewedAt': now,
      },
      $push: {
        history: {
          status: 'REJECTED',
          actor: null,
          actorRole: 'SYSTEM',
          remarks: LEAVE_EXPIRY_REMARKS,
          at: now,
          via: 'AUTO_EXPIRY',
        },
      },
    }
  );
  const rejectedCount = result.modifiedCount || 0;
  if (rejectedCount > 0) {
    emitQueueChanged('HOD', 'LEAVE_AUTO_EXPIRY');
    emitQueueChanged('TG', 'LEAVE_AUTO_EXPIRY');
  }
  return rejectedCount;
};

export const resolveApprovalChain = (applicantRole) => {
  switch (applicantRole) {
    case 'STUDENT':
      return { tiers: ['TG', 'HOD'], finalRole: 'HOD' };
    case 'TEACHER':
      return { tiers: ['HOD'], finalRole: 'HOD' };
    case 'HOD':
      return { tiers: ['ADMIN'], finalRole: 'ADMIN' };
    default:
      throw ApiError.badRequest('Invalid applicant role for leave application');
  }
};

export const createLeave = async (user, data) => {
  const applicantRole = user.role;
  if (!['STUDENT', 'TEACHER', 'HOD'].includes(applicantRole)) {
    throw ApiError.forbidden('Admins cannot apply for leave through this form');
  }

  if (!isEndDateGteStartDate(data.startDate, data.endDate)) {
    throw ApiError.badRequest('End date must be on or after start date');
  }

  // Backdate check
  if (isExcessivelyBackdated(data.startDate, env.LEAVE_BACKDATE_DAYS)) {
    throw ApiError.badRequest(
      `Leave cannot be backdated by more than ${env.LEAVE_BACKDATE_DAYS} days from today`
    );
  }

  // Calculate inclusive duration
  const totalDays = calculateInclusiveDays(data.startDate, data.endDate);
  if (totalDays > env.LEAVE_MAX_DAYS) {
    throw ApiError.badRequest(`Leave duration cannot exceed ${env.LEAVE_MAX_DAYS} days per application`);
  }

  // Medical leave rule: totalDays > 2 requires at least one attachment
  const attachments = data.attachments || [];
  if (data.leaveType === 'MEDICAL' && totalDays > 2 && attachments.length === 0) {
    throw ApiError.badRequest('Medical leave exceeding 2 days requires at least one medical certificate attachment');
  }

  // Overlap check
  const activeLeaves = await LeaveApplication.find({
    applicant: user._id,
    status: { $in: ['PENDING', 'RECOMMENDED_BY_TG', 'APPROVED_BY_HOD', 'APPROVED'] },
  });

  for (const existing of activeLeaves) {
    if (rangesOverlap(data.startDate, data.endDate, existing.startDate, existing.endDate)) {
      throw ApiError.conflict(
        `You already have an active or approved leave application overlapping with ${data.startDate} to ${data.endDate}`
      );
    }
  }

  let studentId = null;
  let classSnapshot = null;
  let teacherId = null;
  let tgTeacherId = null;

  if (applicantRole === 'STUDENT') {
    const student = await Student.findOne({ user: user._id });
    if (!student) throw ApiError.notFound('Student profile not found');
    studentId = student._id;
    classSnapshot = await captureClassSnapshot(student);

    tgTeacherId = await resolveStudentTG(student);
  } else if (applicantRole === 'TEACHER' || applicantRole === 'HOD') {
    const teacher = await Teacher.findOne({ user: user._id });
    if (!teacher) throw ApiError.notFound('Teacher profile not found');
    teacherId = teacher._id;
  }

  const initialStatus = (applicantRole === 'STUDENT' && !tgTeacherId) ? 'RECOMMENDED_BY_TG' : 'PENDING';
  const initialRemarks = (applicantRole === 'STUDENT' && !tgTeacherId)
    ? 'Leave application submitted (No TG assigned to section; auto-routed to HOD review)'
    : 'Leave application submitted';

  const now = new Date();
  const leave = await LeaveApplication.create({
    applicant: user._id,
    applicantRole,
    student: studentId,
    classSnapshot,
    teacher: teacherId,
    tg: tgTeacherId,
    leaveType: data.leaveType,
    startDate: data.startDate,
    endDate: data.endDate,
    totalDays,
    reason: data.reason,
    attachments,
    status: initialStatus,
    history: [
      {
        status: initialStatus,
        actor: user._id,
        actorRole: applicantRole,
        remarks: initialRemarks,
        at: now,
        via: 'MANUAL',
      },
    ],
  });

  // Audit log
  await AuditLog.create({
    actor: user._id,
    action: 'CREATE_LEAVE',
    entityType: 'LeaveApplication',
    entityId: leave._id,
    after: leave.toObject(),
  });

  // Notifications routing
  if (applicantRole === 'STUDENT') {
    if (tgTeacherId) {
      const tgTeacher = await Teacher.findById(tgTeacherId).populate('user');
      if (tgTeacher?.user) {
        const notif = await Notification.create({
          user: tgTeacher.user._id,
          title: 'New Student Leave Application',
          message: `${user.name} applied for ${data.leaveType.toLowerCase()} leave (${totalDays} day${totalDays > 1 ? 's' : ''} • ${totalDays * 8} lectures considered).`,
          type: 'LEAVE',
          link: `/tg/leaves/${leave._id}`,
        });
        emitNotification(tgTeacher.user._id.toString(), notif);
        emitQueueChanged('TG', 'LEAVE');
      }
    } else {
      // Direct to HOD
      const hodUsers = await User.find({ role: { $in: ['HOD', 'ADMIN'] }, isActive: true });
      for (const hod of hodUsers) {
        const notif = await Notification.create({
          user: hod._id,
          title: 'New Student Leave (No TG Assigned)',
          message: `${user.name} applied for leave requiring direct review.`,
          type: 'LEAVE',
          link: `/hod/leaves/${leave._id}`,
        });
        emitNotification(hod._id.toString(), notif);
      }
    }
    // Always notify HOD queue so HOD Dashboard counter updates in real time
    emitQueueChanged('HOD', 'LEAVE');
  } else if (applicantRole === 'TEACHER') {
    // Notify HOD
    const hodUsers = await User.find({ role: { $in: ['HOD', 'ADMIN'] }, isActive: true });
    for (const hod of hodUsers) {
      const notif = await Notification.create({
        user: hod._id,
        title: 'Faculty Leave Application',
        message: `Faculty member ${user.name} applied for ${data.leaveType.toLowerCase()} leave.`,
        type: 'LEAVE',
        link: `/hod/faculty-leaves/${leave._id}`,
      });
      emitNotification(hod._id.toString(), notif);
    }
    emitQueueChanged('HOD', 'LEAVE');
  } else if (applicantRole === 'HOD') {
    // Notify Admin
    const admins = await User.find({ role: 'ADMIN', isActive: true });
    for (const admin of admins) {
      const notif = await Notification.create({
        user: admin._id,
        title: 'HOD Leave Application',
        message: `HOD ${user.name} applied for leave.`,
        type: 'LEAVE',
        link: `/admin/hod-leaves/${leave._id}`,
      });
      emitNotification(admin._id.toString(), notif);
    }
  }

  await syncLeaveBestEffort(leave._id, 'New leave');

  return leave;
};

export const getMyLeaves = async (userId, query) => {
  const { page, limit, skip } = parsePagination(query);
  const filter = { applicant: userId };

  if (query.status) {
    const s = query.status.toUpperCase();
    if (s === 'APPROVED' || s === 'APPROVED_BY_HOD') {
      filter.status = { $in: ['APPROVED', 'APPROVED_BY_HOD'] };
    } else {
      filter.status = s;
    }
  }

  const [rawLeaves, total] = await Promise.all([
    LeaveApplication.find(filter)
      .select('-history -attachments.url -attachments.backupUrl')
      .skip(skip)
      .limit(limit)
      .sort({ createdAt: -1 })
      .allowDiskUse(true)
      .lean(),
    LeaveApplication.countDocuments(filter),
  ]);
  const leaves = await hydrateLeaves(rawLeaves);

  return {
    leaves,
    meta: buildPaginationMeta(total, page, limit),
  };
};

export const getTGLeaveQueue = async (user, query) => {
  void rejectOverdueLeaves().catch(() => {});
  if (!user.isTG || !user.teacherId) {
    throw ApiError.forbidden('Only Tutor Guardians can access this queue');
  }

  const { page, limit, skip } = parsePagination(query);

  // Scope strictly to students belonging to this TG's assigned sections
  const myGroups = await MentorGroup.find({ tg: user.teacherId, isActive: true });
  const mySectionIds = myGroups.map((g) => g.section).filter(Boolean);

  if (mySectionIds.length === 0) {
    return {
      leaves: [],
      meta: buildPaginationMeta(0, page, limit),
    };
  }

  const myStudentIds = await Student.distinct('_id', {
    section: { $in: mySectionIds },
  });

  const filter = {
    applicantRole: 'STUDENT',
    student: { $in: myStudentIds },
  };

  if (query.status && query.status.toUpperCase() !== 'ALL') {
    filter.status = query.status.toUpperCase();
  } else if (!query.status && query.all !== 'true') {
    filter.status = 'PENDING';
  }

  const [rawLeaves, total] = await Promise.all([
    LeaveApplication.find(filter)
      .select('-history -attachments.url -attachments.backupUrl')
      .skip(skip)
      .limit(limit)
      .sort({ createdAt: -1 })
      .allowDiskUse(true)
      .lean(),
    LeaveApplication.countDocuments(filter),
  ]);
  const leaves = await hydrateLeaves(rawLeaves);

  return {
    leaves,
    meta: buildPaginationMeta(total, page, limit),
  };
};

export const getHODLeaveQueue = async (query = {}, user = null) => {
  void rejectOverdueLeaves().catch(() => {});
  const { page, limit, skip } = parsePagination(query);
  const conditions = [];

  if (query.all === 'true' || query.status === 'ALL') {
    // Return all student and faculty department leaves
  } else if (query.status === 'ACTION_NEEDED' || (!query.all && !query.status)) {
    conditions.push({
      status: { $in: ['PENDING', 'RECOMMENDED_BY_TG', 'APPLIED'] },
    });
  } else if (query.status === 'APPROVED' || query.status === 'APPROVED_BY_HOD') {
    conditions.push({ status: { $in: ['APPROVED', 'APPROVED_BY_HOD'] } });
  } else if (query.status === 'REJECTED') {
    conditions.push({ status: 'REJECTED' });
  } else if (query.status) {
    conditions.push({ status: query.status.toUpperCase() });
  }

  if (query.roleFilter && query.roleFilter !== 'ALL') {
    conditions.push({ applicantRole: query.roleFilter.toUpperCase() });
  } else if (query.role && query.role !== 'ALL') {
    conditions.push({ applicantRole: query.role.toUpperCase() });
  }

  // BKD-02 Department scoping
  let targetDepartment = null;
  if (user?.role === 'HOD') {
    targetDepartment = user.departmentId;
  } else if (query.department) {
    targetDepartment = query.department;
  }

  if (targetDepartment) {
    const [deptStudents, deptTeachers] = await Promise.all([
      Student.distinct('_id', { department: targetDepartment }),
      Teacher.distinct('_id', { department: targetDepartment }),
    ]);
    conditions.push({
      $or: [
        { student: { $in: deptStudents } },
        { teacher: { $in: deptTeachers } },
      ],
    });
  }

  if (query.semester && String(query.semester).toUpperCase() !== 'ALL' || (query.section && query.section !== 'ALL')) {
    const sectionQuery = {};
    if (query.semester && String(query.semester).toUpperCase() !== 'ALL') {
      const semester = Number(query.semester);
      if (!Number.isInteger(semester) || semester < 1 || semester > 8) {
        throw ApiError.badRequest('semester must be between 1 and 8');
      }
      sectionQuery.semester = semester;
    }

    if (query.section && query.section !== 'ALL') {
      const sectionLetter = String(query.section)
        .replace(/^Section\s*/i, '')
        .replace(/^CSE-/i, '')
        .replace(/-S\d+$/i, '')
        .trim();
      const escapedSection = escapeRegex(sectionLetter);
      sectionQuery.$or = [
        { name: new RegExp(`^Section\\s*${escapedSection}$`, 'i') },
        { code: new RegExp(`(?:^|[-_])${escapedSection}(?:[-_]|$)`, 'i') },
      ];
    }

    const sectionIds = await Section.distinct('_id', sectionQuery);
    const studentIds = await Student.distinct('_id', { section: { $in: sectionIds } });
    conditions.push({
      applicantRole: 'STUDENT',
      student: { $in: studentIds },
    });
  }

  if (query.search) {
    const searchText = String(query.search).trim();
    if (searchText.length > 100) {
      throw ApiError.badRequest('Search text must be 100 characters or fewer');
    }
    if (searchText) {
      const searchRegex = new RegExp(escapeRegex(searchText), 'i');
      const matchingUsers = await User.distinct('_id', {
        $or: [{ name: searchRegex }, { email: searchRegex }],
      });
      const [studentIds, teacherIds] = await Promise.all([
        Student.distinct('_id', {
          $or: [
            { rollNumber: searchRegex },
            { enrollmentNumber: searchRegex },
            { user: { $in: matchingUsers } },
          ],
        }),
        Teacher.distinct('_id', { user: { $in: matchingUsers } }),
      ]);
      conditions.push({
        $or: [
          { reason: searchRegex },
          { applicant: { $in: matchingUsers } },
          { student: { $in: studentIds } },
          { teacher: { $in: teacherIds } },
        ],
      });
    }
  }

  const filter = conditions.length > 0 ? { $and: conditions } : {};

  const [rawLeaves, total] = await Promise.all([
    LeaveApplication.find(filter)
      .select('-history -attachments.url -attachments.backupUrl')
      .skip(skip)
      .limit(limit)
      .sort({ createdAt: -1 })
      .allowDiskUse(true)
      .lean(),
    LeaveApplication.countDocuments(filter),
  ]);
  const leaves = await hydrateLeaves(rawLeaves);

  return {
    leaves,
    meta: buildPaginationMeta(total, page, limit),
  };
};

export const getTGRecommendationsHistory = async (query = {}, user = null) => {
  void rejectOverdueLeaves().catch(() => {});
  const { page, limit, skip } = parsePagination(query);
  const conditions = [];

  // Department scoping:
  let targetDepartment = null;
  if (user?.role === 'HOD') {
    targetDepartment = user.departmentId;
  } else if (query.department) {
    targetDepartment = query.department;
  }

  if (targetDepartment) {
    const [deptStudents, deptTeachers] = await Promise.all([
      Student.distinct('_id', { department: targetDepartment }),
      Teacher.distinct('_id', { department: targetDepartment }),
    ]);
    conditions.push({
      $or: [
        { student: { $in: deptStudents } },
        { teacher: { $in: deptTeachers } },
      ],
    });
  }

  // Must have TG recommendation / approval (strictly excludes pending items not approved by TG, or items rejected by TG)
  conditions.push({
    $or: [
      { status: 'RECOMMENDED_BY_TG' },
      { 'history.status': 'RECOMMENDED_BY_TG' },
    ],
  });
  // Strictly exclude applications rejected by TG (i.e. not approved by TG)
  conditions.push({
    history: {
      $not: {
        $elemMatch: {
          status: 'REJECTED',
          actorRole: { $in: ['TG'] },
        },
      },
    },
  });

  // Status or history filter
  if (query.status && query.status !== 'ALL') {
    const s = query.status.toUpperCase();
    if (s === 'AWAITING_HOD' || s === 'RECOMMENDED_BY_TG') {
      conditions.push({ status: 'RECOMMENDED_BY_TG' });
    } else if (s === 'APPROVED' || s === 'APPROVED_BY_HOD') {
      conditions.push({ status: { $in: ['APPROVED', 'APPROVED_BY_HOD'] } });
    } else if (s === 'REJECTED') {
      conditions.push({ status: { $in: ['REJECTED', 'REJECTED_BY_HOD', 'REJECTED_BY_TG'] } });
    } else {
      conditions.push({ status: s });
    }
  }

  if (query.roleFilter && query.roleFilter !== 'ALL') {
    conditions.push({ applicantRole: query.roleFilter.toUpperCase() });
  }

  const filter = conditions.length > 0 ? { $and: conditions } : {};

  const [rawLeaves, total] = await Promise.all([
    LeaveApplication.find(filter)
      .select('-history -attachments.url -attachments.backupUrl')
      .skip(skip)
      .limit(limit)
      .sort({ updatedAt: -1, createdAt: -1 })
      .allowDiskUse(true)
      .lean(),
    LeaveApplication.countDocuments(filter),
  ]);
  const leaves = await hydrateLeaves(rawLeaves);

  return {
    leaves,
    meta: buildPaginationMeta(total, page, limit),
  };
};

export const getAdminLeaveQueue = async (query) => {
  void rejectOverdueLeaves().catch(() => {});
  const { page, limit, skip } = parsePagination(query);
  const filter = {
    applicantRole: 'HOD',
    status: 'PENDING',
  };

  if (query.status && query.status !== 'ALL') {
    filter.status = query.status.toUpperCase();
  }

  const [leaves, total] = await Promise.all([
    LeaveApplication.find(filter)
      .select('-history -attachments.url -attachments.backupUrl')
      .populate('applicant', 'name email phone')
      .populate({
        path: 'teacher',
        populate: { path: 'user', select: 'name email' },
      })
      .skip(skip)
      .limit(limit)
      .sort({ createdAt: 1 }),
    LeaveApplication.countDocuments(filter),
  ]);

  return {
    leaves,
    meta: buildPaginationMeta(total, page, limit),
  };
};

export const getLeaveById = async (id, user) => {
  const leave = await LeaveApplication.findById(id)
    .populate('applicant', 'name email phone role profileImage')
    .populate({
      path: 'student',
      populate: [
        { path: 'user', select: 'name email phone' },
        { path: 'section', select: 'name code year semester' },
        { path: 'department', select: 'name code' },
      ],
    })
    .populate({
      path: 'teacher',
      populate: { path: 'user', select: 'name email phone' },
    })
    .populate({
      path: 'tg',
      populate: { path: 'user', select: 'name email phone' },
    })
    .populate('history.actor', 'name role')
    .populate('tgReview.reviewedBy', 'name role')
    .populate('finalReview.reviewedBy', 'name role');

  if (!leave) {
    throw ApiError.notFound('Leave application not found');
  }

  const isOwner = leave.applicant?._id?.toString() === user.id;
  const isTG = user.isTG && leave.tg?._id?.toString() === user.teacherId;
  const isHOD = user.role === 'HOD';
  const isAdmin = user.role === 'ADMIN';

  if (!isOwner && !isTG && !isHOD && !isAdmin) {
    throw ApiError.forbidden('You do not have permission to view this leave application');
  }

  return leave;
};

export const cancelLeave = async (id, user) => {
  const leave = await LeaveApplication.findById(id);
  if (!leave) {
    throw ApiError.notFound('Leave application not found');
  }

  if (leave.applicant.toString() !== user.id) {
    throw ApiError.forbidden('You can only cancel your own leave application');
  }

  if (leave.status !== 'PENDING') {
    throw ApiError.invalidStateTransition(
      `Cannot cancel leave in '${leave.status}' status. Only PENDING leaves can be cancelled.`
    );
  }

  const before = leave.toObject();
  const now = new Date();

  leave.status = 'CANCELLED';
  leave.history.push({
    status: 'CANCELLED',
    actor: user._id,
    actorRole: user.role,
    remarks: 'Cancelled by applicant',
    at: now,
    via: 'MANUAL',
  });
  await leave.save();
  await syncLeaveBestEffort(leave._id, 'Cancelled leave');

  await AuditLog.create({
    actor: user._id,
    action: 'CANCEL_LEAVE',
    entityType: 'LeaveApplication',
    entityId: leave._id,
    before,
    after: leave.toObject(),
  });

  emitRequestUpdated([`user_${user.id}`, 'role_HOD'], {
    kind: 'LEAVE',
    id: leave._id,
    status: 'CANCELLED',
  });
  if (leave.tg) {
    emitQueueChanged('TG', 'LEAVE');
  }

  return leave;
};

export const tgReviewLeave = async (id, user, { decision, remarks }) => {
  const leave = await LeaveApplication.findById(id).populate('student');
  if (!leave) {
    throw ApiError.notFound('Leave application not found');
  }

  if (leave.applicantRole !== 'STUDENT') {
    throw ApiError.badRequest('TG review is only applicable for student leave applications');
  }

  if (!user.isTG || !user.teacherId) {
    throw ApiError.forbidden('You are only authorized to review leaves from your assigned mentees');
  }

  const myGroups = await MentorGroup.find({ tg: user.teacherId, isActive: true });
  const mySectionIds = myGroups.map((g) => g.section?.toString()).filter(Boolean);
  const studentSecId = (leave.student?.section?._id || leave.student?.section)?.toString();

  const isAssignedSection = studentSecId && mySectionIds.includes(studentSecId);
  if (!isAssignedSection && leave.tg?.toString() !== user.teacherId) {
    throw ApiError.forbidden('You are only authorized to review leaves from your assigned mentees');
  }
  if (!isAssignedSection) {
    throw ApiError.forbidden('You are only authorized to review leaves from students in your assigned section');
  }

  if (leave.status !== 'PENDING') {
    throw ApiError.invalidStateTransition(`Cannot perform TG review on a leave in '${leave.status}' state`);
  }

  const before = leave.toObject();
  const now = new Date();
  const newStatus = decision === 'RECOMMEND' ? 'RECOMMENDED_BY_TG' : 'REJECTED';

  leave.status = newStatus;
  leave.tgReview = {
    decision,
    remarks: remarks || '',
    reviewedAt: now,
    reviewedBy: user._id,
  };
  leave.history.push({
    status: newStatus,
    actor: user._id,
    actorRole: 'TG',
    remarks: remarks || (decision === 'RECOMMEND' ? 'Recommended by TG' : 'Rejected by TG'),
    at: now,
    via: 'MANUAL',
  });
  await leave.save();
  await syncLeaveBestEffort(leave._id, 'TG-reviewed leave');

  await AuditLog.create({
    actor: user._id,
    action: `TG_${decision}_LEAVE`,
    entityType: 'LeaveApplication',
    entityId: leave._id,
    before,
    after: leave.toObject(),
  });

  // Notify student
  const notif = await Notification.create({
    user: leave.applicant,
    title: decision === 'RECOMMEND' ? 'Leave Application Recommended by TG' : 'Leave Application Rejected by TG',
    message: decision === 'RECOMMEND'
      ? 'Your leave application was recommended by your Tutor Guardian and forwarded to the Head of Department.'
      : 'Your leave application was not recommended by your Tutor Guardian.',
    type: 'LEAVE',
    link: `/student/leaves/${leave._id}`,
  });
  emitNotification(leave.applicant.toString(), notif);

  // If recommended, notify HOD of applicant's department only (and Admin)
  if (decision === 'RECOMMEND') {
    let deptId = null;
    if (leave.student) {
      const studentDoc = await Student.findById(leave.student).select('department');
      deptId = studentDoc?.department;
    }
    let hodUsers = [];
    if (deptId) {
      const deptTeachers = await Teacher.find({ department: deptId }).select('user');
      const deptTeacherUserIds = deptTeachers.map((t) => t.user);
      hodUsers = await User.find({
        $or: [
          { role: 'ADMIN' },
          { role: 'HOD', _id: { $in: deptTeacherUserIds } },
        ],
        isActive: true,
      });
    } else {
      hodUsers = await User.find({ role: { $in: ['HOD', 'ADMIN'] }, isActive: true });
    }

    for (const hod of hodUsers) {
      const hNotif = await Notification.create({
        user: hod._id,
        title: 'Student Leave Application Awaiting HOD Decision',
        message: 'Tutor Guardian recommended a student leave application.',
        type: 'LEAVE',
        link: `/hod/leaves/${leave._id}`,
      });
      emitNotification(hod._id.toString(), hNotif);
    }
    emitQueueChanged('HOD', 'LEAVE');
  }

  emitQueueChanged('TG', 'LEAVE');
  emitRequestUpdated([`user_${leave.applicant}`, 'role_HOD', `tg_${user.teacherId}`], {
    kind: 'LEAVE',
    id: leave._id,
    status: newStatus,
  });

  return leave;
};

export const finalReviewLeave = async (id, user, { decision, remarks }) => {
  const leave = await LeaveApplication.findById(id);
  if (!leave) {
    throw ApiError.notFound('Leave application not found');
  }

  // Prevent self-review
  if (leave.applicant.toString() === user.id) {
    throw ApiError.forbidden('You cannot review your own leave application');
  }

  // BKD-02 / FLAW-AUTH-05: HOD department scope check (fail-closed)
  if (user.role === 'HOD') {
    if (!user.departmentId) {
      throw ApiError.forbidden('Head of Department account has no assigned department');
    }
    if (leave.applicantRole === 'STUDENT' && leave.student) {
      const student = await Student.findById(leave.student);
      if (student && student.department?.toString() !== user.departmentId.toString()) {
        throw ApiError.forbidden('You are only authorized to review leaves from your department');
      }
    } else if (leave.applicantRole === 'TEACHER' && leave.teacher) {
      const teacher = await Teacher.findById(leave.teacher);
      if (teacher && teacher.department?.toString() !== user.departmentId.toString()) {
        throw ApiError.forbidden('You are only authorized to review leaves from your department');
      }
    }
  }

  const before = leave.toObject();
  const now = new Date();
  let newStatus = '';

  if (leave.applicantRole === 'STUDENT') {
    // Only HOD or Admin
    if (user.role !== 'HOD' && user.role !== 'ADMIN') {
      throw ApiError.forbidden('Only HOD or Admin can perform final review on student leave');
    }
    // HOD or Admin can approve RECOMMENDED_BY_TG, PENDING (direct departmental review), APPLIED, or escalated
    const isEligible =
      leave.status === 'RECOMMENDED_BY_TG' ||
      leave.status === 'PENDING' ||
      leave.status === 'APPLIED' ||
      leave.escalated === true ||
      !leave.tg;
    if (!isEligible) {
      throw ApiError.invalidStateTransition(
        `Final review cannot be performed on student leave in '${leave.status}' status`
      );
    }
    newStatus = decision === 'APPROVE' ? 'APPROVED_BY_HOD' : 'REJECTED';
  } else if (leave.applicantRole === 'TEACHER') {
    // Decided by HOD or Admin
    if (user.role !== 'HOD' && user.role !== 'ADMIN') {
      throw ApiError.forbidden('Only HOD or Admin can approve faculty leave');
    }
    if (leave.status !== 'PENDING') {
      throw ApiError.invalidStateTransition(`Cannot review faculty leave in '${leave.status}' state`);
    }
    newStatus = decision === 'APPROVE' ? 'APPROVED' : 'REJECTED';
  } else if (leave.applicantRole === 'HOD') {
    // Decided by Admin only
    if (user.role !== 'ADMIN') {
      throw ApiError.forbidden("Only Admin can approve HOD's leave application");
    }
    if (leave.status !== 'PENDING') {
      throw ApiError.invalidStateTransition(`Cannot review HOD leave in '${leave.status}' state`);
    }
    newStatus = decision === 'APPROVE' ? 'APPROVED' : 'REJECTED';
  }

  const approvedPeriods = (leave.totalDays || 1) * 8;
  leave.status = newStatus;
  leave.finalReview = {
    remarks: remarks || '',
    reviewedAt: now,
    reviewedBy: user._id,
    ...(decision === 'APPROVE' ? { approvedPeriods } : {}),
  };
  leave.history.push({
    status: newStatus,
    actor: user._id,
    actorRole: user.role,
    remarks: remarks || `Leave ${decision.toLowerCase()}d by ${user.role}`,
    at: now,
    via: 'MANUAL',
  });
  await leave.save();
  await syncLeaveBestEffort(leave._id, 'HOD-reviewed leave');

  await AuditLog.create({
    actor: user._id,
    action: `FINAL_${decision}_LEAVE`,
    entityType: 'LeaveApplication',
    entityId: leave._id,
    before,
    after: leave.toObject(),
  });

  // Notify applicant
  const notif = await Notification.create({
    user: leave.applicant,
    title: `Leave Application ${decision === 'APPROVE' ? 'Approved' : 'Rejected'}`,
    message: decision === 'APPROVE'
      ? 'Your leave application was approved by the Head of Department.'
      : 'Your leave application was rejected by the Head of Department.',
    type: 'LEAVE',
    link: `/student/leaves/${leave._id}`,
  });
  emitNotification(leave.applicant.toString(), notif);

  // If student leave, notify TG
  if (leave.tg) {
    const tgTeacher = await Teacher.findById(leave.tg).populate('user');
    if (tgTeacher?.user) {
      const tgNotif = await Notification.create({
        user: tgTeacher.user._id,
        title: `HOD Decision: Student Leave ${decision === 'APPROVE' ? 'Approved' : 'Rejected'}`,
        message: `Head of Department ${decision === 'APPROVE' ? 'approved' : 'rejected'} student leave application.`,
        type: 'LEAVE',
        link: `/tg/leaves/${leave._id}`,
      });
      emitNotification(tgTeacher.user._id.toString(), tgNotif);
    }
  }

  emitQueueChanged('HOD', 'LEAVE');
  emitRequestUpdated([`user_${leave.applicant}`, 'role_HOD', ...(leave.tg ? [`tg_${leave.tg}`] : [])], {
    kind: 'LEAVE',
    id: leave._id,
    status: newStatus,
  });

  return leave;
};

export default {
  resolveApprovalChain,
  createLeave,
  getMyLeaves,
  getTGLeaveQueue,
  getHODLeaveQueue,
  rejectOverdueLeaves,
  getTGRecommendationsHistory,
  getAdminLeaveQueue,
  getLeaveById,
  cancelLeave,
  tgReviewLeave,
  finalReviewLeave,
};
