import test from 'node:test';
import assert from 'node:assert/strict';
import {
  apiClient,
  buildServerCandidates,
  ensureHealthyServer,
  getActiveBackendUrl,
  getServerRoleLabel,
  getSocketConnectionStatus,
  setServerCandidates,
  setSocketConnectionStatus,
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

test('checks primary server health first and switches automatically to backup before sending requests', async () => {
  assert.equal(apiClient.defaults.timeout, 12000);
  const originalAdapter = apiClient.defaults.adapter;
  const requestLog = [];

  setServerCandidates([
    { apiBase: 'https://main-suspended.onrender.com/api/v1', backendUrl: 'https://main-suspended.onrender.com' },
    { apiBase: 'https://backup-live.onrender.com/api/v1', backendUrl: 'https://backup-live.onrender.com' },
  ]);

  apiClient.defaults.adapter = async (config) => {
    requestLog.push(`${config.baseURL}${config.url}`);
    if (config.baseURL === 'https://main-suspended.onrender.com/api/v1') {
      const err = new Error('Request failed with status code 503');
      err.response = { status: 503, data: 'Service Suspended' };
      err.config = config;
      throw err;
    }
    if (config.url === '/health') {
      return {
        status: 200,
        statusText: 'OK',
        headers: {},
        config,
        data: { status: 'ok', database: 'connected' },
      };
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
    // Probed primary /health -> saw 503 -> probed backup /health -> sent login directly to backup
    assert.deepEqual(requestLog, [
      'https://main-suspended.onrender.com/api/v1/health',
      'https://backup-live.onrender.com/api/v1/health',
      'https://backup-live.onrender.com/api/v1/auth/login',
    ]);
    assert.equal(getActiveBackendUrl(), 'https://backup-live.onrender.com');
    assert.equal(getServerRoleLabel('https://main-suspended.onrender.com'), 'Primary server');
    assert.equal(getServerRoleLabel('https://backup-live.onrender.com'), 'Backup server');

    setSocketConnectionStatus({
      status: 'connected',
      backendUrl: 'https://backup-live.onrender.com',
      socketId: 'sock-123',
    });
    assert.equal(getSocketConnectionStatus().connected, true);
    assert.equal(getSocketConnectionStatus().label, 'true');
    assert.equal(getSocketConnectionStatus().serverLabel, 'Backup server');

    setSocketConnectionStatus({
      status: 'failed',
      backendUrl: 'https://backup-live.onrender.com',
      detail: 'websocket error',
    });
    assert.equal(getSocketConnectionStatus().connected, false);
    assert.equal(getSocketConnectionStatus().label, 'false');
  } finally {
    apiClient.defaults.adapter = originalAdapter;
  }
});

test('apiClient fails over mid-session if primary drops after initial check', async () => {
  const originalAdapter = apiClient.defaults.adapter;
  const calledBases = [];
  let primaryHealthy = true;

  setServerCandidates([
    { apiBase: 'https://main-flaky.onrender.com/api/v1', backendUrl: 'https://main-flaky.onrender.com' },
    { apiBase: 'https://backup-live.onrender.com/api/v1', backendUrl: 'https://backup-live.onrender.com' },
  ]);

  apiClient.defaults.adapter = async (config) => {
    if (config.url === '/health') {
      return {
        status: 200,
        statusText: 'OK',
        headers: {},
        config,
        data: { status: 'ok' },
      };
    }
    calledBases.push(config.baseURL);
    if (config.baseURL === 'https://main-flaky.onrender.com/api/v1' && !primaryHealthy) {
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
    await ensureHealthyServer({ force: true });
    primaryHealthy = false;
    const res = await apiClient.post('/auth/login', { email: 'test@oist.edu.in', password: 'secret' });
    assert.deepEqual(res, { success: true, data: { ok: true } });
    assert.deepEqual(calledBases, [
      'https://main-flaky.onrender.com/api/v1',
      'https://backup-live.onrender.com/api/v1',
    ]);
    assert.equal(getActiveBackendUrl(), 'https://backup-live.onrender.com');
    assert.equal(getServerRoleLabel('https://main-suspended.onrender.com'), 'Primary server');
    assert.equal(getServerRoleLabel('https://backup-live.onrender.com'), 'Backup server');

    setSocketConnectionStatus({
      status: 'connected',
      backendUrl: 'https://backup-live.onrender.com',
      socketId: 'sock-123',
    });
    assert.equal(getSocketConnectionStatus().connected, true);
    assert.equal(getSocketConnectionStatus().label, 'true');
    assert.equal(getSocketConnectionStatus().serverLabel, 'Backup server');

    setSocketConnectionStatus({
      status: 'failed',
      backendUrl: 'https://backup-live.onrender.com',
      detail: 'websocket error',
    });
    assert.equal(getSocketConnectionStatus().connected, false);
    assert.equal(getSocketConnectionStatus().label, 'false');
  } finally {
    apiClient.defaults.adapter = originalAdapter;
  }
});
