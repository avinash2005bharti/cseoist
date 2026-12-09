import Section from '../models/Section.js';

export const captureClassSnapshot = async (student) => {
  if (!student) return null;

  const section = student.section?.code
    ? student.section
    : await Section.findById(student.section).select('name code semester');

  return {
    semester: Number(student.semester || section?.semester) || null,
    sectionName: section?.name || '',
    sectionCode: section?.code || '',
  };
};
