import crypto from 'crypto';
import getCloudinary, {
  decodeCloudinaryFileId,
  encodeCloudinaryFileId,
  getCloudinaryCredentials,
  isCloudinaryFileId,
} from '../../config/cloudinary.js';
import ApiError from '../../utils/ApiError.js';

const MAX_FILE_SIZE = 5 * 1024 * 1024; // 5 MB

const sanitizeFileName = (name = 'file') =>
  String(name).replace(/[^a-zA-Z0-9._-]/g, '_');

const buildCloudinaryPublicId = (file, userId) => {
  const safeName = sanitizeFileName(file.originalname || 'document');
  const suffix = `${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
  const folder = `campusflow-erp/uploads/${userId || 'general'}`;
  const isPdf = file.mimetype === 'application/pdf';
  const baseName = isPdf
    ? safeName.endsWith('.pdf')
      ? safeName
      : `${safeName}.pdf`
    : safeName.replace(/\.[^.]+$/, '');

  return {
    folder,
    resourceType: isPdf ? 'raw' : 'image',
    publicIdName: `${suffix}-${baseName}`,
  };
};

export const isConfigured = () => Boolean(getCloudinary());

export const getStatus = () => {
  const creds = getCloudinaryCredentials();
  return {
    configured: Boolean(creds),
    cloudName: creds?.cloudName || '',
  };
};

export const uploadFile = async (file, userId) => {
  const cld = getCloudinary();
  if (!cld) {
    throw new Error('Cloudinary is not configured');
  }

  const { folder, resourceType, publicIdName } = buildCloudinaryPublicId(file, userId);

  const result = await new Promise((resolve, reject) => {
    const stream = cld.uploader.upload_stream(
      {
        folder,
        public_id: publicIdName,
        resource_type: resourceType,
        type: 'upload',
        overwrite: false,
      },
      (err, uploadResult) => {
        if (err) return reject(err);
        return resolve(uploadResult);
      }
    );
    stream.end(file.buffer);
  });

  const resolvedResourceType = result.resource_type || resourceType;
  const resolvedPublicId = result.public_id;

  return {
    fileId: encodeCloudinaryFileId(resolvedResourceType, resolvedPublicId),
    filePath: `/${resolvedPublicId}`,
    name: file.originalname,
    mimeType: file.mimetype,
    size: file.size,
    url: '',
    storageProvider: 'cloudinary',
    uploadedAt: new Date(),
  };
};

export const verifyFile = async (fileId) => {
  const cld = getCloudinary();
  if (!cld) {
    throw ApiError.badRequest('Cloudinary storage is not configured');
  }

  const decoded = decodeCloudinaryFileId(fileId);
  if (!decoded) {
    throw ApiError.badRequest('Invalid Cloudinary fileId');
  }

  let details;
  try {
    details = await cld.api.resource(decoded.publicId, {
      resource_type: decoded.resourceType,
    });
  } catch (err) {
    throw ApiError.badRequest(`Could not retrieve file details from Cloudinary: ${err.message}`);
  }

  const format = String(details.format || '').toLowerCase();
  const isPdf = decoded.resourceType === 'raw' && decoded.publicId.toLowerCase().endsWith('.pdf');
  const isAllowedFormat = ['pdf', 'jpg', 'jpeg', 'png'].includes(format) || isPdf;
  if (!isAllowedFormat) {
    throw ApiError.badRequest('Invalid file type. Only PDF, JPG, and PNG are allowed.');
  }

  if ((details.bytes || 0) > MAX_FILE_SIZE) {
    throw ApiError.badRequest('File size exceeds maximum allowed limit of 5 MB');
  }

  return {
    fileId,
    filePath: `/${details.public_id}`,
    name: decoded.publicId.split('/').pop() || 'document',
    mimeType: isPdf || format === 'pdf' ? 'application/pdf' : `image/${format || 'jpeg'}`,
    size: details.bytes || 0,
    url: '',
    storageProvider: 'cloudinary',
    uploadedAt: new Date(details.created_at || Date.now()),
  };
};

export const getSignedUrl = async (fileId) => {
  const cld = getCloudinary();
  if (!cld) {
    throw ApiError.notFound('Cloudinary storage is not configured to preview this file');
  }

  const decoded = decodeCloudinaryFileId(fileId);
  if (!decoded) {
    throw ApiError.notFound('Invalid Cloudinary attachment identifier');
  }

  let details = null;
  try {
    details = await cld.api.resource(decoded.publicId, {
      resource_type: decoded.resourceType,
    });
  } catch {
    // Proceed with decoded publicId + resourceType if Admin API lookup is unavailable
  }

  const signedUrl = cld.url(decoded.publicId, {
    resource_type: details?.resource_type || decoded.resourceType,
    type: details?.type || 'upload',
    version: details?.version,
    sign_url: true,
    secure: true,
  });

  const resolvedUrl = signedUrl || details?.secure_url;
  if (!resolvedUrl) {
    throw ApiError.notFound('Unable to generate a Cloudinary preview URL');
  }

  return {
    url: resolvedUrl,
    expiresIn: 3600,
    provider: 'cloudinary',
  };
};

export const deleteFile = async (fileId, userId, isAdmin = false) => {
  const cld = getCloudinary();
  const decoded = decodeCloudinaryFileId(fileId);
  if (!cld || !decoded) return;

  const isOwner = Boolean(userId && decoded.publicId.includes(`/${userId}/`));
  if (!isOwner && !isAdmin) {
    throw ApiError.forbidden('You are only authorized to delete files you uploaded');
  }

  try {
    await cld.uploader.destroy(decoded.publicId, {
      resource_type: decoded.resourceType,
      invalidate: true,
    });
  } catch {
    // non-fatal if file already deleted from storage
  }
};

export { isCloudinaryFileId };

export default {
  isConfigured,
  getStatus,
  uploadFile,
  verifyFile,
  getSignedUrl,
  deleteFile,
  isCloudinaryFileId,
};
