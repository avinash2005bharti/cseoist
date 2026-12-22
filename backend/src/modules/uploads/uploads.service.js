import getImageKit from '../../config/imagekit.js';
import { isCloudinaryFileId } from '../../config/cloudinary.js';
import cloudinaryService from './cloudinary.service.js';
import env from '../../config/env.js';
import ApiError from '../../utils/ApiError.js';
import ConsiderationRequest from '../../models/ConsiderationRequest.js';
import LeaveApplication from '../../models/LeaveApplication.js';

const ALLOWED_MIME_TYPES = ['application/pdf', 'image/jpeg', 'image/png'];
const MAX_FILE_SIZE = 5 * 1024 * 1024; // 5 MB
const PRIMARY_UPLOAD_TIMEOUT_MS = 15000;

const withTimeout = (promise, ms, label) =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${ms}ms`));
    }, ms);
    Promise.resolve(promise)
      .then((val) => {
        clearTimeout(timer);
        resolve(val);
      })
      .catch((err) => {
        clearTimeout(timer);
        reject(err);
      });
  });

const sanitizeFileName = (name = 'file') =>
  String(name).replace(/[^a-zA-Z0-9._-]/g, '_');

const getUploadProviderOrder = () => {
  const ik = getImageKit();
  const cldConfigured = cloudinaryService.isConfigured();
  const primary = env.STORAGE_PRIMARY_PROVIDER === 'cloudinary' ? 'cloudinary' : 'imagekit';
  const secondary = primary === 'imagekit' ? 'cloudinary' : 'imagekit';

  const order = [];
  if (primary === 'imagekit' && ik) order.push('imagekit');
  if (primary === 'cloudinary' && cldConfigured) order.push('cloudinary');
  if (secondary === 'imagekit' && ik) order.push('imagekit');
  if (secondary === 'cloudinary' && cldConfigured) order.push('cloudinary');
  return order;
};

const uploadToImageKit = async (ik, file, userId) => {
  const uploadRes = await withTimeout(
    ik.upload({
      file: file.buffer,
      fileName: `${Date.now()}-${sanitizeFileName(file.originalname)}`,
      folder: `/campusflow-erp/uploads/${userId || 'general'}`,
      useUniqueFileName: true,
      isPrivateFile: true,
    }),
    PRIMARY_UPLOAD_TIMEOUT_MS,
    'ImageKit upload'
  );

  return {
    fileId: uploadRes.fileId,
    filePath: uploadRes.filePath,
    name: file.originalname,
    mimeType: file.mimetype,
    size: file.size,
    url: '',
    storageProvider: 'imagekit',
    uploadedAt: new Date(),
  };
};

const uploadViaProvider = async (provider, file, userId) => {
  if (provider === 'cloudinary') {
    return cloudinaryService.uploadFile(file, userId);
  }
  const ik = getImageKit();
  if (!ik) throw new Error('ImageKit is not configured');
  return uploadToImageKit(ik, file, userId);
};

const getSignedUrlFromImageKit = async (ik, fileId, fallbackPath = '') => {
  let filePath = fallbackPath;
  if (!fileId.startsWith('local-')) {
    try {
      const details = await ik.getFileDetails(fileId);
      filePath = details.filePath || filePath;
    } catch (err) {
      if (!filePath) {
        throw ApiError.notFound(`Attachment is not available in ImageKit: ${err.message}`);
      }
    }
  }

  const cleanPath = String(filePath || '').replace(/^\/+/, '');
  if (!cleanPath) {
    throw ApiError.notFound('Attachment path is missing');
  }

  const signedUrl = ik.url({
    path: cleanPath,
    signed: true,
    expireSeconds: 3600,
  });

  if (!signedUrl) {
    throw ApiError.notFound('Unable to generate an ImageKit preview URL');
  }

  return {
    url: signedUrl,
    expiresIn: 3600,
    provider: 'imagekit',
  };
};

export const getAuthParameters = () => {
  const ik = getImageKit();
  const cldConfigured = cloudinaryService.isConfigured();
  const baseParams = !ik
    ? {
        token: 'dev-token',
        expire: Math.floor(Date.now() / 1000) + 1800,
        signature: 'dev-signature',
        publicKey: env.IMAGEKIT_PUBLIC_KEY || 'dummy_public_key',
        urlEndpoint: env.IMAGEKIT_URL_ENDPOINT || 'https://ik.imagekit.io/dummy',
      }
    : {
        ...ik.getAuthenticationParameters(),
        publicKey: env.IMAGEKIT_PUBLIC_KEY,
        urlEndpoint: env.IMAGEKIT_URL_ENDPOINT,
      };

  return {
    ...baseParams,
    storageProviders: {
      primary: env.STORAGE_PRIMARY_PROVIDER,
      imagekitConfigured: Boolean(ik),
      cloudinaryConfigured: cldConfigured,
      mirrorBackupEnabled: env.STORAGE_MIRROR_BACKUP && Boolean(ik && cldConfigured),
    },
  };
};

export const verifyUpload = async (fileId, userId) => {
  if (!fileId) {
    throw ApiError.badRequest('fileId is required');
  }

  if (isCloudinaryFileId(fileId)) {
    return cloudinaryService.verifyFile(fileId);
  }

  const ik = getImageKit();
  if (!ik) {
    // Development fallback if neither ImageKit nor Cloudinary is active
    return {
      fileId,
      filePath: `/campusflow/dev/${userId || 'user'}/${fileId}`,
      name: 'uploaded-file.pdf',
      mimeType: 'application/pdf',
      size: 1024,
      url: '',
      storageProvider: 'local',
      uploadedAt: new Date(),
    };
  }

  let details;
  try {
    details = await ik.getFileDetails(fileId);
  } catch (err) {
    throw ApiError.badRequest(`Could not retrieve file details from ImageKit: ${err.message}`);
  }

  // Verification Rules:
  // 1. MIME type check
  const mimeType = details.mime || details.fileType || '';
  const isAllowedMime = ALLOWED_MIME_TYPES.some(
    (m) =>
      mimeType.includes(m) ||
      details.name.toLowerCase().endsWith('.pdf') ||
      details.name.toLowerCase().endsWith('.jpg') ||
      details.name.toLowerCase().endsWith('.png')
  );
  if (!isAllowedMime) {
    throw ApiError.badRequest('Invalid file type. Only PDF, JPG, and PNG are allowed.');
  }

  // 2. File size check (5 MB)
  if (details.size > MAX_FILE_SIZE) {
    throw ApiError.badRequest('File size exceeds maximum allowed limit of 5 MB');
  }

  return {
    fileId: details.fileId,
    filePath: details.filePath,
    name: details.name,
    mimeType: details.mime || 'application/octet-stream',
    size: details.size,
    url: details.url || '',
    storageProvider: 'imagekit',
    uploadedAt: new Date(details.createdAt || Date.now()),
  };
};

export const uploadDirect = async (file, userId) => {
  if (!file) {
    throw ApiError.badRequest('No file provided for upload');
  }

  if (file.size > MAX_FILE_SIZE) {
    throw ApiError.badRequest('File size exceeds maximum allowed limit of 5 MB');
  }
  if (!ALLOWED_MIME_TYPES.includes(file.mimetype)) {
    throw ApiError.badRequest('Invalid file type. Only PDF, JPG, and PNG are allowed.');
  }

  const providers = getUploadProviderOrder();
  if (providers.length === 0) {
    // FLAW-FE-01: Avoid storing heavy base64 strings in MongoDB documents
    return {
      fileId: `local-${Date.now()}`,
      filePath: `/campusflow/dev/${userId || 'user'}/${file.originalname}`,
      name: file.originalname,
      mimeType: file.mimetype,
      size: file.size,
      url: '',
      storageProvider: 'local',
      uploadedAt: new Date(),
    };
  }

  let primaryResult = null;
  let usedProvider = null;
  const errors = [];

  for (const provider of providers) {
    try {
      primaryResult = await uploadViaProvider(provider, file, userId);
      usedProvider = provider;
      break;
    } catch (err) {
      errors.push(`${provider}: ${err.message}`);
      console.warn(`[uploads] Primary/failover upload failed on ${provider}: ${err.message}`);
    }
  }

  if (!primaryResult) {
    throw ApiError.badRequest(`Failed to upload document to storage: ${errors.join('; ')}`);
  }

  // Redundant backup mirror: when primary succeeded and a secondary provider is configured,
  // mirror a backup copy without failing the primary upload if backup throws.
  if (env.STORAGE_MIRROR_BACKUP) {
    const backupProvider = providers.find((p) => p !== usedProvider);
    if (backupProvider) {
      try {
        const backupResult = await uploadViaProvider(backupProvider, file, userId);
        primaryResult.backupProvider = backupProvider;
        primaryResult.backupFileId = backupResult.fileId;
        primaryResult.backupFilePath = backupResult.filePath;
        primaryResult.backupUrl = '';
      } catch (backupErr) {
        console.warn(`[uploads] Backup mirror to ${backupProvider} failed (non-fatal): ${backupErr.message}`);
      }
    }
  }

  return primaryResult;
};

export const generateSignedUrl = async (fileId, user) => {
  if (!fileId) {
    throw ApiError.badRequest('fileId is required');
  }

  // Access check: User must be owner, TG, HOD, or Admin
  const lookupQuery = {
    $or: [{ 'attachments.fileId': fileId }, { 'attachments.backupFileId': fileId }],
  };
  const studentConsiderationQuery =
    user.role === 'STUDENT' && user.studentId
      ? {
          $and: [
            lookupQuery,
            {
              $or: [
                { student: user.studentId },
                { groupMembers: user.studentId },
                { sectionStudents: user.studentId },
              ],
            },
          ],
        }
      : lookupQuery;

  let [consideration, leave] = await Promise.all([
    ConsiderationRequest.findOne(studentConsiderationQuery),
    LeaveApplication.findOne(lookupQuery),
  ]);

  if (!consideration && user.role === 'STUDENT' && user.studentId) {
    consideration = await ConsiderationRequest.findOne(lookupQuery);
  }

  let targetAttachment = null;
  if (consideration) {
    targetAttachment = consideration.attachments?.find(
      (a) => a.fileId === fileId || a.backupFileId === fileId
    );
    const userStudentId = user.studentId?.toString();
    const isOwner =
      user.role === 'STUDENT' &&
      Boolean(userStudentId) &&
      (consideration.student?.toString() === userStudentId ||
        (consideration.groupMembers || []).some((m) => m?.toString() === userStudentId) ||
        (consideration.sectionStudents || []).some((s) => s?.toString() === userStudentId));
    const isAuthorizedRole =
      user.role === 'HOD' || user.role === 'ADMIN' || user.role === 'TEACHER' || Boolean(user.isTG);

    if (!isOwner && !isAuthorizedRole) {
      throw ApiError.forbidden('You do not have permission to view this attachment');
    }
  } else if (leave) {
    targetAttachment = leave.attachments?.find(
      (a) => a.fileId === fileId || a.backupFileId === fileId
    );
    const isOwner = leave.applicant?.toString() === user.id?.toString();
    const isAuthorizedRole =
      user.role === 'HOD' || user.role === 'ADMIN' || user.role === 'TEACHER' || Boolean(user.isTG);

    if (!isOwner && !isAuthorizedRole) {
      throw ApiError.forbidden('You do not have permission to view this attachment');
    }
  } else {
    // FLAW-AUTH-07: Fail closed if file is unattached and requester is not Admin/HOD
    if (user.role !== 'ADMIN' && user.role !== 'HOD') {
      throw ApiError.forbidden('You do not have permission to access unattached document storage assets');
    }
  }

  if (targetAttachment?.url && /^(?:https?:\/\/|data:)/i.test(targetAttachment.url)) {
    return {
      url: targetAttachment.url,
      expiresIn: null,
    };
  }

  const ik = getImageKit();
  const cldConfigured = cloudinaryService.isConfigured();

  if (isCloudinaryFileId(fileId)) {
    if (cldConfigured) {
      try {
        return await cloudinaryService.getSignedUrl(fileId);
      } catch (err) {
        if (ik && targetAttachment?.backupFileId && !isCloudinaryFileId(targetAttachment.backupFileId)) {
          return getSignedUrlFromImageKit(ik, targetAttachment.backupFileId, targetAttachment.backupFilePath || '');
        }
        throw err;
      }
    }
    if (ik && targetAttachment?.backupFileId && !isCloudinaryFileId(targetAttachment.backupFileId)) {
      return getSignedUrlFromImageKit(ik, targetAttachment.backupFileId, targetAttachment.backupFilePath || '');
    }
    throw ApiError.notFound('Cloudinary storage is not configured to preview this file');
  }

  if (!ik && !cldConfigured) {
    return {
      url: `https://dummy-imagekit.local/signed/${fileId}`,
      expiresIn: 300,
    };
  }

  if (ik) {
    try {
      return await getSignedUrlFromImageKit(ik, fileId, targetAttachment?.filePath || '');
    } catch (ikErr) {
      if (cldConfigured && targetAttachment?.backupFileId && isCloudinaryFileId(targetAttachment.backupFileId)) {
        return cloudinaryService.getSignedUrl(targetAttachment.backupFileId);
      }
      if (targetAttachment?.backupUrl && /^(?:https?:\/\/|data:)/i.test(targetAttachment.backupUrl)) {
        return { url: targetAttachment.backupUrl, expiresIn: null, provider: 'backup' };
      }
      throw ikErr;
    }
  }

  if (cldConfigured && targetAttachment?.backupFileId && isCloudinaryFileId(targetAttachment.backupFileId)) {
    return cloudinaryService.getSignedUrl(targetAttachment.backupFileId);
  }

  throw ApiError.notFound('Attachment storage provider is unavailable');
};

