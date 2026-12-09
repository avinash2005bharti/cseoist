import ApiError from './ApiError.js';

const parsePositiveInteger = (value, fallback, field) => {
  if (value === undefined || value === null || value === '') return fallback;

  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw ApiError.badRequest(`${field} must be a positive integer`);
  }
  return parsed;
};

export const parsePagination = (query = {}, options = {}) => {
  const {
    defaultLimit = 20,
    maxLimit = 100,
    allLimit = 1000,
    allowAll = true,
  } = options;
  const isAll = allowAll && query && (query.all === 'true' || query.all === true);
  const page = isAll ? 1 : parsePositiveInteger(query?.page, 1, 'page');
  const requestedLimit = isAll
    ? allLimit
    : parsePositiveInteger(query?.limit, defaultLimit, 'limit');
  const limit = isAll ? Math.min(allLimit, 1000) : Math.min(maxLimit, requestedLimit);
  const skip = isAll ? 0 : (page - 1) * limit;

  if (!Number.isSafeInteger(skip)) {
    throw ApiError.badRequest('page is too large');
  }

  return { page, limit, skip, isAll };
};

export const buildPaginationMeta = (total, page, limit) => {
  const normalizedTotal = Math.max(0, Number(total) || 0);
  const totalPages = Math.ceil(normalizedTotal / limit);
  return {
    page,
    limit,
    total: normalizedTotal,
    totalPages,
    hasNextPage: page < totalPages,
    hasPreviousPage: page > 1,
  };
};

export default {
  parsePagination,
  buildPaginationMeta,
};
