/**
 * Parse a list-valued env key from a JSON array string or a bare single value.
 *   ["seat is missing", "not allowed"]  →  ["seat is missing", "not allowed"]
 *   seat is missing                     →  ["seat is missing"]
 *
 * A leading "[" means JSON was intended; a parse failure is malformed input.
 */
export const parsePhraseList = (val: string | undefined): string[] | undefined => {
  if (!val || val.trim() === '') return undefined;
  const raw = val.trim();
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.every((s: unknown) => typeof s === 'string')) return parsed;
    // A leading "[" means JSON was intended; anything else is a bare phrase.
    return raw.startsWith('[') ? [] : [raw];
  } catch {
    return raw.startsWith('[') ? [] : [raw];
  }
};
