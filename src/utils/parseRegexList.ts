import { isCompilableRegex } from './isCompilableRegex.js';

/**
 * Parse a list-valued env key whose bare form is a regular expression. A JSON
 * array of strings is the list. Any other value is a bare pattern, except a
 * value that starts with "[" and does not compile as a regular expression:
 * that is a malformed list, and it falls back to an empty list.
 */
export const parseRegexList = (val: string | undefined): string[] | undefined => {
  if (!val || val.trim() === '') return undefined;
  const raw = val.trim();
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.every((s: unknown) => typeof s === 'string')) return parsed;
  } catch {
    // Not JSON: the bare-pattern test below decides.
  }
  return raw.startsWith('[') && !isCompilableRegex(raw) ? [] : [raw];
};
