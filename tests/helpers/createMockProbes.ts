import { jest } from '@jest/globals';

export interface MockPrScannerProbe {
  scanStarted: jest.Mock<any>;
  skipped: jest.Mock<any>;
  skippedRateLimit: jest.Mock<any>;
  discovered: jest.Mock<any>;
  detectedClosures: jest.Mock<any>;
  caughtError: jest.Mock<any>;
  failed: jest.Mock<any>;
  failedToPersistScanStartedAt: jest.Mock<any>;
  failedToPersistScanCompletedAt: jest.Mock<any>;
  completed: jest.Mock<any>;
}
export const createMockPrScannerProbe = (): MockPrScannerProbe => ({
  scanStarted: jest.fn<any>(),
  skipped: jest.fn<any>(),
  skippedRateLimit: jest.fn<any>(),
  discovered: jest.fn<any>(),
  detectedClosures: jest.fn<any>(),
  caughtError: jest.fn<any>(),
  failed: jest.fn<any>(),
  failedToPersistScanStartedAt: jest.fn<any>(),
  failedToPersistScanCompletedAt: jest.fn<any>(),
  completed: jest.fn<any>(),
});

export interface MockPrunerProbe {
  withItem: jest.Mock<any>;
  noItemsToPrune: jest.Mock<any>;
  skippedRateLimit: jest.Mock<any>;
  prMerged: jest.Mock<any>;
  prClosedWithoutMerge: jest.Mock<any>;
  caughtError: jest.Mock<any>;
}
export const createMockPrunerProbe = (): MockPrunerProbe => ({
  withItem: jest.fn<any>(),
  noItemsToPrune: jest.fn<any>(),
  skippedRateLimit: jest.fn<any>(),
  prMerged: jest.fn<any>().mockResolvedValue(undefined),
  prClosedWithoutMerge: jest.fn<any>().mockResolvedValue(undefined),
  caughtError: jest.fn<any>(),
});

export interface MockDetectedProbe {
  detected: jest.Mock<() => Promise<void>>;
  enqueued: jest.Mock<() => Promise<unknown>>;
  prMerged: jest.Mock<() => Promise<unknown>>;
  prClosedWithoutMerge: jest.Mock<() => Promise<unknown>>;
  prNotRegistered: jest.Mock<() => Promise<unknown>>;
  alreadyQueued: jest.Mock;
  skipped: jest.Mock<() => Promise<unknown>>;
  refused: jest.Mock<() => Promise<unknown>>;
  excluded: jest.Mock<() => Promise<unknown>>;
  alreadyExcluded: jest.Mock;
  refusalHeld: jest.Mock;
  alreadySkipped: jest.Mock;
  alreadyReviewed: jest.Mock<any>;
  headAlreadyReviewed: jest.Mock<any>;
  verdictResolved: jest.Mock<() => Promise<unknown>>;
}
export const createMockDetectedProbe = (): MockDetectedProbe => ({
  detected: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
  enqueued: jest.fn<() => Promise<unknown>>().mockResolvedValue({}),
  prMerged: jest.fn<() => Promise<unknown>>().mockResolvedValue({}),
  prClosedWithoutMerge: jest.fn<() => Promise<unknown>>().mockResolvedValue({}),
  prNotRegistered: jest.fn<() => Promise<unknown>>().mockResolvedValue({}),
  alreadyQueued: jest.fn(),
  skipped: jest.fn<() => Promise<unknown>>().mockResolvedValue({}),
  refused: jest.fn<() => Promise<unknown>>().mockResolvedValue({}),
  excluded: jest.fn<() => Promise<unknown>>().mockResolvedValue({}),
  alreadyExcluded: jest.fn(),
  refusalHeld: jest.fn(),
  alreadySkipped: jest.fn(),
  alreadyReviewed: jest.fn(),
  headAlreadyReviewed: jest.fn(),
  verdictResolved: jest.fn<() => Promise<unknown>>().mockResolvedValue({}),
});

