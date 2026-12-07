import { classifyPollProgress, MS_PER_SECOND } from '../../src/utils/index.js';

import { getUniqueDate } from '@couimet/dynamic-testing';
import { describe, expect, it } from '@jest/globals';

const STALE_AFTER_MS = 4 * 90 * MS_PER_SECOND;

describe('classifyPollProgress', () => {
  it('returns idle when the started marker is absent', () => {
    const now = getUniqueDate();

    expect(classifyPollProgress(undefined, undefined, now, STALE_AFTER_MS)).toBe('idle');
  });

  it('returns idle when the completed marker equals the started marker', () => {
    const now = getUniqueDate();
    const startedAt = new Date(now.getTime() - MS_PER_SECOND);

    expect(classifyPollProgress(startedAt, startedAt, now, STALE_AFTER_MS)).toBe('idle');
  });

  it('returns idle when the completed marker is newer than the started marker', () => {
    const now = getUniqueDate();
    const startedAt = new Date(now.getTime() - 2 * MS_PER_SECOND);
    const completedAt = new Date(now.getTime() - MS_PER_SECOND);

    expect(classifyPollProgress(startedAt, completedAt, now, STALE_AFTER_MS)).toBe('idle');
  });

  it('returns in-flight when the completion is missing and the start is fresh', () => {
    const now = getUniqueDate();
    const startedAt = new Date(now.getTime() - MS_PER_SECOND);

    expect(classifyPollProgress(startedAt, undefined, now, STALE_AFTER_MS)).toBe('in-flight');
  });

  it('returns in-flight when the completion predates the start and the start is fresh', () => {
    const now = getUniqueDate();
    const startedAt = new Date(now.getTime() - MS_PER_SECOND);
    const completedAt = new Date(now.getTime() - 2 * MS_PER_SECOND);

    expect(classifyPollProgress(startedAt, completedAt, now, STALE_AFTER_MS)).toBe('in-flight');
  });

  it('returns in-flight just inside the stale boundary', () => {
    const now = getUniqueDate();
    const startedAt = new Date(now.getTime() - STALE_AFTER_MS + 1);

    expect(classifyPollProgress(startedAt, undefined, now, STALE_AFTER_MS)).toBe('in-flight');
  });

  it('returns stale exactly at the stale boundary', () => {
    const now = getUniqueDate();
    const startedAt = new Date(now.getTime() - STALE_AFTER_MS);

    expect(classifyPollProgress(startedAt, undefined, now, STALE_AFTER_MS)).toBe('stale');
  });

  it('returns stale when the start is older than the stale boundary', () => {
    const now = getUniqueDate();
    const startedAt = new Date(now.getTime() - STALE_AFTER_MS - MS_PER_SECOND);

    expect(classifyPollProgress(startedAt, undefined, now, STALE_AFTER_MS)).toBe('stale');
  });
});
