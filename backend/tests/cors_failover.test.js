import test from 'node:test';
import assert from 'node:assert/strict';
import env, { envSchema, normalizeEnvAliases } from '../src/config/env.js';
import { isOriginAllowed, corsOptions } from '../src/config/cors.js';
import { extractSocketClientOrigin, getSocketConnectionSummary } from '../src/sockets/index.js';

const withEnv = async (overrides, fn) => {
  const previous = {};
  for (const [key, val] of Object.entries(overrides)) {
    previous[key] = env[key];
    env[key] = val;
  }
  try {
    return await fn();
  } finally {
    for (const [key, val] of Object.entries(previous)) {
      env[key] = val;
    }
  }
};

test('allows primary, backup, and standard PaaS frontend deployment origins without redeploying backend', async () => {
  await withEnv(
    {
      NODE_ENV: 'production',
      CLIENT_URL: 'https://primary-campusflow.example.com',
      BACKUP_CLIENT_URL: 'https://backup-campusflow.example.com',
      ALLOWED_ORIGINS: '',
      CORS_ALLOW_ALL: false,
      CORS_STRICT: false,
    },
    async () => {
      assert.equal(isOriginAllowed('https://primary-campusflow.example.com/'), true);
      assert.equal(isOriginAllowed('https://backup-campusflow.example.com'), true);
      assert.equal(isOriginAllowed('https://cseoist-git-main.vercel.app'), true);
      assert.equal(isOriginAllowed('https://cseoist-backup.netlify.app'), true);
      assert.equal(isOriginAllowed('https://cseoist-ui.onrender.com'), true);
      assert.equal(isOriginAllowed('https://cseoist.onvoroa.com'), true);
      assert.equal(isOriginAllowed('https://cseoist.pages.dev'), true);
      assert.equal(isOriginAllowed('https://evil-untrusted-site.example.org'), false);
    }
  );
});

test('supports wildcard subdomains and strict mode in CORS configuration', async () => {
  await withEnv(
    {
      NODE_ENV: 'production',
      CLIENT_URL: 'https://app.college.edu',
      BACKUP_CLIENT_URL: '',
      ALLOWED_ORIGINS: 'https://*.college.edu',
      CORS_ALLOW_ALL: false,
      CORS_STRICT: true,
    },
    async () => {
      assert.equal(isOriginAllowed('https://app.college.edu'), true);
      assert.equal(isOriginAllowed('https://backup.college.edu'), true);
      assert.equal(isOriginAllowed('https://random.vercel.app'), false);
    }
  );
});

test('supports || and comma separated multiple URLs including trailing separators', async () => {
  await withEnv(
    {
      NODE_ENV: 'production',
      CLIENT_URL: 'https://front1.example.com || https://front2.example.com ||',
      BACKUP_CLIENT_URL: 'https://backup1.example.com || https://backup2.example.com, https://backup3.example.com',
      ALLOWED_ORIGINS: 'https://extra1.example.com || https://*.custom.edu ||',
      CORS_ALLOW_ALL: false,
      CORS_STRICT: true,
    },
    async () => {
      assert.equal(isOriginAllowed('https://front1.example.com'), true);
      assert.equal(isOriginAllowed('https://front2.example.com'), true);
      assert.equal(isOriginAllowed('https://backup1.example.com'), true);
      assert.equal(isOriginAllowed('https://backup2.example.com'), true);
      assert.equal(isOriginAllowed('https://backup3.example.com'), true);
      assert.equal(isOriginAllowed('https://extra1.example.com'), true);
      assert.equal(isOriginAllowed('https://portal.custom.edu'), true);
      assert.equal(isOriginAllowed('https://blocked.example.net'), false);
    }
  );
});

test('envSchema accepts empty optional backup/CORS keys, aliases, and case-insensitive booleans', () => {
  const sample = normalizeEnvAliases({
    NODE_ENV: '',
    PORT: '',
    CLIENT_URLS: 'https://f1.vercel.app || https://f2.pages.dev',
    BACKUP_CLIENT_URLS: 'https://b1.netlify.app || https://b2.onrender.com',
    CORS_ORIGINS: 'https://custom.edu ||',
    CORS_ALLOW_ALL: 'TRUE',
    CORS_STRICT: '',
    MONGO_URI: 'mongodb://localhost:27017/testdb',
    JWT_SECRET: 'a_very_long_secret_key_for_testing_purposes_1234',
    GOOGLE_SHEETS_AUTH_MODE: '',
  });
  const parsed = envSchema.parse(sample);
  assert.equal(parsed.NODE_ENV, 'development');
  assert.equal(parsed.PORT, 5000);
  assert.equal(parsed.CLIENT_URL, 'https://f1.vercel.app || https://f2.pages.dev');
  assert.equal(parsed.BACKUP_CLIENT_URL, 'https://b1.netlify.app || https://b2.onrender.com');
  assert.equal(parsed.ALLOWED_ORIGINS, 'https://custom.edu ||');
  assert.equal(parsed.CORS_ALLOW_ALL, true);
  assert.equal(parsed.CORS_STRICT, false);
  assert.equal(parsed.MONGODB_URI, 'mongodb://localhost:27017/testdb');
  assert.equal(parsed.JWT_ACCESS_SECRET, 'a_very_long_secret_key_for_testing_purposes_1234');
  assert.equal(parsed.GOOGLE_SHEETS_AUTH_MODE, 'service-account');
});

test('allows any origin when CORS_ALLOW_ALL is enabled and passes credentials callback', async () => {
  await withEnv(
    {
      NODE_ENV: 'production',
      CORS_ALLOW_ALL: true,
      CORS_STRICT: true,
    },
    async () => {
      assert.equal(isOriginAllowed('https://any-custom-backup.example.org'), true);
      await new Promise((resolve, reject) => {
        corsOptions.origin('https://any-custom-backup.example.org', (err, allowed) => {
          if (err) return reject(err);
          assert.equal(allowed, true);
          resolve();
        });
      });
    }
  );
  assert.equal(corsOptions.optionsSuccessStatus, 204);
});

test('extractSocketClientOrigin and getSocketConnectionSummary report frontend origin and socket status', () => {
  assert.equal(
    extractSocketClientOrigin({ origin: 'https://cseoist-b43a.onrender.com/' }),
    'https://cseoist-b43a.onrender.com'
  );
  assert.equal(
    extractSocketClientOrigin({ referer: 'https://cseoist.onvoroa.com/login' }),
    'https://cseoist.onvoroa.com'
  );
  assert.equal(extractSocketClientOrigin({}), 'direct/same-origin');
  assert.equal(getSocketConnectionSummary('https://cseoist-b43a.onrender.com'), 'disconnected');
});
