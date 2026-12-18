import dotenv from 'dotenv';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(__dirname, '../../.env') });
dotenv.config({ path: path.resolve(__dirname, '../../env') });
dotenv.config();

/**
 * Accepted .env keys and aliases:
 * - Database:       MONGODB_URI | MONGO_URI
 * - JWT:            JWT_ACCESS_SECRET | JWT_SECRET, JWT_REFRESH_SECRET
 * - Client / CORS:  CLIENT_URL | CLIENT_URLS | FRONTEND_URL,
 *                   BACKUP_CLIENT_URL | BACKUP_CLIENT_URLS | BACKUP_FRONTEND_URL,
 *                   ALLOWED_ORIGINS | CORS_ORIGIN | CORS_ORIGINS,
 *                   CORS_ALLOW_ALL, CORS_STRICT
 *                   (Multiple URLs may be separated by "||" or ",")
 * - Email:          EMAIL_FROM | BREVO_SENDER_EMAIL, EMAIL_ENABLED, BREVO_API_KEY
 * - Google Sheets:  GOOGLE_SHEETS_CONSIDERATIONS_SPREADSHEET_ID | GOOGLE_SHEETS_SPREADSHEET_ID,
 *                   GOOGLE_SHEETS_LEAVES_SPREADSHEET_ID, GOOGLE_SHEETS_AUTH_MODE
 */
export const normalizeEnvAliases = (rawEnv = process.env) => {
  if (!rawEnv.JWT_ACCESS_SECRET && rawEnv.JWT_SECRET) {
    rawEnv.JWT_ACCESS_SECRET = rawEnv.JWT_SECRET;
  }
  if (!rawEnv.MONGODB_URI && rawEnv.MONGO_URI) {
    rawEnv.MONGODB_URI = rawEnv.MONGO_URI;
  }
  if (!rawEnv.EMAIL_FROM && rawEnv.BREVO_SENDER_EMAIL) {
    rawEnv.EMAIL_FROM = rawEnv.BREVO_SENDER_EMAIL;
  }
  if (!rawEnv.CLIENT_URL) {
    rawEnv.CLIENT_URL = rawEnv.CLIENT_URLS || rawEnv.FRONTEND_URL || '';
  }
  if (!rawEnv.BACKUP_CLIENT_URL) {
    rawEnv.BACKUP_CLIENT_URL = rawEnv.BACKUP_CLIENT_URLS || rawEnv.BACKUP_FRONTEND_URL || '';
  }
  if (!rawEnv.ALLOWED_ORIGINS) {
    rawEnv.ALLOWED_ORIGINS = rawEnv.CORS_ORIGIN || rawEnv.CORS_ORIGINS || '';
  }
  return rawEnv;
};

normalizeEnvAliases(process.env);

const emptyToUndefined = (value) =>
  typeof value === 'string' && value.trim() === '' ? undefined : value;

const booleanEnv = (defaultValue = false) =>
  z
    .union([z.boolean(), z.string()])
    .optional()
    .transform((value) => {
      if (value === undefined) return defaultValue;
      if (typeof value === 'boolean') return value;
      const clean = value.trim().toLowerCase();
      if (clean === '') return defaultValue;
      return ['true', '1', 'yes', 'on'].includes(clean);
    });

const numberEnv = (schema) => z.preprocess(emptyToUndefined, schema);

