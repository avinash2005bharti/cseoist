import env from './env.js';

// Helper to normalize origin string (trim and strip trailing slash)
export const normalizeOrigin = (url) => {
  if (!url) return '';
  const trimmed = String(url).trim().replace(/\/+$/, '');
  try {
    return new URL(trimmed).origin;
  } catch {
    return trimmed;
  }
};

// Trusted PaaS hosting suffixes so primary & backup frontend deployments work
// seamlessly without redeploying backend env vars (unless CORS_STRICT=true).
const DEFAULT_HOSTING_ORIGIN_PATTERNS = [
  'https://*.vercel.app',
  'https://*.netlify.app',
  'https://*.onrender.com',
  'https://*.onvoroa.com',
  'https://*.pages.dev',
  'https://*.up.railway.app',
  'https://*.fly.dev',
  'https://*.github.io',
  'https://*.web.app',
  'https://*.firebaseapp.com',
];

const wildcardToRegex = (pattern) => {
  const escaped = pattern
    .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '[^/]+');
  return new RegExp(`^${escaped}$`, 'i');
};

export const splitOrigins = (raw) =>
  String(raw || '')
    .replace(/^['"]+|['"]+$/g, '')
    .split(/\s*\|\|\s*|\s*,\s*|\s*;\s*|\r?\n|\s+(?=https?:\/\/)/)
    .map((entry) => entry.trim().replace(/^['"]+|['"]+$/g, '').replace(/\/+$/, ''))
    .filter(Boolean);

/**
 * Build dynamic list of allowed origins & wildcard patterns from .env configuration
 */
export const getAllowedOrigins = () => {
  const exactOrigins = new Set();
  const patternMatchers = [];

  const registerOriginEntry = (entry) => {
    if (!entry) return;
    if (entry === '*') {
      exactOrigins.add('*');
      return;
    }
    if (entry.includes('*')) {
      patternMatchers.push(wildcardToRegex(entry));
      return;
    }
    exactOrigins.add(normalizeOrigin(entry));
  };

  // 1. Primary & Backup Client URLs (each supports comma-separated values)
  splitOrigins(env.CLIENT_URL).forEach(registerOriginEntry);
  splitOrigins(env.BACKUP_CLIENT_URL).forEach(registerOriginEntry);

  // 2. Comma-separated ALLOWED_ORIGINS from .env (supports exact URLs & wildcards)
  splitOrigins(env.ALLOWED_ORIGINS).forEach(registerOriginEntry);

  // 3. Fallback defaults for local development
  if (env.NODE_ENV === 'development') {
    exactOrigins.add('http://localhost:5173');
    exactOrigins.add('http://localhost:3000');
    exactOrigins.add('http://127.0.0.1:5173');
    exactOrigins.add('http://127.0.0.1:3000');
  }

  // 4. Allow standard HTTPS hosting deployments unless CORS_STRICT=true
  if (!env.CORS_STRICT) {
    DEFAULT_HOSTING_ORIGIN_PATTERNS.forEach(registerOriginEntry);
  }

  return { exactOrigins, patternMatchers };
};

export const isOriginAllowed = (origin) => {
  if (!origin) return true;
  if (env.CORS_ALLOW_ALL) return true;

  const { exactOrigins, patternMatchers } = getAllowedOrigins();
  const reqOrigin = normalizeOrigin(origin);

  if (exactOrigins.has('*') || exactOrigins.has(reqOrigin)) {
    return true;
  }

  if (patternMatchers.some((regex) => regex.test(reqOrigin))) {
    return true;
  }

  if (env.NODE_ENV === 'development' && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(reqOrigin)) {
    return true;
  }

  return false;
};

export const corsOptions = {
  origin: (origin, callback) => {
    // Allow non-browser requests (mobile apps, curl, Postman, server-to-server)
    if (!origin) return callback(null, true);

    if (isOriginAllowed(origin)) {
      return callback(null, true);
    }

    return callback(new Error(`Origin ${origin} not allowed by CORS policy`));
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With'],
  exposedHeaders: ['set-cookie'],
  optionsSuccessStatus: 204,
};

export default corsOptions;
