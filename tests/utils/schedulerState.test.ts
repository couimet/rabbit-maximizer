import { classifySchedulerState } from '../../src/utils/index.js';

import { describe, expect, it } from '@jest/globals';

const STALE_AFTER_MS = 40_000;
const NOW = new Date('2026-01-01T00:00:00.000Z');

describe('classifySchedulerState', () => {
  it('returns warming when no heartbeat exists', () => {
    expect(classifySchedulerState(undefined, NOW, STALE_AFTER_MS)).toBe('warming');
  });

  it('returns live while the heartbeat is inside the stale threshold', () => {
    const lastTickAt = new Date(NOW.getTime() - STALE_AFTER_MS + 1);

    expect(classifySchedulerState(lastTickAt, NOW, STALE_AFTER_MS)).toBe('live');
  });

  it('returns live when the heartbeat sits exactly on the stale threshold', () => {
    const lastTickAt = new Date(NOW.getTime() - STALE_AFTER_MS);

    expect(classifySchedulerState(lastTickAt, NOW, STALE_AFTER_MS)).toBe('live');
  });

  it('returns stale when the heartbeat is older than the stale threshold', () => {
    const lastTickAt = new Date(NOW.getTime() - STALE_AFTER_MS - 1);

    expect(classifySchedulerState(lastTickAt, NOW, STALE_AFTER_MS)).toBe('stale');
  });
});
