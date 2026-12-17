import { ActivityState, CodeRabbitCommentType, PrState, QueueStatus, Resolution, SourceBadgeKind } from '../domain.js';
import { RabbitMaximizerError } from '../errors/index.js';
import type { ActivitySourceBadge, ActivityStatus, EnrichedQueueItem } from '../types/index.js';

import { isReviewVerdictState } from './isReviewVerdictState.js';

export const deriveActivityStatus = (item: EnrichedQueueItem, now: Date): ActivityStatus => {
  switch (item.status) {
    case QueueStatus.resolved:
      return resolvedStatus(item);
    case QueueStatus.retriggered:
      return retriggeredStatus(item);
    case QueueStatus.pending:
      return pendingStatus(item, now);
    default:
      throw RabbitMaximizerError.forUnexpectedSwitchDefault('queue item status', item.status, 'deriveActivityStatus');
  }
};

const resolvedStatus = (item: EnrichedQueueItem): ActivityStatus => {
  // Merged PR is the terminal outcome even when the item resolved earlier (e.g. stale_comment)
  if (item.prState === PrState.merged) {
    return { state: ActivityState.prMerged, link_url: null, source_badge: null };
  }
  // Legacy items may have a null resolution; guard before the switch.
  if (item.resolution == null) {
    return { state: ActivityState.reviewCompleted, link_url: null, source_badge: null };
  }
  switch (item.resolution) {
    case Resolution.ReviewCompleted:
      return reviewedStatus(item);
    case Resolution.Failed:
      return { state: ActivityState.failed, link_url: null, source_badge: null };
    case Resolution.PrMerged:
      return { state: ActivityState.prMerged, link_url: null, source_badge: null };
    case Resolution.PrClosedWithoutMerge:
      return { state: ActivityState.prClosed, link_url: null, source_badge: null };
    case Resolution.Skipped:
      return { state: ActivityState.skipped, link_url: item.source_comment_url, source_badge: null };
    case Resolution.StaleComment:
      return { state: ActivityState.staleComment, link_url: item.source_comment_url, source_badge: null };
    case Resolution.PermanentlyRefused:
      return { state: ActivityState.permanentlyRefused, link_url: item.source_comment_url, source_badge: null };
    case Resolution.Excluded:
      return { state: ActivityState.excluded, link_url: item.source_comment_url, source_badge: null };
    case Resolution.ManualReview:
      return { state: ActivityState.manualReview, link_url: null, source_badge: null };
    default:
      throw RabbitMaximizerError.forUnexpectedSwitchDefault('resolution', item.resolution, 'resolvedStatus');
  }
};

const reviewedStatus = (item: EnrichedQueueItem): ActivityStatus => {
  const reviewState = item.coderabbitReview?.state;
  const subState = isReviewVerdictState(reviewState) ? reviewState : undefined;
  const linkUrl = item.coderabbitReview?.htmlUrl ?? null;
  return {
    state: ActivityState.reviewCompleted,
    link_url: linkUrl,
    ...(subState !== undefined ? { sub_state: subState } : {}),
    source_badge: null,
  };
};

const retriggeredStatus = (item: EnrichedQueueItem): ActivityStatus => {
  const state = item.lastCoderabbitAcknowledgedAt ? ActivityState.reviewInProgress : ActivityState.awaitingReview;
  return {
    state,
    link_url: item.source_comment_url ?? item.retrigger_comment_url ?? null,
    source_badge: buildActiveSourceBadge(item),
  };
};

const pendingStatus = (item: EnrichedQueueItem, now: Date): ActivityStatus => {
  const badge = buildActiveSourceBadge(item);
  const cooldown = item.cooldown_until;
  const sourceBadge = cooldown !== undefined && cooldown.getTime() > now.getTime() ? { ...badge, cooldown_until: cooldown.toISOString() } : badge;
  return { state: ActivityState.pending, link_url: item.source_comment_url ?? null, source_badge: sourceBadge };
};

const buildActiveSourceBadge = (item: EnrichedQueueItem): ActivitySourceBadge => ({ kind: deriveSourceBadgeKind(item) });

const deriveSourceBadgeKind = (item: EnrichedQueueItem): SourceBadgeKind => {
  const synthetic = item.source_comment_id < 0;
  const commentType = item.sourceCommentType;
  if (commentType === undefined) {
    return synthetic ? SourceBadgeKind.headDrift : SourceBadgeKind.commentGone;
  }
  if (synthetic) {
    return SourceBadgeKind.commentGone;
  }
  switch (commentType) {
    case CodeRabbitCommentType.review_limited:
      return SourceBadgeKind.rateLimit;
    case CodeRabbitCommentType.review_skipped:
      return SourceBadgeKind.skip;
    case CodeRabbitCommentType.review_refused:
      return SourceBadgeKind.refused;
    case CodeRabbitCommentType.review_approved:
    case CodeRabbitCommentType.review_changes_suggested:
    case CodeRabbitCommentType.unknown:
      return SourceBadgeKind.unknown;
    default:
      throw RabbitMaximizerError.forUnexpectedSwitchDefault('source comment type', commentType, 'deriveSourceBadgeKind');
  }
};
