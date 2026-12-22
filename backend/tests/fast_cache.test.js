import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import jwt from 'jsonwebtoken';
import env from '../src/config/env.js';
import {
  clearAllFastCaches,
  fastApiCacheAndCompression,
  getCachedAuthUser,
  setCachedAuthUser,
  invalidateAuthCache,
} from '../src/utils/fastCache.js';

test('authCache stores, retrieves, and invalidates user context cleanly', () => {
  globalThis.__ENABLE_FAST_CACHE_TEST__ = true;
  clearAllFastCaches();
  try {
    const user = { id: 'u-1', role: 'HOD', isTG: false };
    setCachedAuthUser('u-1', user, 5000);
    assert.deepEqual(getCachedAuthUser('u-1'), user);

    invalidateAuthCache('u-1');
    assert.equal(getCachedAuthUser('u-1'), null);
  } finally {
    clearAllFastCaches();
    delete globalThis.__ENABLE_FAST_CACHE_TEST__;
  }
});

test('fastApiCacheAndCompression caches read responses with gzip and invalidates on mutations', async () => {
  clearAllFastCaches();
  let queryExecutions = 0;

  const testApp = express();
  testApp.locals.enableFastCacheInTest = true;
  testApp.use('/api/v1', fastApiCacheAndCompression);
  testApp.get('/api/v1/considerations/hod-queue', (req, res) => {
    queryExecutions += 1;
    const largePayload = Array.from({ length: 40 }, (_, i) => ({
      _id: `req-${i}`,
      eventTitle: `Workshop ${i} Attendance Consideration Request`,
      status: 'APPROVED_BY_HOD',
    }));
    res.json({ success: true, data: largePayload, meta: { total: 40 } });
  });
  testApp.patch('/api/v1/considerations/123/final-review', (req, res) => {
    res.json({ success: true, data: { status: 'APPROVED_BY_HOD' } });
  });

  const server = http.createServer(testApp);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

  try {
    const port = server.address().port;
    const token = jwt.sign({ id: 'hod-1', role: 'HOD' }, env.JWT_ACCESS_SECRET, { expiresIn: '5m' });
    const headers = {
      Authorization: `Bearer ${token}`,
      'Accept-Encoding': 'gzip',
    };

    const res1 = await fetch(`http://127.0.0.1:${port}/api/v1/considerations/hod-queue?all=true`, { headers });
    assert.equal(res1.status, 200);
    assert.equal(res1.headers.get('x-cache'), 'MISS');
    assert.equal(res1.headers.get('content-encoding'), 'gzip');
    const json1 = await res1.json();
    assert.equal(json1.data.length, 40);
    assert.equal(queryExecutions, 1);

    // Warm cache hit should stay under 80ms and avoid hitting handler
    const t0 = performance.now();
    const res2 = await fetch(`http://127.0.0.1:${port}/api/v1/considerations/hod-queue?all=true`, { headers });
    const elapsedMs = performance.now() - t0;
    assert.equal(res2.status, 200);
    assert.equal(res2.headers.get('x-cache'), 'HIT');
    assert.equal(res2.headers.get('content-encoding'), 'gzip');
    const json2 = await res2.json();
    assert.equal(json2.data.length, 40);
    assert.equal(queryExecutions, 1);
    assert.ok(elapsedMs < 80, `Expected warm cache hit < 80ms, got ${elapsedMs.toFixed(2)}ms`);

    // Verify mutation automatically invalidates consideration queue cache
    const mutRes = await fetch(`http://127.0.0.1:${port}/api/v1/considerations/123/final-review`, {
      method: 'PATCH',
      headers,
    });
    assert.equal(mutRes.status, 200);

    const res3 = await fetch(`http://127.0.0.1:${port}/api/v1/considerations/hod-queue?all=true`, { headers });
    assert.equal(res3.headers.get('x-cache'), 'MISS');
    assert.equal(queryExecutions, 2);
  } finally {
    clearAllFastCaches();
    await new Promise((resolve) => server.close(resolve));
  }
});
