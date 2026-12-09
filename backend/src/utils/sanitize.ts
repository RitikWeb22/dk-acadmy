/**
 * Sanitize utilities for input handling, regex escaping, and bounded pagination.
 */

export const escapeRegex = (str: string, maxLen = 120): string => {
  return String(str || '')
    .slice(0, maxLen)
    .replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
};

export const getPagination = (page?: any, limit?: any, defaultLimit = 20, maxLimit = 100) => {
  const parsedPage = Math.max(Math.floor(Number(page)) || 1, 1);
  const parsedLimit = Math.min(Math.max(Math.floor(Number(limit)) || defaultLimit, 1), maxLimit);
  const skip = (parsedPage - 1) * parsedLimit;
  return { page: parsedPage, limit: parsedLimit, skip };
};
