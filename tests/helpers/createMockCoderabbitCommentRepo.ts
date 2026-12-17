import type { CoderabbitCommentRepository } from '../../src/db/index.js';

import { jest } from '@jest/globals';

export const createMockCoderabbitCommentRepo = (overrides?: Partial<jest.Mocked<CoderabbitCommentRepository>>): jest.Mocked<CoderabbitCommentRepository> =>
  ({
    upsert: jest.fn<any>(),
    deactivate: jest.fn<any>(),
    findByPr: jest.fn<any>(),
    findByCommentId: jest.fn<any>(),
    findByType: jest.fn<any>(),
    findCompletedReview: jest.fn<any>(),
    findTypesByCommentIds: jest.fn<any>().mockResolvedValue(new Map()),
    ...overrides,
  }) as unknown as jest.Mocked<CoderabbitCommentRepository>;
