import { gzipSync } from 'node:zlib';
import jwt from 'jsonwebtoken';
import env from '../config/env.js';

const DEFAULT_AUTH_TTL_MS = 60 * 1000;
const DEFAULT_RESPONSE_TTL_MS = 60 * 1000;
const SLOW_VOLATILITY_TTL_MS = 120 * 1000;
const MAX_CACHE_ENTRIES = 600;
const MIN_GZIP_BYTES = 1024;

const authCache = new Map();
const responseCache = new Map();

const pruneMap = (map, maxSize = MAX_CACHE_ENTRIES) => {
  const now = Date.now();
  for (const [k, entry] of map.entries()) {
    if (entry.expiresAt <= now) {
      map.delete(k);
    }
  }
  while (map.size > maxSize) {
    const oldestKey = map.keys().next().value;
    if (oldestKey === undefined) break;
    map.delete(oldestKey);
  }
};

export const getCachedAuthUser = (userId) => {
  if (!userId || (env.NODE_ENV === 'test' && !globalThis.__ENABLE_FAST_CACHE_TEST__)) return null;
  const key = String(userId);
  const entry = authCache.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    authCache.delete(key);
    return null;
  }
  return entry.value;
};

export const setCachedAuthUser = (userId, value, ttlMs = DEFAULT_AUTH_TTL_MS) => {
  if (!userId || !value || (env.NODE_ENV === 'test' && !globalThis.__ENABLE_FAST_CACHE_TEST__)) return;
  if (authCache.size >= MAX_CACHE_ENTRIES) pruneMap(authCache);
  authCache.set(String(userId), {
    value,
    expiresAt: Date.now() + ttlMs,
  });
};

export const invalidateAuthCache = (userId = null) => {
  if (!userId) {
    authCache.clear();
    return;
  }
  authCache.delete(String(userId));
};

export const invalidateResponseCache = (namespaces = ['all']) => {
  const targets = Array.isArray(namespaces) ? namespaces : [namespaces];
  if (targets.includes('all')) {
    responseCache.clear();
    return;
  }
  const targetSet = new Set(targets.filter(Boolean));
  if (targetSet.size === 0) return;

  for (const [key, entry] of responseCache.entries()) {
    if (!entry.namespaces || entry.namespaces.some((ns) => targetSet.has(ns))) {
      responseCache.delete(key);
    }
  }
};

export const clearAllFastCaches = () => {
  authCache.clear();
  responseCache.clear();
};

const getNamespacesForPath = (path = '') => {
  const p = String(path || '').toLowerCase();
  const ns = new Set();

  if (p.startsWith('/auth')) {
    ns.add('auth');
    ns.add('users');
  } else if (p.startsWith('/considerations')) {
    ns.add('considerations');
    ns.add('dashboard');
    ns.add('reports');
  } else if (p.startsWith('/leaves')) {
    ns.add('leaves');
    ns.add('dashboard');
    ns.add('reports');
  } else if (p.startsWith('/dashboard')) {
    ns.add('dashboard');
  } else if (p.startsWith('/reports')) {
    ns.add('reports');
  } else if (p.startsWith('/sections')) {
    ns.add('sections');
    ns.add('dashboard');
    ns.add('mentor-groups');
  } else if (p.startsWith('/mentor-groups')) {
    ns.add('mentor-groups');
    ns.add('sections');
    ns.add('dashboard');
  } else if (p.startsWith('/students')) {
    ns.add('students');
    ns.add('sections');
    ns.add('dashboard');
    ns.add('considerations');
    ns.add('leaves');
  } else if (p.startsWith('/teachers')) {
    ns.add('teachers');
    ns.add('mentor-groups');
    ns.add('dashboard');
  } else if (p.startsWith('/users')) {
    ns.add('users');
    ns.add('students');
    ns.add('teachers');
    ns.add('dashboard');
  } else if (p.startsWith('/notifications')) {
    ns.add('notifications');
  } else if (p.startsWith('/notices')) {
    ns.add('notices');
  } else if (p.startsWith('/settings')) {
    ns.add('settings');
  } else if (p.startsWith('/audit')) {
    ns.add('audit');
  } else if (p.startsWith('/import')) {
    ns.add('all');
  }

  return Array.from(ns);
};

const isCacheableGetPath = (path = '') => {
  const p = String(path || '').toLowerCase();
  if (p === '/auth/me') {
    return true;
  }
  if (
    p.startsWith('/health') ||
    p.startsWith('/ready') ||
    p.startsWith('/auth') ||
    p.startsWith('/uploads') ||
    p.startsWith('/google-sheets') ||
    p.includes('/export') ||
    p.includes('/preview')
  ) {
    return false;
  }

  return (
    p.startsWith('/considerations') ||
    p.startsWith('/leaves') ||
    p.startsWith('/dashboard') ||
    p.startsWith('/reports') ||
    p.startsWith('/sections') ||
    p.startsWith('/notices') ||
    p.startsWith('/notifications') ||
    p.startsWith('/settings') ||
    p.startsWith('/students') ||
    p.startsWith('/teachers') ||
    p.startsWith('/mentor-groups') ||
    p.startsWith('/users') ||
    p.startsWith('/audit')
  );
};

