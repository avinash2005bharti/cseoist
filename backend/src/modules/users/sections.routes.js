import { Router } from 'express';
import Section from '../../models/Section.js';
import Department from '../../models/Department.js';
import Student from '../../models/Student.js';
import MentorGroup from '../../models/MentorGroup.js';
import Teacher from '../../models/Teacher.js';
import User from '../../models/User.js';
import AuditLog from '../../models/AuditLog.js';
import auth from '../../middleware/auth.js';
import authorize from '../../middleware/authorize.js';
import asyncHandler from '../../utils/asyncHandler.js';
import { sendSuccess, sendCreated } from '../../utils/response.js';
import ApiError from '../../utils/ApiError.js';
import { getClassTabTitle } from '../googleSheets/sheets.utils.js';
import { enqueueSheetsSync } from '../googleSheets/syncService.js';
import {
  getSectionLetter,
  getSectionIdentity,
  ensurePairedStaticSection,
  createUniqueSectionInSemester,
  previewSectionSemesterMove,
  executeSectionSemesterMove,
  previewWholeSemesterMove,
  executeWholeSemesterMove,
} from './sectionProgression.service.js';

const router = Router();

router.use(auth);

router.get(
  '/',
  authorize('ADMIN', 'HOD', 'TG', 'TEACHER', 'STUDENT'),
  asyncHandler(async (req, res) => {
    const filter = {};
    if (req.query.department) {
      if (req.user.role === 'HOD' && req.user.departmentId && req.query.department.toString() !== req.user.departmentId.toString()) {
        throw ApiError.forbidden('You can only view sections in your department');
      }
      filter.department = req.query.department;
    } else if (req.user.role === 'HOD' || (req.user.role !== 'ADMIN' && req.user.departmentId)) {
      filter.department = req.user.departmentId;
    }
    if (req.query.semester !== undefined && req.query.semester !== 'ALL') {
      const semester = Number.parseInt(String(req.query.semester).replace(/\D/g, ''), 10);
      if (!Number.isInteger(semester) || semester < 1 || semester > 8) {
        throw ApiError.badRequest('Semester must be a number between 1 and 8');
      }
      filter.semester = semester;
    }
    const sections = await Section.find(filter)
      .populate('department', 'name code')
      .sort({ semester: 1, name: 1, code: 1 });

    const sectionIds = sections.map((s) => s._id);

    // Count total students per section (matching exact students affected by move-semester)
    // and track any legacy semester mismatches separately.
    const studentCounts = await Student.aggregate([
      { $match: { section: { $in: sectionIds } } },
      {
        $lookup: {
          from: Section.collection.name,
          localField: 'section',
          foreignField: '_id',
          as: 'sectionDocument',
        },
      },
      { $unwind: '$sectionDocument' },
      {
        $group: {
          _id: '$section',
          count: { $sum: 1 },
          mismatchedSemesterCount: {
            $sum: {
              $cond: [
                {
                  $ne: [
                    { $ifNull: ['$semester', '$sectionDocument.semester'] },
                    '$sectionDocument.semester',
                  ],
                },
                1,
                0,
              ],
            },
          },
        },
      },
    ]);
    const countMap = new Map();
    const mismatchMap = new Map();
    studentCounts.forEach((c) => {
      countMap.set(c._id.toString(), c.count);
      mismatchMap.set(c._id.toString(), c.mismatchedSemesterCount || 0);
    });

    // Active mentor groups per section (excluding historical/archived groups)
    const activeGroups = await MentorGroup.find({
      section: { $in: sectionIds },
      isActive: true,
      isHistorical: { $ne: true },
    }).populate({
      path: 'tg',
      select: '_id user',
      populate: { path: 'user', select: 'name' },
    });
    const groupMap = new Map();
    activeGroups.forEach((g) => {
      if (g.section) groupMap.set(g.section.toString(), g);
    });

    const rawEnriched = sections.map((sec) => {
      const g = groupMap.get(sec._id.toString());
      return {
        ...sec.toObject(),
        capacity: sec.capacity || 90,
        studentCount: countMap.get(sec._id.toString()) || 0,
        mismatchedSemesterCount: mismatchMap.get(sec._id.toString()) || 0,
        activeMentorGroup: g ? g.toObject() : null,
        tg: g?.tg || null,
        tgName: g?.tg?.user?.name || null,
      };
    });

    // Guard against legacy duplicate sections with the same logical identity in the same department & semester
    const dedupMap = new Map();
    const scoreSection = (sec) => {
      let score = 0;
      if ((sec.studentCount || 0) > 0) score += 100;
      if (sec.activeMentorGroup) score += 20;
      if (/-S(?:EM)?\d+$/i.test(sec.code || '') && !/YEAR/i.test(sec.code || '')) score += 10;
      if (/^Section\s+[A-Z]$/i.test(sec.name || '')) score += 5;
      return score;
    };

    for (const sec of rawEnriched) {
      const deptKey = (sec.department?._id || sec.department || '').toString();
      const identity = getSectionIdentity(sec) || sec.code || sec._id.toString();
      const dedupKey = `${deptKey}:${sec.semester}:${identity}`;
      const existing = dedupMap.get(dedupKey);
      if (!existing) {
        dedupMap.set(dedupKey, sec);
      } else {
        const preferred = scoreSection(sec) > scoreSection(existing) ? sec : existing;
        const secondary = preferred === sec ? existing : sec;
        dedupMap.set(dedupKey, {
          ...preferred,
          studentCount: (preferred.studentCount || 0) + (secondary.studentCount || 0),
          mismatchedSemesterCount:
            (preferred.mismatchedSemesterCount || 0) + (secondary.mismatchedSemesterCount || 0),
        });
      }
    }

    return sendSuccess(res, Array.from(dedupMap.values()));
  })
);

