import type { ProbeFactory } from '../../src/probes/index.js';

import {
  createMockDetectedProbe,
  createMockDirectCommentCheckProbe,
  createMockEnqueueProbe,
  createMockExclusionSweeperProbe,
  createMockHeadDriftProbe,
  createMockMarkQueueItemReviewedProbe,
  createMockPrScannerProbe,
  createMockPrunerProbe,
  createMockRefusalSweeperProbe,
  createMockReviewDetectorProbe,
  createMockReviewRetriggerProbe,
  createMockSchedulerProbe,
  createMockStaleCommentSweeperProbe,
} from './createMockProbes.js';

import { jest } from '@jest/globals';

export const createMockProbeFactory = (overrides?: Partial<Record<keyof ProbeFactory, jest.Mock>>): jest.Mocked<ProbeFactory> =>
  ({
    createDetectedProbe: jest.fn(() => createMockDetectedProbe()),
    createDirectCommentCheckProbe: jest.fn(() => createMockDirectCommentCheckProbe()),
    createMarkQueueItemReviewedProbe: jest.fn(() => createMockMarkQueueItemReviewedProbe()),
    createEnqueueProbe: jest.fn(() => createMockEnqueueProbe()),
    createExclusionSweeperProbe: jest.fn(() => createMockExclusionSweeperProbe()),
    createSchedulerProbe: jest.fn(() => createMockSchedulerProbe()),
    createPrScannerProbe: jest.fn(() => createMockPrScannerProbe()),
    createPrunerProbe: jest.fn(() => createMockPrunerProbe()),
    createRefusalSweeperProbe: jest.fn(() => createMockRefusalSweeperProbe()),
    createReviewDetectorProbe: jest.fn(() => createMockReviewDetectorProbe()),
    createReviewRetriggerProbe: jest.fn(() => createMockReviewRetriggerProbe()),
    createHeadDriftProbe: jest.fn(() => createMockHeadDriftProbe()),
    createStaleCommentSweeperProbe: jest.fn(() => createMockStaleCommentSweeperProbe()),
    ...overrides,
  }) as unknown as jest.Mocked<ProbeFactory>;
