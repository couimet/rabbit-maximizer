import { formatElapsed } from '../../dashboard/src/index.js';

import { describe, expect, it } from '@jest/globals';

const SECOND_MS = 1_000;
const MINUTE_MS = 60 * SECOND_MS;
const HOUR_MS = 60 * MINUTE_MS;
const HALF_SECOND_MS = 500;

const elapsedSince = (elapsedMs: number): string => new Date(Date.now() - elapsedMs).toISOString();

describe('formatElapsed', () => {
  it('returns null when the heartbeat is missing', () => {
    expect(formatElapsed(null)).toBeNull();
  });

  it('renders one second in the singular', () => {
    expect(formatElapsed(elapsedSince(SECOND_MS + HALF_SECOND_MS))).toBe('1 second');
  });

  it('renders several seconds in the plural', () => {
    expect(formatElapsed(elapsedSince(2 * SECOND_MS))).toBe('2 seconds');
  });

  it('renders one minute in the singular', () => {
    expect(formatElapsed(elapsedSince(MINUTE_MS + HALF_SECOND_MS))).toBe('1 minute');
  });

  it('renders several minutes in the plural', () => {
    expect(formatElapsed(elapsedSince(2 * MINUTE_MS))).toBe('2 minutes');
  });

  it('renders one hour in the singular', () => {
    expect(formatElapsed(elapsedSince(HOUR_MS + HALF_SECOND_MS))).toBe('1 hour');
  });

  it('renders several hours in the plural', () => {
    expect(formatElapsed(elapsedSince(2 * HOUR_MS))).toBe('2 hours');
  });
});