router.post(
  '/',
  authorize('HOD', 'ADMIN'),
  asyncHandler(async (req, res) => {
    let { department, year, semester, name, code, capacity } = req.body;
    if (req.user.role === 'HOD') {
      if (department && req.user.departmentId && department.toString() !== req.user.departmentId.toString()) {
        throw ApiError.forbidden('Forbidden: Cannot create sections in another department');
      }
      department = req.user.departmentId;
    } else if (!department) {
      if (req.user.departmentId) {
        department = req.user.departmentId;
      } else {
        const defaultDept = (await Department.findOne({ code: 'CSE' })) || (await Department.findOne());
        department = defaultDept?._id;
      }
    }
    const semNum = parseInt(semester, 10);
    if (!semNum || semNum < 1 || semNum > 8) {
      throw ApiError.badRequest('Valid semester between 1 and 8 is required');
    }
    const yrNum = parseInt(year, 10) || Math.ceil(semNum / 2) || 1;
    if (!name) {
      throw ApiError.badRequest('Section name is required');
    }

    const deptDoc = await Department.findById(department);
    if (!deptDoc) {
      throw ApiError.notFound('Department not found');
    }

    const cleanName = name.replace(/^Section\s*/i, '').trim();
    const formattedName = `Section ${cleanName}`;
    const deptPrefix = (deptDoc.code || 'SEC').toUpperCase().trim();
    const parsedLetter = getSectionLetter({ name: formattedName, code: code || '' });
    const canonicalName = parsedLetter ? `Section ${parsedLetter}` : formattedName;
    const formattedCode = parsedLetter
      ? `${deptPrefix}-${parsedLetter}-S${semNum}`
      : (code || `${deptPrefix}-${cleanName}-S${semNum}`).toUpperCase().trim();

    const capNum = parseInt(capacity, 10);
    const finalCapacity = !isNaN(capNum) && capNum >= 1 && capNum <= 500 ? capNum : 90;

    const { section } = await createUniqueSectionInSemester({
      departmentId: department,
      departmentCode: deptPrefix,
      year: yrNum,
      semester: semNum,
      name: canonicalName,
      code: formattedCode,
      capacity: finalCapacity,
      throwOnDuplicate: true,
    });

    await AuditLog.create({
      actor: req.user?._id || null,
      action: 'CREATE_SECTION',
      entityType: 'Section',
      entityId: section._id,
      after: {
        name: section.name,
        code: section.code,
        semester: section.semester,
        year: section.year,
        capacity: section.capacity,
      },
    });

    // Keep odd & even semesters equal by ensuring matching static section in the paired semester
    try {
      await ensurePairedStaticSection({ section, departmentCode: deptPrefix });
    } catch (parityErr) {
      console.warn('[Sections] Paired static section parity notice:', parityErr.message);
    }

    return sendCreated(res, section);
  })
);

router.get(
  '/move-semester/preview',
  authorize('HOD', 'ADMIN'),
  asyncHandler(async (req, res) => {
    const preview = await previewWholeSemesterMove({
      departmentId: req.query.departmentId || null,
      sourceSemester: Number(req.query.sourceSemester),
      direction: req.query.direction,
      targetSemester: req.query.targetSemester,
      actorUser: req.user,
    });
    return sendSuccess(res, preview);
  })
);

