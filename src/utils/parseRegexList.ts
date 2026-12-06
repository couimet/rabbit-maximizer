/**
 * Parse a list-valued env key whose bare form is a regular expression. A JSON
 * array of strings is the list. Any other value is a bare pattern, so a
 * malformed list reaches schema validation and fails startup with the key and
 * the value named.
 */
export const parseRegexList = (val: string | undefined): string[] | undefined => {
  if (!val || val.trim() === '') return undefined;
  const raw = val.trim();
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.every((s: unknown) => typeof s === 'string')) return parsed;
  } catch {
    // Not JSON: the value is a bare pattern.
  }
  return [raw];
};
