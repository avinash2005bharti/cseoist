import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createUserByHod } from '../src/modules/users/users.service.js';

test('requires a department assignment before HOD account provisioning', async () => {
  await assert.rejects(
    createUserByHod({ role: 'STUDENT' }, { role: 'HOD' }),
    { statusCode: 403, message: 'Your HOD account is not assigned to a department' }
  );
});

test('does not allow HOD account provisioning for privileged roles', async () => {
  await assert.rejects(
    createUserByHod({ role: 'ADMIN' }, { role: 'HOD', departmentId: 'department-id' }),
    { statusCode: 403, message: 'HOD accounts may only provision student or faculty accounts' }
  );
});
