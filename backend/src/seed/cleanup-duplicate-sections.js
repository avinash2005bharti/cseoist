import connectDB from '../config/db.js';
import env from '../config/env.js';
import Section from '../models/Section.js';
import Department from '../models/Department.js';
import Student from '../models/Student.js';
import MentorGroup from '../models/MentorGroup.js';
import { getSectionIdentity, getSectionLetter } from '../modules/users/sectionProgression.service.js';

export const cleanupDuplicateSections = async () => {
  if (!env.MONGODB_URI || env.MONGODB_URI.includes('<username>') || env.MONGODB_URI.includes('<password>')) {
    throw new Error('Please set a valid MONGODB_URI/MONGO_URI before cleaning duplicate sections.');
  }

  await connectDB();
  const departments = await Department.find().lean();
  const deptCodeMap = new Map(departments.map((d) => [d._id.toString(), (d.code || 'CSE').toUpperCase()]));

  const sections = await Section.find().sort({ createdAt: 1 });
  const groups = new Map();
  sections.forEach((section) => {
    const identity = getSectionIdentity(section);
    const key = `${section.department.toString()}:${section.semester}:${identity}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(section);
  });

  const deleted = [];
  const normalized = [];

  for (const candidates of groups.values()) {
    const counts = await Promise.all(candidates.map((section) => Student.countDocuments({ section: section._id })));
    const occupied = candidates.filter((_, index) => counts[index] > 0);
    if (occupied.length > 1) {
      throw new Error(
        `Cannot safely merge duplicate occupied sections: ${candidates.map((section) => section.code).join(', ')}`
      );
    }

    // Prefer occupied section, otherwise prefer standard -S<sem> / -SEM<sem> code over malformed legacy names
    const canonical = candidates.find((c) => /-S(?:EM)?\d+$/i.test(c.code) && !/YEAR/i.test(c.code));
    const keeper = occupied[0] || canonical || candidates[0];

    for (const [index, section] of candidates.entries()) {
      if (section._id.equals(keeper._id)) continue;
      // Preserve any active MentorGroup by re-pointing only if keeper doesn't already have one
      const keeperGroup = await MentorGroup.findOne({ section: keeper._id, isActive: true });
      if (!keeperGroup) {
        const dupActiveGroup = await MentorGroup.findOne({ section: section._id, isActive: true });
        if (dupActiveGroup) {
          dupActiveGroup.section = keeper._id;
          await dupActiveGroup.save();
        }
      }
      await MentorGroup.deleteMany({ section: section._id });
      await Section.findByIdAndDelete(section._id);
      deleted.push({ code: section.code, semester: section.semester, students: counts[index] });
    }

    // Normalize malformed keeper code/name (e.g. CSE-YEAR 3 H -> CSE-H-S5 / Section H)
    const letter = getSectionLetter(keeper);
    if (letter && (/YEAR/i.test(keeper.code) || keeper.name !== `Section ${letter}`)) {
      const deptCode = deptCodeMap.get(keeper.department.toString()) || 'CSE';
      const targetCode = `${deptCode}-${letter}-S${keeper.semester}`;
      const conflict = await Section.findOne({
        _id: { $ne: keeper._id },
        department: keeper.department,
        semester: keeper.semester,
        code: targetCode,
      });
      keeper.name = `Section ${letter}`;
      if (!conflict) keeper.code = targetCode;
      await keeper.save();
      normalized.push({ from: candidates[0].code, to: keeper.code, semester: keeper.semester });
    }
  }

  return { deleted, normalized };
};

if (process.argv[1] && process.argv[1].endsWith('cleanup-duplicate-sections.js')) {
  cleanupDuplicateSections()
    .then(({ deleted, normalized }) => {
      console.log(`Deleted ${deleted.length} duplicate empty section(s); normalized ${normalized.length} section(s).`);
      deleted.forEach(({ code, semester, students }) => {
        console.log(`Deleted duplicate: ${code} (Semester ${semester}, students: ${students})`);
      });
      normalized.forEach(({ from, to, semester }) => {
        console.log(`Normalized: ${from} -> ${to} (Semester ${semester})`);
      });
      process.exit(0);
    })
    .catch((error) => {
      console.error(`Duplicate section cleanup failed: ${error.message}`);
      process.exit(1);
    });
}
