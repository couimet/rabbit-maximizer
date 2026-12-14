import { StartupPhase } from '../../src/domain.js';

import { describe, expect, it } from '@jest/globals';

describe('StartupPhase', () => {
  it('has the correct values', () => {
    expect(StartupPhase).toStrictEqual({
      failed: 'failed',
      ready: 'ready',
      starting: 'starting',
    });
  });
});