export interface MockReviewDetectorProbe {
  withItem: jest.Mock<any>;
  noRetriggeredItemFound: jest.Mock<any>;
  noCompletedReviewFound: jest.Mock<any>;
  reviewed: jest.Mock<any>;
  reviewedViaFallback: jest.Mock<any>;
  refused: jest.Mock<any>;
  skippedResolved: jest.Mock<any>;
  skippedRateLimit: jest.Mock<any>;
  prClosedResolved: jest.Mock<any>;
  resolutionLostRace: jest.Mock<any>;
  runAdopted: jest.Mock<any>;
  runAdoptionLostRace: jest.Mock<any>;
  staleRetriggeredReopened: jest.Mock<any>;
  caughtError: jest.Mock<any>;
  editDetectionFailed: jest.Mock<any>;
}
export const createMockReviewDetectorProbe = (): MockReviewDetectorProbe => ({
  withItem: jest.fn<any>(),
  noRetriggeredItemFound: jest.fn<any>(),
  noCompletedReviewFound: jest.fn<any>(),
  reviewed: jest.fn<any>(),
  reviewedViaFallback: jest.fn<any>(),
  refused: jest.fn<any>().mockResolvedValue(undefined),
  skippedResolved: jest.fn<any>(),
  skippedRateLimit: jest.fn<any>(),
  prClosedResolved: jest.fn<any>(),
  resolutionLostRace: jest.fn<any>(),
  runAdopted: jest.fn<any>(),
  runAdoptionLostRace: jest.fn<any>(),
  staleRetriggeredReopened: jest.fn<any>(),
  caughtError: jest.fn<any>(),
  editDetectionFailed: jest.fn<any>(),
});

export interface MockEnqueueProbe {
  enqueued: jest.Mock<any>;
  recentlyRetriggered: jest.Mock<any>;
  recentlyResolved: jest.Mock<any>;
  alreadyQueued: jest.Mock<any>;
  retriggeredReplaced: jest.Mock<any>;
  staleRetriggeredReopened: jest.Mock<any>;
  resolvedReEnqueued: jest.Mock<any>;
  resolvedNotEdited: jest.Mock<any>;
}
export const createMockEnqueueProbe = (): MockEnqueueProbe => ({
  enqueued: jest.fn<any>(),
  recentlyRetriggered: jest.fn<any>(),
  recentlyResolved: jest.fn<any>(),
  alreadyQueued: jest.fn<any>(),
  retriggeredReplaced: jest.fn<any>(),
  staleRetriggeredReopened: jest.fn<any>(),
  resolvedReEnqueued: jest.fn<any>(),
  resolvedNotEdited: jest.fn<any>(),
});

export interface MockDirectCommentCheckProbe {
  withComment: jest.Mock<any>;
  clearComment: jest.Mock<any>;
  truncated: jest.Mock<any>;
  skippedUnclassified: jest.Mock<any>;
  skippedOwnRetrigger: jest.Mock<any>;
  walkthroughRecorded: jest.Mock<any>;
  skippedAlreadySeen: jest.Mock<any>;
  prCheckFailed: jest.Mock<any>;
  skippedRateLimit: jest.Mock<any>;
  found: jest.Mock<any>;
  runIdFirstSeen: jest.Mock<any>;
  runIdChanged: jest.Mock<any>;
  runIdCleared: jest.Mock<any>;
}
export const createMockDirectCommentCheckProbe = (): MockDirectCommentCheckProbe => ({
  withComment: jest.fn<any>(),
  clearComment: jest.fn<any>(),
  truncated: jest.fn<any>(),
  skippedUnclassified: jest.fn<any>(),
  skippedOwnRetrigger: jest.fn<any>(),
  walkthroughRecorded: jest.fn<any>(),
  skippedAlreadySeen: jest.fn<any>(),
  prCheckFailed: jest.fn<any>(),
  skippedRateLimit: jest.fn<any>(),
  found: jest.fn<any>(),
  runIdFirstSeen: jest.fn<any>().mockResolvedValue(undefined),
  runIdChanged: jest.fn<any>().mockResolvedValue(undefined),
  runIdCleared: jest.fn<any>().mockResolvedValue(undefined),
});

