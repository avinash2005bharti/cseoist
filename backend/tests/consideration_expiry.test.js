import { test } from 'node:test';
import assert from 'node:assert/strict';
import ConsiderationRequest from '../src/models/ConsiderationRequest.js';
import { rejectOverdueConsiderations } from '../src/modules/considerations/considerations.service.js';

test('rejects overdue unresolved considerations and records the automatic decision', async (t) => {
  const today = '2026-03-20';
  const now = new Date('2026-03-20T00:01:00+05:30');
  let updateFilter;
  let update;

  t.mock.method(ConsiderationRequest, 'exists', async (filter) => {
    assert.equal(filter.endDate.$lt, today);
    return { _id: 'overdue-request' };
  });
  t.mock.method(ConsiderationRequest, 'updateMany', async (filter, updateDocument) => {
    updateFilter = filter;
    update = updateDocument;
    return { modifiedCount: 1 };
  });

  assert.equal(await rejectOverdueConsiderations(today, now), 1);
  assert.deepEqual(updateFilter.status.$in, ['PENDING', 'RECOMMENDED_BY_TG', 'APPLIED']);
  assert.equal(updateFilter.endDate.$lt, today);
  assert.equal(update.$set.status, 'REJECTED');
  assert.equal(update.$set['hodReview.reviewedAt'], now);
  assert.equal(update.$push.history.status, 'REJECTED');
  assert.equal(update.$push.history.actorRole, 'SYSTEM');
  assert.equal(update.$push.history.via, 'AUTO_EXPIRY');
});

test('does not change consideration requests when none are overdue', async (t) => {
  t.mock.method(ConsiderationRequest, 'exists', async () => null);
  const updateMany = t.mock.method(ConsiderationRequest, 'updateMany', async () => {
    assert.fail('updateMany must not run when no expired request exists');
  });

  assert.equal(await rejectOverdueConsiderations('2026-03-20', new Date()), 0);
  assert.equal(updateMany.mock.callCount(), 0);
});
