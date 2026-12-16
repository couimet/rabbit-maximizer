import type { BootPhase } from '../../src/services.js';

import { jest } from '@jest/globals';

export const createMockBootPhase = (overrides?: Partial<jest.Mocked<BootPhase>>): jest.Mocked<BootPhase> =>
  ({
    scanFailed: jest.fn<any>(),
    scanSettled: jest.fn<any>(),
    snapshot: jest.fn<any>(),
    ...overrides,
  }) as unknown as jest.Mocked<BootPhase>;