export interface MockSchedulerProbe {
  pruningCompleted: jest.Mock<any>;
  schedulerPaused: jest.Mock<any>;
  tickSkippedAwaitingAcknowledgement: jest.Mock<any>;
  tickSkippedCooldown: jest.Mock<any>;
  tickSkippedRateLimit: jest.Mock<any>;
  tickSkippedScanInFlight: jest.Mock<any>;
  tickProceedingPastStaleScan: jest.Mock<any>;
  retriggerSkipped: jest.Mock<any>;
  headAlreadyReviewed: jest.Mock<any>;
  noItemsDue: jest.Mock<any>;
  scanBudgetExhausted: jest.Mock<any>;
  staleRetriggeredResolved: jest.Mock<any>;
  tickFailed: jest.Mock<any>;
  rescheduled: jest.Mock<any>;
  skipped: jest.Mock<any>;
  withItem: jest.Mock<any>;
  retriggered: jest.Mock<any>;
  prDeleted: jest.Mock<any>;
  maxRetriggersExceeded: jest.Mock<any>;
  backedOff: jest.Mock<any>;
  triggerFailed: jest.Mock<any>;
  prClosedDuringScan: jest.Mock<any>;
}
export const createMockSchedulerProbe = (): MockSchedulerProbe => ({
  staleRetriggeredResolved: jest.fn<any>(),
  pruningCompleted: jest.fn<any>(),
  schedulerPaused: jest.fn<any>(),
  tickSkippedAwaitingAcknowledgement: jest.fn<any>(),
  tickSkippedCooldown: jest.fn<any>(),
  tickSkippedRateLimit: jest.fn<any>(),
  tickSkippedScanInFlight: jest.fn<any>(),
  tickProceedingPastStaleScan: jest.fn<any>(),
  retriggerSkipped: jest.fn<any>(),
  headAlreadyReviewed: jest.fn<any>(),
  noItemsDue: jest.fn<any>(),
  scanBudgetExhausted: jest.fn<any>(),
  tickFailed: jest.fn<any>(),
  rescheduled: jest.fn<any>(),
  skipped: jest.fn<any>(),
  withItem: jest.fn<any>(),
  retriggered: jest.fn<any>(),
  prDeleted: jest.fn<any>(),
  maxRetriggersExceeded: jest.fn<any>(),
  backedOff: jest.fn<any>(),
  triggerFailed: jest.fn<any>(),
  prClosedDuringScan: jest.fn<any>(),
});

export interface MockReviewRetriggerProbe {
  rateLimitBlocked: jest.Mock<any>;
  staleCommentSkipped: jest.Mock<any>;
  staleCommentReplacementDeleted: jest.Mock<any>;
  staleCommentRescheduled: jest.Mock<any>;
  headAlreadyReviewed: jest.Mock<any>;
  reviewRetriggered: jest.Mock<any>;
}
export const createMockReviewRetriggerProbe = (): MockReviewRetriggerProbe => ({
  rateLimitBlocked: jest.fn<any>(),
  staleCommentSkipped: jest.fn<any>(),
  staleCommentReplacementDeleted: jest.fn<any>(),
  staleCommentRescheduled: jest.fn<any>(),
  headAlreadyReviewed: jest.fn<any>(),
  reviewRetriggered: jest.fn<any>(),
});

export interface MockMarkQueueItemReviewedProbe {
  queueItemNotFound: jest.Mock<any>;
  queueItemMarkedReviewed: jest.Mock<any>;
}
export const createMockMarkQueueItemReviewedProbe = (): MockMarkQueueItemReviewedProbe => ({
  queueItemNotFound: jest.fn<any>(),
  queueItemMarkedReviewed: jest.fn<any>(),
});

export interface MockRefusalSweeperProbe {
  sweepStarted: jest.Mock<any>;
  itemFailed: jest.Mock<any>;
  completed: jest.Mock<any>;
}
export const createMockRefusalSweeperProbe = (): MockRefusalSweeperProbe => ({
  sweepStarted: jest.fn<any>(),
  itemFailed: jest.fn<any>(),
  completed: jest.fn<any>(),
});

export interface MockExclusionSweeperProbe {
  sweepStarted: jest.Mock<any>;
  excluded: jest.Mock<any>;
  itemFailed: jest.Mock<any>;
  completed: jest.Mock<any>;
}
export const createMockExclusionSweeperProbe = (): MockExclusionSweeperProbe => ({
  sweepStarted: jest.fn<any>(),
  excluded: jest.fn<any>(),
  itemFailed: jest.fn<any>(),
  completed: jest.fn<any>(),
});

export interface MockStaleCommentSweeperProbe {
  sweepStarted: jest.Mock<any>;
  itemFailed: jest.Mock<any>;
  completed: jest.Mock<any>;
}
export const createMockStaleCommentSweeperProbe = (): MockStaleCommentSweeperProbe => ({
  sweepStarted: jest.fn<any>(),
  itemFailed: jest.fn<any>(),
  completed: jest.fn<any>(),
});

export interface MockHeadDriftProbe {
  withCandidate: jest.Mock<any>;
  noDriftFound: jest.Mock<any>;
  excluded: jest.Mock<any>;
  headAlreadyReviewed: jest.Mock<any>;
  headDriftFound: jest.Mock<any>;
  prTerminal: jest.Mock<any>;
  recovered: jest.Mock<any>;
}
export const createMockHeadDriftProbe = (): MockHeadDriftProbe => ({
  withCandidate: jest.fn<any>(),
  noDriftFound: jest.fn<any>(),
  excluded: jest.fn<any>(),
  headAlreadyReviewed: jest.fn<any>(),
  headDriftFound: jest.fn<any>(),
  prTerminal: jest.fn<any>(),
  recovered: jest.fn<any>().mockResolvedValue(undefined),
});
