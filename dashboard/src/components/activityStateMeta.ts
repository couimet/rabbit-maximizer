import { ActivityState, SourceBadgeKind } from '../../../src/domain.js';

export const STATE_LABEL: Record<ActivityState, string> = {
  [ActivityState.reviewCompleted]: 'CodeRabbit: completed analysis',
  [ActivityState.manualReview]: 'Manual review',
  [ActivityState.failed]: 'Failed',
  [ActivityState.prMerged]: 'PR merged',
  [ActivityState.prClosed]: 'Closed',
  [ActivityState.skipped]: 'Skipped',
  [ActivityState.reviewInProgress]: 'CodeRabbit: review in progress',
  [ActivityState.awaitingReview]: 'Awaiting CodeRabbit review',
  [ActivityState.staleComment]: 'Stale comment',
  [ActivityState.permanentlyRefused]: 'CodeRabbit refused permanently',
  [ActivityState.excluded]: 'Excluded by ignore rule',
  [ActivityState.pending]: 'Queued',
  [ActivityState.unknown]: 'Unknown',
};

type StatusPillClass = 'reviewed' | 'failed' | 'merged' | 'closed' | 'skipped' | 'retriggered' | 'pending' | 'stale' | 'excluded' | 'unknown';

export const STATE_CLASS: Record<ActivityState, StatusPillClass> = {
  [ActivityState.reviewCompleted]: 'reviewed',
  [ActivityState.manualReview]: 'reviewed',
  [ActivityState.failed]: 'failed',
  [ActivityState.prMerged]: 'merged',
  [ActivityState.prClosed]: 'closed',
  [ActivityState.skipped]: 'skipped',
  [ActivityState.reviewInProgress]: 'retriggered',
  [ActivityState.awaitingReview]: 'retriggered',
  [ActivityState.staleComment]: 'stale',
  [ActivityState.permanentlyRefused]: 'failed',
  [ActivityState.excluded]: 'excluded',
  [ActivityState.pending]: 'pending',
  [ActivityState.unknown]: 'unknown',
};

export const SOURCE_BADGE_LABEL: Record<SourceBadgeKind, string> = {
  [SourceBadgeKind.rateLimit]: 'rate limit',
  [SourceBadgeKind.skip]: 'skip',
  [SourceBadgeKind.refused]: 'refused',
  [SourceBadgeKind.headDrift]: 'head drift',
  [SourceBadgeKind.commentGone]: 'comment gone',
  [SourceBadgeKind.unknown]: 'unknown',
};