export const envSchema = z.object({
  NODE_ENV: z.preprocess(
    emptyToUndefined,
    z.enum(['development', 'production', 'test']).default('development')
  ),
  TRUST_PROXY: numberEnv(z.coerce.number().int().min(0).default(0)),
  PORT: numberEnv(z.coerce.number().default(5000)),

  // Client / Backup Client / CORS (each supports "||" or "," separated URLs)
  CLIENT_URL: z.preprocess(emptyToUndefined, z.string().default('http://localhost:5173')),
  BACKUP_CLIENT_URL: z.string().optional().default(''),
  ALLOWED_ORIGINS: z.string().optional().default(''),
  CORS_ALLOW_ALL: booleanEnv(false),
  CORS_STRICT: booleanEnv(false),

  MONGODB_URI: z.preprocess(
    emptyToUndefined,
    z.string().default('mongodb://localhost:27017/campusflow_lite')
  ),
  JWT_ACCESS_SECRET: z.string().optional().default(''),
  JWT_REFRESH_SECRET: z.string().optional().default(''),
  ACCESS_TOKEN_TTL: z.preprocess(emptyToUndefined, z.string().default('15m')),
  REFRESH_TOKEN_TTL_DAYS: numberEnv(z.coerce.number().default(7)),
  COOKIE_SECURE: booleanEnv(false),

  IMAGEKIT_PUBLIC_KEY: z.string().optional().default(''),
  IMAGEKIT_PRIVATE_KEY: z.string().optional().default(''),
  IMAGEKIT_URL_ENDPOINT: z.string().optional().default(''),

  // Cloudinary (Backup & Failover Storage for Images and PDF Files)
  CLOUDINARY_CLOUD_NAME: z.string().optional().default(''),
  CLOUDINARY_API_KEY: z.string().optional().default(''),
  CLOUDINARY_API_SECRET: z.string().optional().default(''),
  CLOUDINARY_URL: z.string().optional().default(''),
  STORAGE_PRIMARY_PROVIDER: z.preprocess(
    emptyToUndefined,
    z.enum(['imagekit', 'cloudinary']).default('imagekit')
  ),
  STORAGE_MIRROR_BACKUP: booleanEnv(false),

  LEAVE_MAX_DAYS: numberEnv(z.coerce.number().default(30)),
  LEAVE_BACKDATE_DAYS: numberEnv(z.coerce.number().default(7)),
  ESCALATION_HOURS: numberEnv(z.coerce.number().default(48)),
  TZ: z.preprocess(emptyToUndefined, z.string().default('Asia/Kolkata')),

  // Google OAuth Configuration
  GOOGLE_CLIENT_ID: z.string().optional().default(''),
  GOOGLE_CLIENT_SECRET: z.string().optional().default(''),
  GOOGLE_CALLBACK_URL: z.string().optional().default(''),

  EMAIL_ENABLED: booleanEnv(false),
  BREVO_API_KEY: z.string().optional().default(''),
  EMAIL_FROM: z.preprocess(emptyToUndefined, z.string().default('no-reply@campusflow.edu')),

  // PWA Web Push Configuration
  VAPID_PUBLIC_KEY: z.string().optional().default(''),
  VAPID_PRIVATE_KEY: z.string().optional().default(''),
  VAPID_SUBJECT: z.string().optional().default(''),

  // Consideration & Attendance Review Reminders
  // Midday: 1:00 PM IST (between 12:30 PM and 1:30 PM)
  REMINDER_MIDDAY_CRON: z.preprocess(emptyToUndefined, z.string().default('0 13 * * *')),
  // Afternoon: 4:00 PM IST (window close, between 4:00 PM and 4:30 PM)
  REMINDER_AFTERNOON_CRON: z.preprocess(emptyToUndefined, z.string().default('0 16 * * *')),
  BYPASS_CONSIDERATION_WINDOW: z.string().optional().default('false'),

  GOOGLE_SHEETS_SPREADSHEET_ID: z.string().optional().default(''),
  GOOGLE_SHEETS_CONSIDERATIONS_SPREADSHEET_ID: z
    .string()
    .optional()
    .default(process.env.GOOGLE_SHEETS_CONSIDERATIONS_SPREADSHEET_ID || process.env.GOOGLE_SHEETS_SPREADSHEET_ID || ''),
  GOOGLE_SHEETS_LEAVES_SPREADSHEET_ID: z.string().optional().default(''),
  GOOGLE_SHEETS_TAB_NAME: z.preprocess(emptyToUndefined, z.string().default('Sheet1')),
  GOOGLE_SHEETS_AUTH_MODE: z.preprocess(
    emptyToUndefined,
    z.enum(['service-account', 'application-default']).default('service-account')
  ),
  GOOGLE_SERVICE_ACCOUNT_KEY_PATH: z.preprocess(
    emptyToUndefined,
    z.string().default('./secrets/google-service-account.json')
  ),
});

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  console.error('❌ Invalid environment variables:', parsed.error.format());
  throw new Error('Environment configuration error');
}

if (parsed.data.NODE_ENV === 'production') {
  for (const [name, value] of Object.entries({
    JWT_ACCESS_SECRET: parsed.data.JWT_ACCESS_SECRET,
    JWT_REFRESH_SECRET: parsed.data.JWT_REFRESH_SECRET,
  })) {
    if (value.length < 32 || /change_in_production/i.test(value)) {
      throw new Error(`${name} must be a high-entropy secret of at least 32 characters in production`);
    }
  }
}

export const env = parsed.data;
export default env;
