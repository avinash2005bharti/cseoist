import { test } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import ConsiderationRequest from '../src/models/ConsiderationRequest.js';
import LeaveApplication from '../src/models/LeaveApplication.js';
import Student from '../src/models/Student.js';
import Teacher from '../src/models/Teacher.js';
import User from '../src/models/User.js';
import { getDashboardSummary } from '../src/modules/reports/reports.service.js';

test('builds HOD enrollment counts using the department ObjectId and section semester', async (t) => {
  const departmentId = '507f1f77bcf86cd799439011';
  const sectionId = new mongoose.Types.ObjectId('507f1f77bcf86cd799439012');
  let aggregationPipeline;

  t.mock.method(Student, 'distinct', async () => []);
  t.mock.method(Teacher, 'distinct', async () => []);
  t.mock.method(Student, 'aggregate', async (pipeline) => {
    aggregationPipeline = pipeline;
    return [{
      _id: {
        section: sectionId,
        semester: 5,
        sectionCode: 'CSE-A-SEM5',
        sectionName: 'Section A',
      },
      count: 12,
    }];
  });
  t.mock.method(Student, 'countDocuments', async () => 12);
  t.mock.method(Teacher, 'countDocuments', async () => 0);
  t.mock.method(User, 'countDocuments', async () => 0);
  t.mock.method(ConsiderationRequest, 'countDocuments', async () => 0);
  t.mock.method(LeaveApplication, 'countDocuments', async () => 0);

  const summary = await getDashboardSummary({ role: 'HOD', departmentId });

  const match = aggregationPipeline[0].$match;
  assert.ok(match.department instanceof mongoose.Types.ObjectId);
  assert.equal(match.department.toString(), departmentId);
  assert.deepEqual(aggregationPipeline[3].$group._id.semester, {
    $ifNull: ['$sectionDoc.semester', '$semester'],
  });
  assert.deepEqual(summary.semesterDistribution, [{ _id: 5, count: 12 }]);
  assert.equal(summary.sectionStudentCounts[0].count, 12);
  assert.equal(summary.sectionStudentCounts[0]._id.section.toString(), sectionId.toString());
});
