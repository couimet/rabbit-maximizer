import type { RepoFilter } from '../types/index.js';

const USER_PATTERN_PART_COUNT = 2;

/**
 * Parse REPO_FILTER from a JSON array string or a bare single pattern.
 * Infers the scope from pattern syntax:
 *   owner/*       → scope: "user"
 *   owner/repo    → scope: "repo"
 *
 *   ["couimet/*", "other-org/repo"]  →  [{pattern:"couimet/*", scope:"user"}, {pattern:"other-org/repo", scope:"repo"}]
 *   couimet/*                        →  [{pattern:"couimet/*", scope:"user"}]
 */
export const parseRepoFilter = (val: string | undefined): RepoFilter[] => {
  if (!val || val.trim() === '') return [];
  const raw = val.trim();
  let patterns: string[];
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.every((s: unknown) => typeof s === 'string')) {
      patterns = parsed;
    } else {
      patterns = [];
    }
  } catch {
    // A leading "[" means JSON was intended; a parse failure here is malformed
    // input that should fail config validation, not silently become a pattern.
    if (raw.startsWith('[')) return [];
    patterns = [raw];
  }

  return patterns.map((p) => {
    const parts = p.split('/');
    if (parts.length === USER_PATTERN_PART_COUNT && parts[1] === '*') {
      return { pattern: p, scope: 'user' as const };
    }
    return { pattern: p, scope: 'repo' as const };
  });
};
