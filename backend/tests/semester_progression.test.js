import test, { afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import Section from '../src/models/Section.js';
import Department from '../src/models/Department.js';
import Student from '../src/models/Student.js';
import MentorGroup from '../src/models/MentorGroup.js';
import Teacher from '../src/models/Teacher.js';
import User from '../src/models/User.js';
import AuditLog from '../src/models/AuditLog.js';
import StudentMovementHistory from '../src/models/StudentMovementHistory.js';
import SystemSetting from '../src/models/SystemSetting.js';
import GoogleSheetsSyncJob from '../src/models/GoogleSheetsSyncJob.js';
import {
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
} from '../src/modules/users/sectionProgression.service.js';
import { resolveStudentTG } from '../src/modules/considerations/considerations.service.js';

const oid = () => new mongoose.Types.ObjectId();
const clone = (val) => {
  if (val === null || val === undefined || typeof val !== 'object') return val;
  if (val instanceof mongoose.Types.ObjectId) return new mongoose.Types.ObjectId(val.toString());
  if (val instanceof Date) return new Date(val.getTime());
  if (Array.isArray(val)) return val.map(clone);
  const out = {};
  for (const [k, v] of Object.entries(val)) {
    if (typeof v !== 'function') out[k] = clone(v);
  }
  return out;
};

const normVal = (v) => String((v && typeof v === 'object' && v._id ? v._id : v) ?? '');

const matchesCondition = (docValue, cond) => {
  if (cond && typeof cond === 'object' && !Array.isArray(cond) && !(cond instanceof mongoose.Types.ObjectId) && !(cond instanceof Date) && !cond._id) {
    if ('$ne' in cond) {
      return normVal(docValue) !== normVal(cond.$ne);
    }
    if ('$in' in cond) {
      return cond.$in.some((item) => normVal(docValue) === normVal(item));
    }
    return normVal(docValue) === normVal(cond);
  }
  return normVal(docValue) === normVal(cond);
};

const matchesFilter = (doc, filter = {}) => {
  for (const [key, val] of Object.entries(filter)) {
    if (key === '$or') {
      if (!val.some((branch) => matchesFilter(doc, branch))) return false;
      continue;
    }
    if (!matchesCondition(doc[key], val)) return false;
  }
  return true;
};

const makeChain = (rows, { single = false } = {}) => {
  let result = Array.isArray(rows) ? [...rows] : rows;
  const chain = {
    populate() { return chain; },
    select() { return chain; },
    sort(spec) {
      if (!Array.isArray(result)) return chain;
      const entries = Object.entries(spec || {});
      result.sort((a, b) => {
        for (const [k, dir] of entries) {
          const av = a[k] instanceof Date ? a[k].getTime() : (a[k] ?? 0);
          const bv = b[k] instanceof Date ? b[k].getTime() : (b[k] ?? 0);
          if (av < bv) return dir < 0 ? 1 : -1;
          if (av > bv) return dir < 0 ? -1 : 1;
        }
        return 0;
      });
      return chain;
    },
    session() { return chain; },
    lean() {
      result = clone(result);
      return chain;
    },
    then(resolve, reject) {
      const value = Array.isArray(result) ? (single ? (result[0] || null) : result) : result;
      return Promise.resolve(value).then(resolve, reject);
    },
  };
  return chain;
};

const wrapDoc = (collection, rawDoc) => {
  if (!rawDoc) return null;
  const doc = { ...rawDoc };
  doc.save = async () => {
    const idx = collection.findIndex((item) => String(item._id) === String(doc._id));
    const snapshot = { ...doc };
    delete snapshot.save;
    snapshot.updatedAt = new Date();
    if (idx >= 0) collection[idx] = snapshot;
    else collection.push(snapshot);
    return wrapDoc(collection, snapshot);
  };
  return doc;
};

const createMemoryHarness = (t, { failTransaction = false } = {}) => {
  const store = {
    departments: [],
    sections: [],
    students: [],
    mentorGroups: [],
    teachers: [],
    users: [],
    auditLogs: [],
    movementHistory: [],
    settings: [{ _id: oid(), key: 'CURRENT_ACADEMIC_YEAR', value: '2026-27' }],
    syncJobs: [],
  };

  const attachCollectionMocks = (Model, colName, { populateRef } = {}) => {
    const list = () => store[colName];
    const hydrate = (doc) => {
      if (!doc) return null;
      const copy = clone(doc);
      if (populateRef) populateRef(copy);
      return wrapDoc(list(), copy);
    };

    t.mock.method(Model, 'find', (filter = {}) => {
      const matched = list().filter((d) => matchesFilter(d, filter)).map(hydrate);
      return makeChain(matched);
    });
    t.mock.method(Model, 'findOne', (filter = {}) => {
      const matched = list().filter((d) => matchesFilter(d, filter)).map(hydrate);
      return makeChain(matched, { single: true });
    });
    t.mock.method(Model, 'findById', (id) => {
      const found = list().find((d) => String(d._id) === String(id));
      return makeChain(found ? [hydrate(found)] : [], { single: true });
    });
    t.mock.method(Model, 'countDocuments', async (filter = {}) => (
      list().filter((d) => matchesFilter(d, filter)).length
    ));
    t.mock.method(Model, 'create', async (payload) => {
      const items = Array.isArray(payload) ? payload : [payload];
      const created = items.map((item) => {
        const doc = { _id: oid(), createdAt: new Date(), updatedAt: new Date(), ...clone(item) };
        if (colName === 'sections') {
          const dup = list().find(
            (s) =>
              String(s.department) === String(doc.department)
              && Number(s.semester) === Number(doc.semester)
              && String(s.code).toUpperCase() === String(doc.code).toUpperCase()
          );
          if (dup) {
            const err = new Error(`E11000 duplicate key error on sections: ${doc.code}`);
            err.code = 11000;
            throw err;
          }
        }
        list().push(doc);
        return hydrate(doc);
      });
      return Array.isArray(payload) ? created : created[0];
    });
    if (Model.insertMany) {
      t.mock.method(Model, 'insertMany', async (items) => {
        const created = items.map((item) => {
          const doc = { _id: oid(), createdAt: new Date(), updatedAt: new Date(), ...clone(item) };
          list().push(doc);
          return hydrate(doc);
        });
        return created;
      });
    }
    t.mock.method(Model, 'updateMany', (filter = {}, update = {}) => {
      let modified = 0;
      for (const doc of list()) {
        if (!matchesFilter(doc, filter)) continue;
        if (update.$set) Object.assign(doc, clone(update.$set));
        doc.updatedAt = new Date();
        modified += 1;
      }
      return makeChain({ modifiedCount: modified, matchedCount: modified });
    });
    t.mock.method(Model, 'findByIdAndUpdate', (id, update = {}) => {
      const doc = list().find((d) => String(d._id) === String(id));
      if (!doc) return makeChain(null);
      if (update.$set) Object.assign(doc, clone(update.$set));
      if (update.$addToSet?.students?.$each) {
        doc.students ||= [];
        for (const sId of update.$addToSet.students.$each) {
          if (!doc.students.some((x) => String(x) === String(sId))) doc.students.push(sId);
        }
      } else if (update.$addToSet?.students) {
        doc.students ||= [];
        if (!doc.students.some((x) => String(x) === String(update.$addToSet.students))) {
          doc.students.push(update.$addToSet.students);
        }
      }
      doc.updatedAt = new Date();
      return makeChain(hydrate(doc));
    });
    t.mock.method(Model, 'findOneAndUpdate', (filter = {}, update = {}, opts = {}) => {
      let doc = list().find((d) => matchesFilter(d, filter));
      if (!doc && opts.upsert) {
        doc = {
          _id: oid(),
          createdAt: new Date(),
          updatedAt: new Date(),
          ...(update.$setOnInsert ? clone(update.$setOnInsert) : {}),
          ...(filter.section ? { section: filter.section } : {}),
          ...(filter.academicYear ? { academicYear: filter.academicYear } : {}),
        };
        list().push(doc);
      }
      if (!doc) return makeChain(null);
      if (update.$set) Object.assign(doc, clone(update.$set));
      doc.updatedAt = new Date();
      return makeChain(hydrate(doc));
    });
  };

  attachCollectionMocks(Department, 'departments');
  attachCollectionMocks(Section, 'sections', {
    populateRef: (sec) => {
      const dept = store.departments.find((d) => String(d._id) === String(sec.department?._id || sec.department));
      if (dept) sec.department = clone(dept);
    },
  });
  attachCollectionMocks(Student, 'students');
  attachCollectionMocks(MentorGroup, 'mentorGroups', {
    populateRef: (mg) => {
      const teacher = store.teachers.find((tr) => String(tr._id) === String(mg.tg?._id || mg.tg));
      if (teacher) {
        const user = store.users.find((u) => String(u._id) === String(teacher.user?._id || teacher.user));
        mg.tg = { ...clone(teacher), user: user ? clone(user) : teacher.user };
      }
    },
  });
  attachCollectionMocks(Teacher, 'teachers', {
    populateRef: (tr) => {
      const user = store.users.find((u) => String(u._id) === String(tr.user?._id || tr.user));
      if (user) tr.user = clone(user);
    },
  });
  attachCollectionMocks(User, 'users');
  attachCollectionMocks(AuditLog, 'auditLogs');
  attachCollectionMocks(StudentMovementHistory, 'movementHistory');
  attachCollectionMocks(SystemSetting, 'settings');
  attachCollectionMocks(GoogleSheetsSyncJob, 'syncJobs');

  t.mock.method(mongoose, 'startSession', async () => ({
    async withTransaction(work) {
      if (failTransaction) {
        throw new Error('Simulated transaction failure');
      }
      await work();
    },
    async endSession() {},
  }));

  return store;
};

test('getSectionLetter, formatSectionCodeForSemester, shiftAcademicYear, and resolveTransitionTarget handle all formats & edge cases', () => {
  assert.equal(getSectionLetter({ code: 'CSE-A' }), 'A');
  assert.equal(getSectionLetter({ code: 'CSE-B-S4' }), 'B');
  assert.equal(getSectionLetter({ code: 'ECE-C-SEM5' }), 'C');
  assert.equal(getSectionLetter({ code: 'IT-D-2024-S6' }), 'D');
  assert.equal(getSectionLetter({ code: 'CSE-3E' }), 'E');
  assert.equal(getSectionLetter({ code: 'CSE-YEAR 3 H' }), 'H');
  assert.equal(getSectionLetter({ name: 'Section F', code: 'CUSTOM' }), 'F');
  assert.equal(getSectionLetter({ name: 'Invalid', code: 'NONE' }), null);

  assert.equal(
    formatSectionCodeForSemester({ departmentCode: 'ECE', letter: 'B', existingCode: 'ECE-B-S3', targetSemester: 4 }),
    'ECE-B-S4'
  );
  assert.equal(
    formatSectionCodeForSemester({ departmentCode: 'ME', letter: 'A', existingCode: 'ME-A-SEM5', targetSemester: 6 }),
    'ME-A-SEM6'
  );
  assert.equal(
    formatSectionCodeForSemester({ departmentCode: 'ECE', letter: 'B', batchKey: 'BATCH-2024', targetSemester: 5, includeBatchTag: true }),
    'ECE-B-2024-S5'
  );

  assert.equal(shiftAcademicYear('2026-27', 1), '2027-28');
  assert.equal(shiftAcademicYear('2027-28', -1), '2026-27');

  assert.equal(deriveBatchKey({ students: [{ enrollmentYear: 2024 }], academicYear: '2026-27', year: 3 }), 'BATCH-2024');
  assert.equal(deriveBatchKey({ students: [], academicYear: '2026-27', year: 2 }), 'BATCH-2025');

  const promo = resolveTransitionTarget({ currentSemester: 2, direction: 'next' });
  assert.deepEqual(promo, {
    currentSem: 2,
    newSemester: 3,
    prevYear: 1,
    newYear: 2,
    operationType: 'PROMOTE',
    isPromotion: true,
    yearChanged: true,
  });

  // targetSemester overrides AuditLog classification cleanly regardless of direction string
  const explicitPromo = resolveTransitionTarget({ currentSemester: 5, direction: 'prev', targetSemester: 6 });
  assert.equal(explicitPromo.operationType, 'PROMOTE');

  // Prevents invalid direct semester jumps & out-of-range moves
  assert.throws(() => resolveTransitionTarget({ currentSemester: 2, targetSemester: 5 }), /Invalid semester jump/);
  assert.throws(() => resolveTransitionTarget({ currentSemester: 8, direction: 'next' }), /Semester out of bounds/);
  assert.throws(() => resolveTransitionTarget({ currentSemester: 1, direction: 'prev' }), /Semester out of bounds/);
  assert.throws(() => resolveTransitionTarget({ currentSemester: 4, targetSemester: 4 }), /already in Semester 4/);
});

test('full academic progression: Sem 1 -> Sem 8, sibling section replication, cross-year demotion, and historical preservation', async (t) => {
  const store = createMemoryHarness(t);
  const dept = await Department.create({ name: 'Electronics & Communication', code: 'ECE' });

  // Custom non-CSE TG accounts for Year 1..4 Section A
  const tgs = {};
  for (let yr = 1; yr <= 4; yr += 1) {
    const u = await User.create({ name: `Prof ECE Yr${yr} A`, email: `faculty.ece.y${yr}@college.edu`, role: 'TEACHER', isActive: true });
    const tr = await Teacher.create({ user: u._id, department: dept._id, employeeId: `EMP_ECE_${yr}A`, isTG: true });
    tgs[yr] = { user: u, teacher: tr };
  }

  const secA1 = await Section.create({
    department: dept._id,
    year: 1,
    semester: 1,
    name: 'Section A',
    code: 'ECE-A-S1',
    capacity: 60,
    academicYear: '2026-27',
    batchKey: 'BATCH-2026',
  });
  const secB1 = await Section.create({
    department: dept._id,
    year: 1,
    semester: 1,
    name: 'Section B',
    code: 'ECE-B-S1',
    capacity: 65,
    academicYear: '2026-27',
    batchKey: 'BATCH-2026',
  });

  const mgA1 = await MentorGroup.create({
    department: dept._id,
    tg: tgs[1].teacher._id,
    academicYear: '2026-27',
    semester: 1,
    section: secA1._id,
    students: [],
    isActive: true,
    isHistorical: false,
  });

  // Enroll 2 students in Section A (one with stale semester to verify auto-alignment)
  const su1 = await User.create({ name: 'Student One', email: 's1@college.edu', role: 'STUDENT', isActive: true });
  const su2 = await User.create({ name: 'Student Two', email: 's2@college.edu', role: 'STUDENT', isActive: true });
  const st1 = await Student.create({
    user: su1._id, department: dept._id, section: secA1._id, rollNumber: 'ECE2601', enrollmentYear: 2026, semester: 1, mentorGroup: mgA1._id,
  });
  const st2 = await Student.create({
    user: su2._id, department: dept._id, section: secA1._id, rollNumber: 'ECE2602', enrollmentYear: 2026, semester: 2, mentorGroup: mgA1._id,
  });
  mgA1.students = [st1._id, st2._id];
  await mgA1.save();

  // Sem 1 -> Sem 2 (in-place, fixes mismatched student semester)
  const preview12 = await previewSectionSemesterMove({ sectionId: secA1._id, direction: 'next' });
  assert.equal(preview12.affectedStudents, 2);
  assert.equal(preview12.mismatchedSemesterCount, 1);
  assert.equal(preview12.destination.code, 'ECE-A-S2');

  const res12 = await executeSectionSemesterMove({ sectionId: secA1._id, direction: 'next' });
  assert.equal(res12.newSemester, 2);
  assert.equal(store.sections.find((s) => String(s._id) === String(secA1._id)).code, 'ECE-A-S2');
  assert.equal(store.students.every((s) => s.semester === 2), true);

  // Move sibling Section B to Sem 2 so it exists in Sem 2 structure as well
  await executeSectionSemesterMove({ sectionId: secB1._id, direction: 'next' });

  // Sem 2 -> Sem 3 (cross-year promotion with explicit TG override + sibling structure replication)
  const res23 = await executeSectionSemesterMove({
    sectionId: secA1._id,
    direction: 'next',
    tgId: tgs[2].teacher._id,
  });
  assert.equal(res23.newSemester, 3);
  assert.equal(res23.newYear, 2);
  assert.equal(res23.academicYear, '2027-28');
  assert.equal(res23.affectedStudents, 2);
  assert.equal(res23.replicatedSectionsCount, 1); // ECE-B-S3 automatically replicated!

  // Source section Year 1 Sem 2 remains intact as historical record!
  const oldSecAfter23 = store.sections.find((s) => String(s._id) === String(secA1._id));
  assert.equal(oldSecAfter23.year, 1);
  assert.equal(oldSecAfter23.semester, 2);
  assert.equal(oldSecAfter23.academicYear, '2026-27');

  // Old MentorGroup is marked historical/inactive & resolveStudentTG never reactivates it
  const oldGroupAfter23 = store.mentorGroups.find((g) => String(g._id) === String(mgA1._id));
  assert.equal(oldGroupAfter23.isActive, false);
  assert.equal(oldGroupAfter23.isHistorical, true);
  assert.equal(await resolveStudentTG({ _id: oid(), section: secA1._id }), null);

  // Walk through Sem 3 -> 4 -> 5 -> 6 -> 7 -> 8 cleanly
  let activeSecId = res23.section._id;
  await executeSectionSemesterMove({ sectionId: activeSecId, direction: 'next' }); // 3 -> 4
  const res45 = await executeSectionSemesterMove({ sectionId: activeSecId, direction: 'next', tgId: tgs[3].teacher._id }); // 4 -> 5
  activeSecId = res45.section._id;
  assert.equal(res45.newSemester, 5);
  assert.equal(res45.newYear, 3);
  assert.equal(res45.academicYear, '2028-29');

  // Verify symmetric Cross-Year Demotion: Sem 5 -> Sem 4 restores original Year 2 Sem 4 section & Year 2 TG!
  const demote54 = await executeSectionSemesterMove({ sectionId: activeSecId, direction: 'prev' });
  assert.equal(demote54.newSemester, 4);
  assert.equal(demote54.newYear, 2);
  assert.equal(String(demote54.section._id), String(res23.section._id));
  assert.equal(store.students.every((s) => String(s.section) === String(res23.section._id) && s.semester === 4), true);
  assert.equal(store.auditLogs.at(-1).action, 'DEMOTE_SECTION_SEMESTER');

  // Re-promote Sem 4 -> Sem 5 -> Sem 6 -> Sem 7 -> Sem 8
  const repromo45 = await executeSectionSemesterMove({ sectionId: res23.section._id, direction: 'next', tgId: tgs[3].teacher._id });
  activeSecId = repromo45.section._id;
  await executeSectionSemesterMove({ sectionId: activeSecId, direction: 'next' }); // 5 -> 6
  const res67 = await executeSectionSemesterMove({ sectionId: activeSecId, direction: 'next', tgId: tgs[4].teacher._id }); // 6 -> 7
  activeSecId = res67.section._id;
  const res78 = await executeSectionSemesterMove({ sectionId: activeSecId, direction: 'next' }); // 7 -> 8
  assert.equal(res78.newSemester, 8);
  assert.equal(res78.newYear, 4);
  assert.equal(store.students.every((s) => s.semester === 8), true);
});

test('batch isolation: prevents merging two different admission batches with identical department & section letter', async (t) => {
  const store = createMemoryHarness(t);
  const dept = await Department.create({ name: 'Computer Science', code: 'CSE' });

  const uTg = await User.create({ name: 'TG CSE Y3 A', email: 'tgcse3a@oist.in', role: 'TEACHER', isActive: true });
  const tg3 = await Teacher.create({ user: uTg._id, department: dept._id, employeeId: 'EMP_CSE_3A', isTG: true });

  // Senior Batch (2023) ALREADY occupies Year 3 Sem 5 CSE-A-S5
  const seniorSec = await Section.create({
    department: dept._id, year: 3, semester: 5, name: 'Section A', code: 'CSE-A-S5', academicYear: '2026-27', batchKey: 'BATCH-2023',
  });
  const seniorUser = await User.create({ name: 'Senior Batch Student', email: 'senior@oist.in', role: 'STUDENT', isActive: true });
  const seniorStudent = await Student.create({
    user: seniorUser._id, department: dept._id, section: seniorSec._id, rollNumber: '0105CS231001', enrollmentYear: 2023, semester: 5,
  });

  // Junior Batch (2024) in Year 2 Sem 4 CSE-A-S4 promotes to Sem 5
  const juniorSec = await Section.create({
    department: dept._id, year: 2, semester: 4, name: 'Section A', code: 'CSE-A-S4', academicYear: '2026-27', batchKey: 'BATCH-2024',
  });
  const juniorUser = await User.create({ name: 'Junior Batch Student', email: 'junior@oist.in', role: 'STUDENT', isActive: true });
  const juniorStudent = await Student.create({
    user: juniorUser._id, department: dept._id, section: juniorSec._id, rollNumber: '0105CS241001', enrollmentYear: 2024, semester: 4,
  });

  const result = await executeSectionSemesterMove({ sectionId: juniorSec._id, direction: 'next', tgId: tg3._id });

  // Must create an isolated section for BATCH-2024 and NEVER merge into seniorSec!
  assert.notEqual(String(result.section._id), String(seniorSec._id));
  assert.equal(result.section.batchKey, 'BATCH-2024');
  assert.equal(result.section.code, 'CSE-A-2024-S5');

  const updatedJunior = store.students.find((s) => String(s._id) === String(juniorStudent._id));
  const unchangedSenior = store.students.find((s) => String(s._id) === String(seniorStudent._id));
  assert.equal(String(updatedJunior.section), String(result.section._id));
  assert.equal(String(unchangedSenior.section), String(seniorSec._id));
});

test('missing TG validation, transaction rollback, empty section demotion, and concurrency guard leave zero partial writes', async (t) => {
  const store = createMemoryHarness(t);
  const dept = await Department.create({ name: 'Computer Science', code: 'CSE' });

  const sec2 = await Section.create({
    department: dept._id, year: 1, semester: 2, name: 'Section C', code: 'CSE-C-S2', academicYear: '2026-27', batchKey: 'BATCH-2026',
  });

  // Missing TG on cross-year promotion -> rejects BEFORE creating section or modifying sec2!
  await assert.rejects(
    () => executeSectionSemesterMove({ sectionId: sec2._id, direction: 'next' }),
    /No active Tutor Guardian/
  );
  assert.equal(store.sections.length, 1);
  assert.equal(store.sections[0].semester, 2);

  // Explicit allowUnassignedTg on a fresh empty section moves cleanly & demotes symmetrically back!
  const sec2Fresh = await Section.create({
    department: dept._id, year: 1, semester: 2, name: 'Section D', code: 'CSE-D-S2', academicYear: '2026-27', batchKey: 'BATCH-2026',
  });
  const emptyPromo = await executeSectionSemesterMove({
    sectionId: sec2Fresh._id,
    direction: 'next',
    allowUnassignedTg: true,
  });
  assert.equal(emptyPromo.affectedStudents, 0);
  assert.equal(emptyPromo.newSemester, 3);
  // Repeated promotion on already-promoted historical section must fail cleanly
  await assert.rejects(
    () => executeSectionSemesterMove({
      sectionId: sec2Fresh._id,
      direction: 'next',
      allowUnassignedTg: true,
    }),
    /already been promoted/
  );
  const emptyDemote = await executeSectionSemesterMove({
    sectionId: emptyPromo.section._id,
    direction: 'prev',
  });
  assert.equal(String(emptyDemote.section._id), String(sec2Fresh._id));
  assert.equal(emptyDemote.newSemester, 2);
  // After demotion, re-promotion is allowed again!
  const rePromo = await executeSectionSemesterMove({
    sectionId: sec2Fresh._id,
    direction: 'next',
    allowUnassignedTg: true,
  });
  assert.equal(rePromo.newSemester, 3);

  // Transaction failure test: nothing is committed when session.withTransaction rejects
  const failHarness = createMemoryHarness(t, { failTransaction: true });
  const deptFail = await Department.create({ name: 'IT', code: 'IT' });
  const secFail = await Section.create({
    department: deptFail._id, year: 1, semester: 1, name: 'Section A', code: 'IT-A-S1', academicYear: '2026-27',
  });
  await assert.rejects(
    () => executeSectionSemesterMove({ sectionId: secFail._id, direction: 'next' }),
    /Simulated transaction failure/
  );
  assert.equal(failHarness.auditLogs.length, 0);
  assert.equal(failHarness.movementHistory.length, 0);
});

test('rejects concurrent promotion requests on the same section', async (t) => {
  createMemoryHarness(t);
  const dept = await Department.create({ name: 'ME', code: 'ME' });
  const sec = await Section.create({
    department: dept._id, year: 1, semester: 1, name: 'Section A', code: 'ME-A-S1', academicYear: '2026-27',
  });

  // Pause inside Student.find briefly to simulate overlapping concurrent request
  const origStudentFind = Student.find;
  t.mock.method(Student, 'find', (...args) => {
    const chain = origStudentFind(...args);
    return {
      ...chain,
      then(resolve, reject) {
        return new Promise((r) => setTimeout(r, 40)).then(() => chain.then(resolve, reject));
      },
    };
  });

  const first = executeSectionSemesterMove({ sectionId: sec._id, direction: 'next' });
  const second = executeSectionSemesterMove({ sectionId: sec._id, direction: 'next' });

  const results = await Promise.allSettled([first, second]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  const rejected = results.find((r) => r.status === 'rejected');
  assert.match(rejected.reason.message, /already in progress/);
});

test('whole-semester cut-and-paste: promotes Sem 5 (A-F) -> Sem 6 keeping static equal sections, prevents batch mixing, and reverses cleanly', async (t) => {
  const store = createMemoryHarness(t);
  const dept = await Department.create({ name: 'Computer Science', code: 'CSE' });

  const letters = ['A', 'B', 'C', 'D', 'E', 'F'];
  const sem5Sections = [];
  const sem5Groups = [];
  const sem5Students = [];

  for (const letter of letters) {
    const sec5 = await Section.create({
      department: dept._id,
      year: 3,
      semester: 5,
      name: `Section ${letter}`,
      code: `CSE-${letter}-S5`,
      capacity: 90,
      academicYear: '2026-27',
      batchKey: 'BATCH-2024',
    });
    sem5Sections.push(sec5);

    // Ensure paired static Sem 6 section exists via parity helper
    await ensurePairedStaticSection({ section: sec5, departmentCode: 'CSE', academicYear: '2026-27' });

    const tgUser = await User.create({
      name: `TG Y3 ${letter}`,
      email: `tg3${letter.toLowerCase()}@oist.in`,
      role: 'TEACHER',
      isActive: true,
    });
    const tgTeacher = await Teacher.create({
      user: tgUser._id,
      department: dept._id,
      employeeId: `EMP_CSE_3${letter}`,
      isTG: true,
    });
    const mg = await MentorGroup.create({
      department: dept._id,
      tg: tgTeacher._id,
      academicYear: '2026-27',
      semester: 5,
      section: sec5._id,
      students: [],
      isActive: true,
      isHistorical: false,
    });
    sem5Groups.push(mg);

    const stuUser = await User.create({
      name: `Student ${letter}1`,
      email: `stu_${letter.toLowerCase()}1@oist.in`,
      role: 'STUDENT',
      isActive: true,
    });
    const student = await Student.create({
      user: stuUser._id,
      department: dept._id,
      section: sec5._id,
      rollNumber: `0105CS24${letter}01`,
      enrollmentYear: 2024,
      semester: 5,
      mentorGroup: mg._id,
    });
    mg.students = [student._id];
    await mg.save();
    sem5Students.push({ letter, student });
  }

  // Parity check before promotion: 6 static sections in Sem 5 AND 6 static sections in Sem 6
  assert.equal(store.sections.filter((s) => s.semester === 5).length, 6);
  assert.equal(store.sections.filter((s) => s.semester === 6).length, 6);

  // Preview whole Semester 5 -> Semester 6
  const preview = await previewWholeSemesterMove({
    departmentId: dept._id,
    sourceSemester: 5,
    direction: 'next',
  });
  assert.equal(preview.canProceed, true);
  assert.equal(preview.totalSections, 6);
  assert.equal(preview.affectedStudents, 6);

  // Execute whole Semester 5 -> Semester 6 cut-and-paste
  const moveRes = await executeWholeSemesterMove({
    departmentId: dept._id,
    sourceSemester: 5,
    direction: 'next',
  });
  assert.equal(moveRes.sectionsMoved, 6);
  assert.equal(moveRes.affectedStudents, 6);

  // CRITICAL STATIC CHECK: Sem 5 STILL has all 6 sections (0 students), Sem 6 STILL has all 6 sections (6 students)!
  const afterSem5Secs = store.sections.filter((s) => s.semester === 5);
  const afterSem6Secs = store.sections.filter((s) => s.semester === 6);
  assert.equal(afterSem5Secs.length, 6);
  assert.equal(afterSem6Secs.length, 6);
  assert.equal(
    store.students.filter((s) => afterSem5Secs.some((sec) => String(sec._id) === String(s.section))).length,
    0
  );
  assert.equal(
    store.students.filter((s) => afterSem6Secs.some((sec) => String(sec._id) === String(s.section))).length,
    6
  );
  assert.equal(store.students.every((s) => s.semester === 6), true);

  // Each letter A..F moved cleanly to matching letter in Sem 6 with its Year-3 TG intact
  for (const { letter, student } of sem5Students) {
    const movedStudent = store.students.find((s) => String(s._id) === String(student._id));
    const destSec = store.sections.find((s) => String(s._id) === String(movedStudent.section));
    assert.equal(destSec.semester, 6);
    assert.equal(getSectionLetter(destSec), letter);
    const activeMg = store.mentorGroups.find((g) => String(g._id) === String(movedStudent.mentorGroup));
    assert.equal(activeMg.semester, 6);
    assert.equal(activeMg.isActive, true);
  }

  // Non-overlapping partial move: if Sem 5 ONLY has a student in Section A (while Sem 6 has students in B..F,
  // and Sem 6 Section A is empty), promoting Sem 5 -> Sem 6 succeeds completely without blocking!
  const juniorInSem5A = await User.create({ name: 'NonOverlap Sem5 A', email: 'new5a@oist.in', role: 'STUDENT', isActive: true });
  const sem5AStudent = await Student.create({
    user: juniorInSem5A._id,
    department: dept._id,
    section: sem5Sections[0]._id, // CSE-A-S5
    rollNumber: '0105CS25A01',
    enrollmentYear: 2025,
    semester: 5,
  });
  // Empty out Sem 6 Section A temporarily so Sem 6 has students ONLY in B..F while Sem 5 has student ONLY in A
  const origSem6AStudent = store.students.find((s) => String(s._id) === String(sem5Students[0].student._id));
  const sem6SecAId = origSem6AStudent.section;
  store.students = store.students.filter((s) => String(s._id) !== String(origSem6AStudent._id));

  const nonOverlapRes = await executeWholeSemesterMove({
    departmentId: dept._id,
    sourceSemester: 5,
    direction: 'next',
  });
  assert.equal(nonOverlapRes.affectedStudents, 1);
  // Sem 5 A student moved to Sem 6 A while Sem 6 B..F remained intact!
  const movedNonOverlap = store.students.find((s) => String(s._id) === String(sem5AStudent._id));
  assert.equal(String(movedNonOverlap.section), String(sem6SecAId));
  assert.equal(movedNonOverlap.semester, 6);

  // True Overlap: Now Sem 6 Section B has a student AND we add a student in Sem 5 Section B -> BLOCKS!
  const overlapInSem5B = await User.create({ name: 'Overlap Sem5 B', email: 'ov5b@oist.in', role: 'STUDENT', isActive: true });
  await Student.create({
    user: overlapInSem5B._id,
    department: dept._id,
    section: sem5Sections[1]._id, // CSE-B-S5 overlaps with CSE-B-S6!
    rollNumber: '0105CS25B01',
    enrollmentYear: 2025,
    semester: 5,
  });
  await assert.rejects(
    () => executeWholeSemesterMove({ departmentId: dept._id, sourceSemester: 5, direction: 'next' }),
    /overlapping students exist in Section B/
  );
  // Restore clean state for Sem 6 -> Sem 5 demotion test
  store.students = store.students.filter(
    (s) => String(s.user) !== String(overlapInSem5B._id) && String(s.user) !== String(juniorInSem5A._id)
  );
  store.students.push(origSem6AStudent);

  // Symmetric whole-semester demotion Sem 6 -> Sem 5 restores all 6 sections back into Sem 5
  const demoteRes = await executeWholeSemesterMove({
    departmentId: dept._id,
    sourceSemester: 6,
    direction: 'prev',
  });
  assert.equal(demoteRes.newSemester, 5);
  assert.equal(demoteRes.sectionsMoved, 6);
  assert.equal(store.sections.filter((s) => s.semester === 5).length, 6);
  assert.equal(store.sections.filter((s) => s.semester === 6).length, 6);
  assert.equal(store.students.every((s) => s.semester === 5), true);
  assert.equal(store.auditLogs.at(-1).action, 'DEMOTE_SEMESTER');

  // Duplicate section creation in the same semester must be rejected even with malformed/legacy codes
  await assert.rejects(
    () =>
      createUniqueSectionInSemester({
        departmentId: dept._id,
        departmentCode: 'CSE',
        semester: 5,
        name: 'Section F',
        code: 'CSE-YEAR 3 F',
        throwOnDuplicate: true,
      }),
    /already exists in Semester 5/
  );
  // Non-throwing lookup returns the existing section instead of duplicating it
  const lookupExisting = await createUniqueSectionInSemester({
    departmentId: dept._id,
    departmentCode: 'CSE',
    semester: 5,
    name: 'Section F',
    code: 'CSE-YEAR 3 F',
    throwOnDuplicate: false,
  });
  assert.equal(lookupExisting.created, false);
  assert.equal(store.sections.filter((s) => s.semester === 5).length, 6);

  // Creating a new section beyond H (e.g. Section I) must normalize name & code to canonical format and reject duplicate variations
  const createdSectionI = await createUniqueSectionInSemester({
    departmentId: dept._id,
    departmentCode: 'CSE',
    semester: 5,
    name: 'Section CSE-I',
    code: 'CSE-I',
    throwOnDuplicate: true,
  });
  assert.equal(createdSectionI.created, true);
  assert.equal(createdSectionI.section.name, 'Section I');
  assert.equal(createdSectionI.section.code, 'CSE-I-S5');
  assert.equal(getSectionLetter(createdSectionI.section), 'I');

  await assert.rejects(
    () =>
      createUniqueSectionInSemester({
        departmentId: dept._id,
        departmentCode: 'CSE',
        semester: 5,
        name: 'I',
        code: 'CSE-I-SEM5',
        throwOnDuplicate: true,
      }),
    /already exists in Semester 5/
  );
});