export const deleteFile = async (fileId, userId, user = null) => {
  // Check if file is already linked to a submitted request
  const lookupQuery = {
    $or: [{ 'attachments.fileId': fileId }, { 'attachments.backupFileId': fileId }],
  };
  const [consideration, leave] = await Promise.all([
    ConsiderationRequest.findOne(lookupQuery),
    LeaveApplication.findOne(lookupQuery),
  ]);

  if (consideration || leave) {
    throw ApiError.badRequest('Cannot delete file that is attached to a submitted application');
  }

  const isAdmin = Boolean(user && (user.role === 'ADMIN' || user.role === 'HOD'));

  if (isCloudinaryFileId(fileId)) {
    await cloudinaryService.deleteFile(fileId, userId, isAdmin);
    return { message: 'File deleted successfully' };
  }

  const ik = getImageKit();
  if (ik && !fileId.startsWith('local-')) {
    try {
      // FLAW-AUTH-08: Verify ownership before deleting unattached upload
      const details = await ik.getFileDetails(fileId);
      const isOwner = details.filePath && userId && details.filePath.includes(`/${userId}/`);

      if (!isOwner && !isAdmin) {
        throw ApiError.forbidden('You are only authorized to delete files you uploaded');
      }

      await ik.deleteFile(fileId);
    } catch (err) {
      if (err.statusCode === 403 || err.status === 403) throw err;
      // non-fatal if file already deleted from storage
    }
  }

  return { message: 'File deleted successfully' };
};

export default {
  getAuthParameters,
  verifyUpload,
  uploadDirect,
  generateSignedUrl,
  deleteFile,
};
