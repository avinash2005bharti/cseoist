import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import app from '../src/app.js';
import env from '../src/config/env.js';
import SystemSetting from '../src/models/SystemSetting.js';
import AuditLog from '../src/models/AuditLog.js';
import User from '../src/models/User.js';
import Student from '../src/models/Student.js';
import settingsService from '../src/modules/settings/settings.service.js';

describe('Maintenance Mode Settings & Authorization', () => {
  const restores = [];

  afterEach(() => {
    while (restores.length > 0) {
      const fn = restores.pop();
      fn();
    }
  });

  const stubMethod = (target, method, replacement) => {
    const original = target[method];
    target[method] = replacement;
    restores.push(() => {
      target[method] = original;
    });
  };

  it('defaults to disabled when no maintenance setting exists and toggles ON/OFF via service', async () => {
    let storedSetting = null;
    const auditLogs = [];

    stubMethod(SystemSetting, 'findOne', () => ({
      populate: async () => storedSetting,
    }));

    stubMethod(SystemSetting, 'findOneAndUpdate', (_filter, update) => ({
      populate: async () => {
        storedSetting = {
          _id: new mongoose.Types.ObjectId(),
          key: update.key,
          value: update.value,
          updatedAt: update.updatedAt,
          updatedBy: { _id: update.updatedBy, name: 'System Admin', email: 'admin@oist.edu.in', role: 'ADMIN' },
        };
        return storedSetting;
      },
    }));

    stubMethod(AuditLog, 'create', async (doc) => {
      auditLogs.push(doc);
      return doc;
    });

    const initial = await settingsService.getMaintenanceModeSetting();
    assert.equal(initial.enabled, false);
    assert.match(initial.message, /maintenance/i);

    const adminUser = { _id: new mongoose.Types.ObjectId(), role: 'ADMIN' };
    const enabledResult = await settingsService.setMaintenanceModeSetting(adminUser, true);
    assert.equal(enabledResult.enabled, true);
    assert.equal(auditLogs.at(-1).action, 'TOGGLE_MAINTENANCE_MODE_ON');

    const currentWhileOn = await settingsService.getMaintenanceModeSetting();
    assert.equal(currentWhileOn.enabled, true);

    const disabledResult = await settingsService.setMaintenanceModeSetting(adminUser, false);
    assert.equal(disabledResult.enabled, false);
    assert.equal(auditLogs.at(-1).action, 'TOGGLE_MAINTENANCE_MODE_OFF');
  });

  it('restricts PATCH /api/v1/settings/maintenance-mode to ADMIN while allowing authenticated GET', async () => {
    const adminId = new mongoose.Types.ObjectId();
    const studentId = new mongoose.Types.ObjectId();
    let storedSetting = null;

    stubMethod(SystemSetting, 'findOne', () => ({
      populate: async () => storedSetting,
    }));

    stubMethod(SystemSetting, 'findOneAndUpdate', (_filter, update) => ({
      populate: async () => {
        storedSetting = {
          _id: new mongoose.Types.ObjectId(),
          key: update.key,
          value: update.value,
          updatedAt: update.updatedAt,
          updatedBy: { _id: update.updatedBy, name: 'Admin', role: 'ADMIN' },
        };
        return storedSetting;
      },
    }));

    stubMethod(AuditLog, 'create', async (doc) => doc);

    stubMethod(User, 'findById', async (id) => {
      if (String(id) === String(adminId)) {
        return { _id: adminId, name: 'Admin', email: 'admin@oist.edu.in', role: 'ADMIN', isActive: true, mustChangePassword: false };
      }
      if (String(id) === String(studentId)) {
        return { _id: studentId, name: 'Student', email: 'student@oist.edu.in', role: 'STUDENT', isActive: true, mustChangePassword: false };
      }
      return null;
    });

    stubMethod(Student, 'findOne', async () => null);

    const adminToken = jwt.sign({ id: String(adminId), role: 'ADMIN' }, env.JWT_ACCESS_SECRET, { expiresIn: '15m' });
    const studentToken = jwt.sign({ id: String(studentId), role: 'STUDENT' }, env.JWT_ACCESS_SECRET, { expiresIn: '15m' });

    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, resolve));
    try {
      const { port } = server.address();
      const base = `http://127.0.0.1:${port}/api/v1/settings/maintenance-mode`;

      const unauthRes = await fetch(base);
      assert.equal(unauthRes.status, 401);

      const studentPatchRes = await fetch(base, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${studentToken}`,
        },
        body: JSON.stringify({ enabled: true }),
      });
      assert.equal(studentPatchRes.status, 403);

      const adminEnableRes = await fetch(base, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({ enabled: true }),
      });
      assert.equal(adminEnableRes.status, 200);
      const adminEnableJson = await adminEnableRes.json();
      assert.equal(adminEnableJson.data.enabled, true);

      const studentGetRes = await fetch(base, {
        headers: { Authorization: `Bearer ${studentToken}` },
      });
      assert.equal(studentGetRes.status, 200);
      const studentGetJson = await studentGetRes.json();
      assert.equal(studentGetJson.data.enabled, true);

      const adminDisableRes = await fetch(base, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({ enabled: false }),
      });
      assert.equal(adminDisableRes.status, 200);
      const adminDisableJson = await adminDisableRes.json();
      assert.equal(adminDisableJson.data.enabled, false);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
