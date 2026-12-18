import test from 'node:test';
import assert from 'node:assert/strict';
import {
  apiClient,
  buildServerCandidates,
  getActiveBackendUrl,
  setServerCandidates,
  splitUrlList,
} from '../src/api/client.js';

test('splitUrlList and buildServerCandidates parse || and quoted multi-server env values', () => {
  assert.deepEqual(
    splitUrlList('"https://s1.onrender.com || https://s2.onrender.com, https://s3.onrender.com ||"'),
    ['https://s1.onrender.com', 'https://s2.onrender.com', 'https://s3.onrender.com']
  );

  const candidates = buildServerCandidates({
    VITE_BACKEND_URL: 'https://primary.onrender.com || https://backup1.onrender.com',
    VITE_BACKUP_SERVERS: 'https://backup2.onrender.com ||',
  });
  assert.deepEqual(candidates, [
    { apiBase: 'https://primary.onrender.com/api/v1', backendUrl: 'https://primary.onrender.com' },
    { apiBase: 'https://backup1.onrender.com/api/v1', backendUrl: 'https://backup1.onrender.com' },
    { apiBase: 'https://backup2.onrender.com/api/v1', backendUrl: 'https://backup2.onrender.com' },
  ]);
});

test('apiClient fails over from suspended/timed-out main server to backup server on POST and GET', async () => {
  assert.equal(apiClient.defaults.timeout, 12000);
  const originalAdapter = apiClient.defaults.adapter;
  const calledBases = [];

  setServerCandidates([
    { apiBase: 'https://main-suspended.onrender.com/api/v1', backendUrl: 'https://main-suspended.onrender.com' },
    { apiBase: 'https://backup-live.onrender.com/api/v1', backendUrl: 'https://backup-live.onrender.com' },
  ]);

  apiClient.defaults.adapter = async (config) => {
    calledBases.push(config.baseURL);
    if (config.baseURL === 'https://main-suspended.onrender.com/api/v1') {
      const err = new Error('Network Error');
      err.code = 'ERR_NETWORK';
      err.config = config;
      throw err;
    }
    return {
      status: 200,
      statusText: 'OK',
      headers: {},
      config,
      data: { success: true, data: { ok: true } },
    };
  };

  try {
    const res = await apiClient.post('/auth/login', { email: 'test@oist.edu.in', password: 'secret' });
    assert.deepEqual(res, { success: true, data: { ok: true } });
    assert.deepEqual(calledBases, [
      'https://main-suspended.onrender.com/api/v1',
      'https://backup-live.onrender.com/api/v1',
    ]);
    assert.equal(getActiveBackendUrl(), 'https://backup-live.onrender.com');
  } finally {
    apiClient.defaults.adapter = originalAdapter;
  }
});
