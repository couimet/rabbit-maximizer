import { isCompilableRegex } from './isCompilableRegex.js';

/**
 * Parse a list-valued env key whose bare form is a regular expression. A value
 * that fails JSON parsing and starts with "[" stays a bare pattern only when it
 * compiles as a regular expression. Otherwise JSON was intended, and a malformed
 * list falls back to an empty list.
 */
export const parseRegexList = (val: string | undefined): string[] | undefined => {
  if (!val || val.trim() === '') return undefined;
  const raw = val.trim();
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.every((s: unknown) => typeof s === 'string')) return parsed;
    return raw.startsWith('[') ? [] : [raw];
  } catch {
    return raw.startsWith('[') && !isCompilableRegex(raw) ? [] : [raw];
  }
};