router.post(
  '/move-semester',
  authorize('HOD', 'ADMIN'),
  asyncHandler(async (req, res) => {
    const result = await executeWholeSemesterMove({
      departmentId: req.body.departmentId || null,
      sourceSemester: Number(req.body.sourceSemester),
      direction: req.body.direction,
      targetSemester: req.body.targetSemester,
      tgMappings: req.body.tgMappings || {},
      allowUnassignedTg: Boolean(req.body.allowUnassignedTg),
      actorUser: req.user,
    });
    return sendSuccess(res, result);
  })
);

router.patch(
  '/:id',
  authorize('HOD', 'ADMIN'),
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    const { capacity, name } = req.body;
    const section = await Section.findById(id).populate('department');
    if (!section) {
      throw ApiError.notFound('Section not found');
    }

    const secDeptId = section.department?._id || section.department;
    if (req.user.role === 'HOD' && req.user.departmentId && secDeptId && secDeptId.toString() !== req.user.departmentId.toString()) {
      throw ApiError.forbidden('Forbidden: Cannot modify sections in another department');
    }

    const prevCapacity = section.capacity || 90;
    if (capacity !== undefined) {
      const capNum = parseInt(capacity, 10);
      if (isNaN(capNum) || capNum < 1 || capNum > 500) {
        throw ApiError.badRequest('Section capacity must be a valid number between 1 and 500');
      }
      section.capacity = capNum;
    }

    if (name && typeof name === 'string') {
      const cleanName = name.replace(/^Section\s*/i, '').trim();
      if (cleanName) {
        const candidateName = `Section ${cleanName}`;
        const parsedLetter = getSectionLetter({ name: candidateName, code: cleanName });
        const normalizedName = parsedLetter ? `Section ${parsedLetter}` : candidateName;

        const sameSemSections = await Section.find({
          _id: { $ne: section._id },
          department: secDeptId,
          semester: section.semester,
        }).lean();
        const targetIdentity = getSectionIdentity({ name: normalizedName, code: cleanName });
        const duplicate = sameSemSections.find(
          (cand) =>
            (targetIdentity && getSectionIdentity(cand) === targetIdentity) ||
            String(cand.name || '').trim().toUpperCase() === normalizedName.toUpperCase()
        );
        if (duplicate) {
          throw ApiError.conflict(
            `Section ${targetIdentity || normalizedName} already exists in Semester ${section.semester} (${duplicate.code}).`
          );
        }

        section.name = normalizedName;
      }
    }

    await section.save();

    await AuditLog.create({
      actor: req.user?._id || null,
      action: 'UPDATE_SECTION_CAPACITY',
      entityType: 'Section',
      entityId: section._id,
      before: { capacity: prevCapacity },
      after: { capacity: section.capacity, name: section.name },
    });

    return sendSuccess(res, section, 'Section capacity updated successfully');
  })
);

router.delete(
  '/:id',
  authorize('HOD', 'ADMIN'),
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    const section = await Section.findById(id);
    if (!section) {
      throw ApiError.notFound('Section not found');
    }

    const secDeptId = section.department?._id || section.department;
    if (req.user.role === 'HOD' && req.user.departmentId && secDeptId && secDeptId.toString() !== req.user.departmentId.toString()) {
      throw ApiError.forbidden('Forbidden: Cannot delete sections in another department');
    }

    const studentCount = await Student.countDocuments({ section: id });
    if (studentCount > 0) {
      throw ApiError.badRequest(
        `Cannot delete ${section.name || section.code}: ${studentCount} student(s) currently enrolled. Please reallocate students first.`
      );
    }

    await Section.findByIdAndDelete(id);
    await MentorGroup.deleteMany({ section: id });

    await AuditLog.create({
      actor: req.user?._id || null,
      action: 'DELETE_SECTION',
      entityType: 'Section',
      entityId: section._id,
      before: { name: section.name, code: section.code, semester: section.semester },
    });

    return sendSuccess(res, null, `Section ${section.name || section.code} deleted successfully`);
  })
);

router.get(
  '/:id/move-semester/preview',
  authorize('HOD', 'ADMIN'),
  asyncHandler(async (req, res) => {
    const preview = await previewSectionSemesterMove({
      sectionId: req.params.id,
      direction: req.query.direction,
      targetSemester: req.query.targetSemester,
      tgId: req.query.tgId || null,
      actorUser: req.user,
    });
    return sendSuccess(res, preview);
  })
);

router.post(
  '/:id/move-semester',
  authorize('HOD', 'ADMIN'),
  asyncHandler(async (req, res) => {
    const result = await executeSectionSemesterMove({
      sectionId: req.params.id,
      direction: req.body.direction,
      targetSemester: req.body.targetSemester,
      tgId: req.body.tgId || null,
      allowUnassignedTg: Boolean(req.body.allowUnassignedTg),
      actorUser: req.user,
    });
    return sendSuccess(res, result);
  })
);

export default router;