const getTtlForPath = (path = '') => {
  const p = String(path || '').toLowerCase();
  if (
    p.startsWith('/sections') ||
    p.startsWith('/settings') ||
    p.startsWith('/notices') ||
    p.startsWith('/teachers')
  ) {
    return SLOW_VOLATILITY_TTL_MS;
  }
  return DEFAULT_RESPONSE_TTL_MS;
};

const acceptsGzip = (req) =>
  /\bgzip\b/i.test(String(req.headers['accept-encoding'] || ''));

const sendBufferedResponse = (req, res, entry, cacheStatus = 'MISS') => {
  res.setHeader('Content-Type', entry.contentType || 'application/json; charset=utf-8');
  res.setHeader('Vary', 'Accept-Encoding, Authorization');
  res.setHeader('X-Cache', cacheStatus);

  if (entry.gzipBuffer && acceptsGzip(req)) {
    res.setHeader('Content-Encoding', 'gzip');
    res.setHeader('Content-Length', entry.gzipBuffer.length);
    return res.status(entry.statusCode).send(entry.gzipBuffer);
  }

  res.setHeader('Content-Length', entry.bodyBuffer.length);
  return res.status(entry.statusCode).send(entry.bodyBuffer);
};

const getInvalidationTargetsForMutation = (path = '') => {
  const p = String(path || '').toLowerCase();
  if (p.startsWith('/auth/login') || p.startsWith('/auth/refresh') || p.startsWith('/auth/logout')) {
    return { responses: [], invalidateAuth: false };
  }
  if (p.startsWith('/auth') || p.startsWith('/users') || p.startsWith('/teachers') || p.startsWith('/students') || p.startsWith('/mentor-groups') || p.startsWith('/sections') || p.startsWith('/import')) {
    return { responses: ['all'], invalidateAuth: true };
  }
  if (p.startsWith('/considerations') || p.startsWith('/leaves')) {
    return {
      responses: ['considerations', 'leaves', 'dashboard', 'reports', 'notifications', 'audit'],
      invalidateAuth: false,
    };
  }
  const ns = getNamespacesForPath(p);
  return {
    responses: ns.length > 0 ? ns : ['all'],
    invalidateAuth: false,
  };
};

/**
 * Middleware combining:
 * 1) Fast automatic invalidation on mutating HTTP methods
 * 2) Pre-compressed response caching on read-only JSON GET routes
 * 3) Level-1 gzip compression for payloads >= 1 KB even on cache misses
 */
export const fastApiCacheAndCompression = (req, res, next) => {
  if (env.NODE_ENV === 'test' && !req.app?.locals?.enableFastCacheInTest) {
    return next();
  }

  const reqPath = req.path || '/';
  const method = req.method.toUpperCase();

  if (method !== 'GET' && method !== 'HEAD') {
    res.on('finish', () => {
      if (res.statusCode < 400) {
        const { responses, invalidateAuth } = getInvalidationTargetsForMutation(reqPath);
        if (responses.length > 0) invalidateResponseCache(responses);
        if (invalidateAuth) invalidateAuthCache();
      }
    });
    return next();
  }

  const cacheControl = String(req.headers['cache-control'] || '').toLowerCase();
  const bypassCache = cacheControl.includes('no-cache') || req.query?._nocache === '1';
  const cacheable = !bypassCache && isCacheableGetPath(reqPath);

  let cacheKey = null;
  if (cacheable) {
    const authHeader = req.headers.authorization || '';
    let userScope = 'anon';

    if (authHeader.startsWith('Bearer ')) {
      const token = authHeader.slice(7).trim();
      try {
        const decoded = jwt.verify(token, env.JWT_ACCESS_SECRET);
        if (decoded.sharedTeacher) {
          userScope = `shared:${decoded.passcodeVersion ?? ''}`;
        } else if (decoded.id) {
          userScope = String(decoded.id);
        }
      } catch {
        // Invalid/expired token: let auth middleware handle 401 cleanly
        return next();
      }
    }

    cacheKey = `${userScope}|${req.originalUrl}`;
    const hit = responseCache.get(cacheKey);
    if (hit) {
      if (hit.expiresAt > Date.now()) {
        return sendBufferedResponse(req, res, hit, 'HIT');
      }
      responseCache.delete(cacheKey);
    }
  }

  const originalJson = res.json.bind(res);
  res.json = (payload) => {
    const statusCode = res.statusCode || 200;
    let bodyBuffer;
    try {
      bodyBuffer = Buffer.from(JSON.stringify(payload), 'utf8');
    } catch {
      return originalJson(payload);
    }

    const gzipBuffer =
      bodyBuffer.length >= MIN_GZIP_BYTES ? gzipSync(bodyBuffer, { level: 1 }) : null;
    const entry = {
      statusCode,
      bodyBuffer,
      gzipBuffer,
      contentType: 'application/json; charset=utf-8',
      namespaces: getNamespacesForPath(reqPath),
      expiresAt: Date.now() + getTtlForPath(reqPath),
    };

    if (cacheKey && statusCode >= 200 && statusCode < 300) {
      if (responseCache.size >= MAX_CACHE_ENTRIES) pruneMap(responseCache);
      responseCache.set(cacheKey, entry);
    }

    return sendBufferedResponse(req, res, entry, cacheKey ? 'MISS' : 'BYPASS');
  };

  return next();
};

export default {
  getCachedAuthUser,
  setCachedAuthUser,
  invalidateAuthCache,
  invalidateResponseCache,
  clearAllFastCaches,
  fastApiCacheAndCompression,
};
