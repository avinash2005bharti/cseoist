import SystemSetting from '../../models/SystemSetting.js';
import AuditLog from '../../models/AuditLog.js';
import MentorGroup from '../../models/MentorGroup.js';
import ApiError from '../../utils/ApiError.js';
import { isWithinConsiderationWindow } from '../../utils/dates.js';
import { emitMaintenanceModeChanged } from '../../sockets/emitters.js';

const ACADEMIC_YEAR_KEY = 'CURRENT_ACADEMIC_YEAR';
const DEFAULT_ACADEMIC_YEAR = '2026-27';
const MAINTENANCE_MODE_KEY = 'MAINTENANCE_MODE_ENABLED';
const DEFAULT_MAINTENANCE_MESSAGE =
  'CampusFlow Lite is currently undergoing scheduled maintenance. Please check back shortly once the administrator restores access.';

export const getAcademicYearSetting = async () => {
  const setting = await SystemSetting.findOne({ key: ACADEMIC_YEAR_KEY }).select('value updatedAt updatedBy');
  return {
    academicYear: setting?.value || DEFAULT_ACADEMIC_YEAR,
    updatedAt: setting?.updatedAt || null,
  };
};

export const setAcademicYearSetting = async (user, academicYear) => {
  const normalizedYear = String(academicYear || '').trim();
  if (!/^\d{4}-\d{2}$/.test(normalizedYear)) {
    throw ApiError.badRequest('Academic year must use the YYYY-YY format, for example 2026-27.');
  }

  const setting = await SystemSetting.findOneAndUpdate(
    { key: ACADEMIC_YEAR_KEY },
    {
      key: ACADEMIC_YEAR_KEY,
      value: normalizedYear,
      description: 'Current academic year synchronized across all Tutor Guardian cohorts',
      updatedBy: user._id,
    },
    { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true }
  );

  await MentorGroup.updateMany(
    { isActive: true, isHistorical: { $ne: true } },
    { $set: { academicYear: normalizedYear } }
  );
  await AuditLog.create({
    actor: user._id,
    action: 'UPDATE_ACADEMIC_YEAR',
    entityType: 'SystemSetting',
    entityId: setting._id,
    after: { key: ACADEMIC_YEAR_KEY, value: normalizedYear },
  });

  return getAcademicYearSetting();
};

export const getConsiderationWindowSetting = async (clock = new Date()) => {
  const setting = await SystemSetting.findOne({ key: 'CONSIDERATION_TIME_LIMIT_ENABLED' }).populate(
    'updatedBy',
    'name email role'
  );

  const isTimeLimitEnabled = setting ? Boolean(setting.value) : true;
  const isWithinWindow = isWithinConsiderationWindow(clock);

  // If time limit is disabled (OFF), it is always open (24x7 testing mode)
  const isCurrentlyOpen = !isTimeLimitEnabled ? true : isWithinWindow;

  return {
    isTimeLimitEnabled,
    isCurrentlyOpen,
    mode: isTimeLimitEnabled ? 'RESTRICTED_WINDOW' : '24X7_TESTING',
    windowText: '9:00 AM – 4:00 PM IST',
    updatedAt: setting?.updatedAt || null,
    updatedBy: setting?.updatedBy || null,
  };
};

export const setConsiderationWindowSetting = async (user, enabled) => {
  const isEnabled = Boolean(enabled);
  const now = new Date();

  const setting = await SystemSetting.findOneAndUpdate(
    { key: 'CONSIDERATION_TIME_LIMIT_ENABLED' },
    {
      key: 'CONSIDERATION_TIME_LIMIT_ENABLED',
      value: isEnabled,
      description: 'Enforce 9:00 AM - 4:00 PM IST consideration application window for students',
      updatedBy: user._id,
      updatedAt: now,
    },
    { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true }
  ).populate('updatedBy', 'name email role');

  await AuditLog.create({
    actor: user._id,
    action: `TOGGLE_CONSIDERATION_WINDOW_${isEnabled ? 'ON' : 'OFF'}`,
    entityType: 'SystemSetting',
    entityId: setting._id,
    after: {
      key: 'CONSIDERATION_TIME_LIMIT_ENABLED',
      value: isEnabled,
      mode: isEnabled ? 'RESTRICTED_WINDOW' : '24X7_TESTING',
    },
  });

  const isWithinWindow = isWithinConsiderationWindow(now);
  const isCurrentlyOpen = !isEnabled ? true : isWithinWindow;

  return {
    isTimeLimitEnabled: isEnabled,
    isCurrentlyOpen,
    mode: isEnabled ? 'RESTRICTED_WINDOW' : '24X7_TESTING',
    windowText: '9:00 AM – 4:00 PM IST',
    updatedAt: setting.updatedAt,
    updatedBy: setting.updatedBy,
  };
};

export const getMaintenanceModeSetting = async () => {
  const setting = await SystemSetting.findOne({ key: MAINTENANCE_MODE_KEY }).populate(
    'updatedBy',
    'name email role'
  );

  const rawValue = setting?.value;
  const enabled =
    rawValue && typeof rawValue === 'object' ? Boolean(rawValue.enabled) : Boolean(rawValue);
  const message =
    rawValue && typeof rawValue === 'object' && typeof rawValue.message === 'string' && rawValue.message.trim()
      ? rawValue.message.trim()
      : DEFAULT_MAINTENANCE_MESSAGE;

  return {
    enabled,
    message,
    updatedAt: setting?.updatedAt || null,
    updatedBy: setting?.updatedBy || null,
  };
};

export const setMaintenanceModeSetting = async (user, enabled, customMessage = '') => {
  const isEnabled = Boolean(enabled);
  const now = new Date();
  const resolvedMessage =
    typeof customMessage === 'string' && customMessage.trim()
      ? customMessage.trim()
      : DEFAULT_MAINTENANCE_MESSAGE;

  const setting = await SystemSetting.findOneAndUpdate(
    { key: MAINTENANCE_MODE_KEY },
    {
      key: MAINTENANCE_MODE_KEY,
      value: { enabled: isEnabled, message: resolvedMessage },
      description: 'Portal-wide maintenance mode toggle controlled by Administrator',
      updatedBy: user._id,
      updatedAt: now,
    },
    { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true }
  ).populate('updatedBy', 'name email role');

  await AuditLog.create({
    actor: user._id,
    action: `TOGGLE_MAINTENANCE_MODE_${isEnabled ? 'ON' : 'OFF'}`,
    entityType: 'SystemSetting',
    entityId: setting._id,
    after: {
      key: MAINTENANCE_MODE_KEY,
      enabled: isEnabled,
      message: resolvedMessage,
    },
  });

  const payload = {
    enabled: isEnabled,
    message: resolvedMessage,
    updatedAt: setting.updatedAt,
    updatedBy: setting.updatedBy,
  };

  emitMaintenanceModeChanged(payload);
  return payload;
};

export default {
  getAcademicYearSetting,
  setAcademicYearSetting,
  getConsiderationWindowSetting,
  setConsiderationWindowSetting,
  getMaintenanceModeSetting,
  setMaintenanceModeSetting,
};
