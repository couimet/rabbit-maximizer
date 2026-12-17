import { formatRemainingWait } from '../../src/utils/index.js';

import { beforeEach, describe, expect, it, jest } from '@jest/globals';

describe('formatRemainingWait', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-07-04T12:00:00.000Z'));
  });

  it('returns null for a past timestamp', () => {
    expect(formatRemainingWait('2026-07-04T11:00:00.000Z')).toBeNull();
  });

  it('returns null for the current timestamp', () => {
    expect(formatRemainingWait('2026-07-04T12:00:00.000Z')).toBeNull();
  });

  it('returns minutes for less than an hour', () => {
    expect(formatRemainingWait('2026-07-04T12:07:00.000Z')).toBe('7m');
  });

  it('returns whole hours when minutes are zero', () => {
    expect(formatRemainingWait('2026-07-04T16:00:00.000Z')).toBe('4h');
  });

  it('returns hours and minutes when both are present', () => {
    expect(formatRemainingWait('2026-07-04T16:13:00.000Z')).toBe('4h 13m');
  });

  it('returns days and hours for more than a day', () => {
    expect(formatRemainingWait('2026-07-05T20:00:00.000Z')).toBe('1d 8h');
  });
});
