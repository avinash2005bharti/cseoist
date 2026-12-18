import { v2 as cloudinary } from 'cloudinary';
import env from './env.js';

const CLOUDINARY_ID_PREFIX = 'cld_';
let cloudinaryConfigured = false;
let cloudinaryConfigKey = '';

const hasPlaceholder = (value = '') => /<[^>]+>|your_/i.test(String(value));

export const parseCloudinaryUrl = (rawUrl = '') => {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed || hasPlaceholder(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'cloudinary:') return null;
    const cloudName = parsed.hostname;
    const apiKey = decodeURIComponent(parsed.username || '');
    const apiSecret = decodeURIComponent(parsed.password || '');
    if (!cloudName || !apiKey || !apiSecret) return null;
    return { cloudName, apiKey, apiSecret };
  } catch {
    return null;
  }
};

export const getCloudinaryCredentials = () => {
  const fromUrl = parseCloudinaryUrl(env.CLOUDINARY_URL);
  const cloudName = String(env.CLOUDINARY_CLOUD_NAME || fromUrl?.cloudName || '').trim();
  const apiKey = String(env.CLOUDINARY_API_KEY || fromUrl?.apiKey || '').trim();
  const apiSecret = String(env.CLOUDINARY_API_SECRET || fromUrl?.apiSecret || '').trim();

  if (
    !cloudName ||
    !apiKey ||
    !apiSecret ||
    hasPlaceholder(cloudName) ||
    hasPlaceholder(apiKey) ||
    hasPlaceholder(apiSecret)
  ) {
    return null;
  }

  return { cloudName, apiKey, apiSecret };
};

export const getCloudinary = () => {
  const creds = getCloudinaryCredentials();
  if (!creds) {
    cloudinaryConfigured = false;
    cloudinaryConfigKey = '';
    return null;
  }

  const nextKey = `${creds.cloudName}:${creds.apiKey}:${creds.apiSecret}`;
  if (!cloudinaryConfigured || cloudinaryConfigKey !== nextKey) {
    cloudinary.config({
      cloud_name: creds.cloudName,
      api_key: creds.apiKey,
      api_secret: creds.apiSecret,
      secure: true,
    });
    cloudinaryConfigured = true;
    cloudinaryConfigKey = nextKey;
  }

  return cloudinary;
};

export const isCloudinaryFileId = (fileId = '') =>
  typeof fileId === 'string' && fileId.startsWith(CLOUDINARY_ID_PREFIX);

export const encodeCloudinaryFileId = (resourceType = 'image', publicId = '') => {
  const cleanType = ['image', 'raw', 'video'].includes(resourceType) ? resourceType : 'image';
  const encodedPublicId = Buffer.from(String(publicId), 'utf8').toString('base64url');
  return `${CLOUDINARY_ID_PREFIX}${cleanType}_${encodedPublicId}`;
};

export const decodeCloudinaryFileId = (fileId = '') => {
  if (!isCloudinaryFileId(fileId)) return null;
  const rest = fileId.slice(CLOUDINARY_ID_PREFIX.length);
  const sepIndex = rest.indexOf('_');
  if (sepIndex <= 0) return null;
  const resourceType = rest.slice(0, sepIndex);
  const encoded = rest.slice(sepIndex + 1);
  if (!encoded) return null;
  try {
    const publicId = Buffer.from(encoded, 'base64url').toString('utf8');
    if (!publicId) return null;
    return { resourceType, publicId };
  } catch {
    return null;
  }
};

export default getCloudinary;
