import { randomUUID } from 'node:crypto';
import SystemSetting from '../../models/SystemSetting.js';

const REQUEST_LIMIT = 40;
const WINDOW_MS = 60 * 1000;
const MAX_RETRIES = 5;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const NETWORK_ERROR_CODES = new Set([
  'ECONNABORTED',
  'ECONNREFUSED',
  'ECONNRESET',
  'EHOSTUNREACH',
  'EAI_AGAIN',
  'ENETUNREACH',
  'ENOTFOUND',
  'EPIPE',
  'ETIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET',
]);

const getHeader = (headers, name) => (
  typeof headers?.get === 'function'
    ? headers.get(name)
    : headers?.[name]
      || headers?.[name.toLowerCase()]
      || Object.entries(headers || {}).find(([key]) => key.toLowerCase() === name.toLowerCase())?.[1]
);

const getRetryAfterMs = (error) => {
  const value = getHeader(error.response?.headers, 'retry-after');
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? Math.max(0, timestamp - Date.now()) : null;
};

const isRateLimitError = (error) => {
  const status = Number(error?.response?.status || error?.status || error?.code);
  return status === 429 || (
    status === 403
    && /rateLimitExceeded|userRateLimitExceeded/i.test(JSON.stringify(error?.response?.data || {}))
  );
};

export const isRetryableGoogleSheetsError = (error) => {
  const message = String(error?.message || '');
  if (/proxy invariant|read-only and non-configurable data property/i.test(message)) return false;
  if (isRateLimitError(error)) return true;

  const status = Number(error?.response?.status || error?.status || error?.code);
  if (status) return [408, 425, 500, 502, 503, 504].includes(status);

  let current = error;
  while (current) {
    if (NETWORK_ERROR_CODES.has(String(current.code || '').toUpperCase())) return true;
    if (/Mongo(Network|ServerSelection)Error/.test(String(current.name || ''))) return true;
    if (['AbortError', 'FetchError'].includes(String(current.name || ''))) return true;
    current = current.cause;
  }
  if (error instanceof TypeError || error instanceof ReferenceError || error instanceof SyntaxError) {
    return false;
  }
  return false;
};

const reserveWriteSlot = async () => {
  const now = new Date();
  const cutoff = new Date(now.getTime() - WINDOW_MS);
  const reservationId = randomUUID();
  const bucket = SystemSetting.collection;
  const updatePipeline = [
    {
      $set: {
        'value.requests': {
          $filter: {
            input: { $ifNull: ['$value.requests', []] },
            as: 'request',
            cond: { $gt: ['$$request.at', cutoff] },
          },
        },
      },
    },
    {
      $set: {
        'value.requests': {
          $cond: [
            { $lt: [{ $size: '$value.requests' }, REQUEST_LIMIT] },
            {
              $concatArrays: [
                '$value.requests',
                [{ id: reservationId, at: now }],
              ],
            },
            '$value.requests',
          ],
        },
      },
    },
  ];

  let result;
  try {
    result = await bucket.findOneAndUpdate(
      { key: 'google_sheets_write_quota' },
      updatePipeline,
      { upsert: true, returnDocument: 'after' }
    );
  } catch (error) {
    if (error.code === 11000) return null;
    throw error;
  }

  const document = result?.value?.key ? result.value : result;
  const requests = document?.value?.requests || [];
  return requests.some((request) => request.id === reservationId)
    ? { requestsInWindow: requests.length }
    : null;
};

const acquireWriteSlot = async () => {
  for (;;) {
    const reservation = await reserveWriteSlot();
    if (reservation) {
      console.info(`[Google Sheets] Write slot reserved (${reservation.requestsInWindow}/${REQUEST_LIMIT} per rolling minute).`);
      return;
    }

    const now = Date.now();
    const oldest = await SystemSetting.findOne({ key: 'google_sheets_write_quota' })
      .select('value.requests')
      .lean();
    const oldestRequest = oldest?.value?.requests
      ?.map((request) => new Date(request.at).getTime())
      .filter(Number.isFinite)
      .sort((left, right) => left - right)[0];
    const waitMs = oldestRequest
      ? Math.max(250, oldestRequest + WINDOW_MS - now + Math.floor(Math.random() * 500))
      : 1000;
    console.info(`[Google Sheets] Rate limit reached; waiting ${waitMs}ms.`);
    await sleep(waitMs);
  }
};

const retryGoogleSheetsRequest = async (
  operation,
  request,
  pause = sleep,
  shouldRetry = isRetryableGoogleSheetsError,
) => {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      if (!shouldRetry(error) || attempt >= MAX_RETRIES) throw error;

      const retryAfterMs = getRetryAfterMs(error);
      const exponentialDelay = Math.min(30_000, 1000 * (2 ** attempt));
      const delayMs = retryAfterMs === null
        ? Math.floor(exponentialDelay / 2 + Math.random() * exponentialDelay)
        : retryAfterMs + Math.floor(Math.random() * 500);
      const status = Number(error.response?.status || error.status || error.code) || 'network';
      console.warn(`[Google Sheets] Transient ${status} failure for ${request}; retry ${attempt + 1}/${MAX_RETRIES} in ${delayMs}ms.`);
      await pause(delayMs);
    }
  }
};

export const retryGoogleSheetsWrite = retryGoogleSheetsRequest;
export const runGoogleSheetsRequest = (operation, request, pause = sleep) => (
  retryGoogleSheetsRequest(operation, request, pause)
);

export const runQuotaAwareWrite = async (
  operation,
  request,
  { retryAmbiguous = true } = {},
) => retryGoogleSheetsRequest(
  async () => {
    await acquireWriteSlot();
    console.info(`[Google Sheets] API write request: ${request}.`);
    return operation();
  },
  request,
  sleep,
  (error) => (
    isRetryableGoogleSheetsError(error)
    && (retryAmbiguous || isRateLimitError(error))
  ),
);
