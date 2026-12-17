import { CodeRabbitCommentType, PrState, QueueStatus, Resolution } from '../../src/domain.js';
import type { EnrichedQueueItem } from '../../src/types/index.js';
import { deriveActivityStatus } from '../../src/utils/index.js';
import { generateEnrichedQueueItemData, generateReviewRef } from '../helpers/index.js';

import { getUniqueDate, getUniqueInt } from '@couimet/dynamic-testing';
import { beforeEach, describe, expect, it } from '@jest/globals';

const ONE_HOUR_MS = 60 * 60 * 1000;

const makeItem = (overrides: Partial<EnrichedQueueItem>): EnrichedQueueItem =>
  generateEnrichedQueueItemData({
    prState: PrState.open,
    lastCoderabbitAcknowledgedAt: undefined,
    sourceCommentType: undefined,
    cooldown_until: undefined,
    ...overrides,
  });

describe('deriveActivityStatus', () => {
  let now: Date;
  let retriggerCommentUrl: string;
  let reviewUrl: string;
  let sourceCommentUrl: string;
  let acknowledgedAt: Date;
  let future: Date;
  let past: Date;

  beforeEach(() => {
    now = getUniqueDate();
    future = new Date(now.getTime() + ONE_HOUR_MS);
    past = new Date(now.getTime() - ONE_HOUR_MS);
    retriggerCommentUrl = generateReviewRef().commentUrl;
    reviewUrl = generateReviewRef().commentUrl;
    sourceCommentUrl = generateReviewRef().commentUrl;
    acknowledgedAt = getUniqueDate();
  });

  describe('resolved status', () => {
    describe('review_completed resolution', () => {
      it('returns completed analysis with approved sub_state when review state is approved', () => {
        const item = makeItem({
          status: QueueStatus.resolved,
          resolution: Resolution.ReviewCompleted,
          coderabbitReview: { htmlUrl: reviewUrl, state: CodeRabbitCommentType.review_approved },
        });

        const result = deriveActivityStatus(item, now);

        expect(result).toStrictEqual({
          state: 'review_completed',
          link_url: reviewUrl,
          sub_state: 'review_approved',
          source_badge: null,
        });
      });

      it('returns completed analysis with changes_suggested sub_state when review state is review_changes_suggested', () => {
        const item = makeItem({
          status: QueueStatus.resolved,
          resolution: Resolution.ReviewCompleted,
          coderabbitReview: { htmlUrl: reviewUrl, state: CodeRabbitCommentType.review_changes_suggested },
        });

        const result = deriveActivityStatus(item, now);

        expect(result).toStrictEqual({
          state: 'review_completed',
          link_url: reviewUrl,
          sub_state: 'review_changes_suggested',
          source_badge: null,
        });
      });

      it('returns completed analysis without sub_state and null link when no review is recorded', () => {
        const item = makeItem({ status: QueueStatus.resolved, resolution: Resolution.ReviewCompleted });

        const result = deriveActivityStatus(item, now);

        expect(result).toStrictEqual({
          state: 'review_completed',
          link_url: null,
          source_badge: null,
        });
      });
    });

    it('returns failed state with null link for failed resolution', () => {
      const item = makeItem({ status: QueueStatus.resolved, resolution: Resolution.Failed });

      const result = deriveActivityStatus(item, now);

      expect(result).toStrictEqual({ state: 'failed', link_url: null, source_badge: null });
    });

    it('returns pr_merged state with null link for pr_merged resolution', () => {
      const item = makeItem({ status: QueueStatus.resolved, resolution: Resolution.PrMerged });

      const result = deriveActivityStatus(item, now);

      expect(result).toStrictEqual({ state: 'pr_merged', link_url: null, source_badge: null });
    });

    it('returns pr_closed state with null link for pr_closed_without_merge resolution', () => {
      const item = makeItem({ status: QueueStatus.resolved, resolution: Resolution.PrClosedWithoutMerge });

      const result = deriveActivityStatus(item, now);

      expect(result).toStrictEqual({ state: 'pr_closed', link_url: null, source_badge: null });
    });

    it('returns skipped state with source comment URL for skipped resolution', () => {
      const item = makeItem({ status: QueueStatus.resolved, resolution: Resolution.Skipped, source_comment_url: sourceCommentUrl });

      const result = deriveActivityStatus(item, now);

      expect(result).toStrictEqual({ state: 'skipped', link_url: sourceCommentUrl, source_badge: null });
    });

    it('returns stale_comment state with source comment URL for stale_comment resolution', () => {
      const item = makeItem({ status: QueueStatus.resolved, resolution: Resolution.StaleComment, source_comment_url: sourceCommentUrl });

      const result = deriveActivityStatus(item, now);

      expect(result).toStrictEqual({ state: 'stale_comment', link_url: sourceCommentUrl, source_badge: null });
    });

    it('returns permanently_refused state with source comment URL for permanently_refused resolution', () => {
      const item = makeItem({ status: QueueStatus.resolved, resolution: Resolution.PermanentlyRefused, source_comment_url: sourceCommentUrl });

      const result = deriveActivityStatus(item, now);

      expect(result).toStrictEqual({ state: 'permanently_refused', link_url: sourceCommentUrl, source_badge: null });
    });

    it('returns excluded state with source comment URL for excluded resolution', () => {
      const item = makeItem({ status: QueueStatus.resolved, resolution: Resolution.Excluded, source_comment_url: sourceCommentUrl });

      const result = deriveActivityStatus(item, now);

      expect(result).toStrictEqual({ state: 'excluded', link_url: sourceCommentUrl, source_badge: null });
    });

    it('returns manual_review state with null link for manual_review resolution', () => {
      const item = makeItem({ status: QueueStatus.resolved, resolution: Resolution.ManualReview });

      const result = deriveActivityStatus(item, now);

      expect(result).toStrictEqual({ state: 'manual_review', link_url: null, source_badge: null });
    });

    describe('merge override', () => {
      it('returns pr_merged state when prState is merged and resolution is stale_comment', () => {
        const item = makeItem({ status: QueueStatus.resolved, resolution: Resolution.StaleComment, prState: PrState.merged });

        const result = deriveActivityStatus(item, now);

        expect(result).toStrictEqual({ state: 'pr_merged', link_url: null, source_badge: null });
      });

      it('returns pr_merged state when prState is merged and resolution is review_completed', () => {
        const item = makeItem({ status: QueueStatus.resolved, resolution: Resolution.ReviewCompleted, prState: PrState.merged });

        const result = deriveActivityStatus(item, now);

        expect(result).toStrictEqual({ state: 'pr_merged', link_url: null, source_badge: null });
      });

      it('does not apply the merge override when prState is open', () => {
        const item = makeItem({ status: QueueStatus.resolved, resolution: Resolution.ReviewCompleted, prState: PrState.open });

        const result = deriveActivityStatus(item, now);

        expect(result).toStrictEqual({ state: 'review_completed', link_url: null, source_badge: null });
      });
    });

    it('returns review_completed state with null link when resolution is null (legacy data)', () => {
      const item = makeItem({ status: QueueStatus.resolved, resolution: null as unknown as Resolution });

      const result = deriveActivityStatus(item, now);

      expect(result).toStrictEqual({ state: 'review_completed', link_url: null, source_badge: null });
    });

    it('throws DetailedError for unrecognized resolution', () => {
      const item = makeItem({ status: QueueStatus.resolved, resolution: 'future_resolution' as Resolution });

      expect(() => deriveActivityStatus(item, now)).toThrowDetailedError('UNEXPECTED_SWITCH_VALUE', {
        message: 'Unexpected resolution: "future_resolution"',
        functionName: 'resolvedStatus',
        details: { unexpectedValue: 'future_resolution' },
      });
    });
  });

  describe('retriggered status', () => {
    it('returns awaiting_review state with a real source_comment_url when no acknowledgement exists', () => {
      const item = makeItem({
        status: QueueStatus.retriggered,
        lastCoderabbitAcknowledgedAt: undefined,
        retrigger_comment_url: retriggerCommentUrl,
        source_comment_url: sourceCommentUrl,
        source_comment_id: getUniqueInt(),
        sourceCommentType: CodeRabbitCommentType.review_limited,
      });

      const result = deriveActivityStatus(item, now);

      expect(result).toStrictEqual({
        state: 'awaiting_review',
        link_url: sourceCommentUrl,
        source_badge: { kind: 'rate_limit' },
      });
    });

    it('returns review_in_progress state with a real source_comment_url when an acknowledgement exists', () => {
      const item = makeItem({
        status: QueueStatus.retriggered,
        lastCoderabbitAcknowledgedAt: acknowledgedAt,
        retrigger_comment_url: retriggerCommentUrl,
        source_comment_url: sourceCommentUrl,
        source_comment_id: getUniqueInt(),
        sourceCommentType: CodeRabbitCommentType.review_skipped,
      });

      const result = deriveActivityStatus(item, now);

      expect(result).toStrictEqual({
        state: 'review_in_progress',
        link_url: sourceCommentUrl,
        source_badge: { kind: 'skip' },
      });
    });

    it('falls back to retrigger_comment_url when source_comment_url is absent', () => {
      const item = makeItem({
        status: QueueStatus.retriggered,
        lastCoderabbitAcknowledgedAt: undefined,
        retrigger_comment_url: retriggerCommentUrl,
        source_comment_url: undefined,
        source_comment_id: -getUniqueInt(),
        sourceCommentType: undefined,
      });

      const result = deriveActivityStatus(item, now);

      expect(result).toStrictEqual({ state: 'awaiting_review', link_url: retriggerCommentUrl, source_badge: { kind: 'head_drift' } });
    });

    it('returns null link when both source and retrigger URLs are absent', () => {
      const item = makeItem({
        status: QueueStatus.retriggered,
        lastCoderabbitAcknowledgedAt: acknowledgedAt,
        retrigger_comment_url: undefined,
        source_comment_url: undefined,
        source_comment_id: getUniqueInt(),
        sourceCommentType: CodeRabbitCommentType.review_refused,
      });

      const result = deriveActivityStatus(item, now);

      expect(result).toStrictEqual({ state: 'review_in_progress', link_url: null, source_badge: { kind: 'refused' } });
    });

    it('does not attach cooldown_until to a retriggered row', () => {
      const item = makeItem({
        status: QueueStatus.retriggered,
        cooldown_until: future,
        source_comment_id: getUniqueInt(),
        sourceCommentType: CodeRabbitCommentType.review_limited,
      });

      const result = deriveActivityStatus(item, now);

      expect(result).toStrictEqual({
        state: 'awaiting_review',
        link_url: item.source_comment_url,
        source_badge: { kind: 'rate_limit' },
      });
    });
  });

  describe('pending status', () => {
    it('returns pending state with source comment URL for pending item', () => {
      const item = makeItem({
        status: QueueStatus.pending,
        source_comment_url: sourceCommentUrl,
        source_comment_id: getUniqueInt(),
        sourceCommentType: CodeRabbitCommentType.review_limited,
      });

      const result = deriveActivityStatus(item, now);

      expect(result).toStrictEqual({
        state: 'pending',
        link_url: sourceCommentUrl,
        source_badge: { kind: 'rate_limit' },
      });
    });

    it('returns pending state with null link when source_comment_url is absent', () => {
      const item = makeItem({
        status: QueueStatus.pending,
        source_comment_url: undefined,
        source_comment_id: getUniqueInt(),
        sourceCommentType: CodeRabbitCommentType.review_skipped,
      });

      const result = deriveActivityStatus(item, now);

      expect(result).toStrictEqual({ state: 'pending', link_url: null, source_badge: { kind: 'skip' } });
    });

    it('appends cooldown_until when the pending cooldown is still active', () => {
      const item = makeItem({
        status: QueueStatus.pending,
        cooldown_until: future,
        source_comment_id: getUniqueInt(),
        sourceCommentType: CodeRabbitCommentType.review_limited,
      });

      const result = deriveActivityStatus(item, now);

      expect(result).toStrictEqual({
        state: 'pending',
        link_url: item.source_comment_url,
        source_badge: { kind: 'rate_limit', cooldown_until: future.toISOString() },
      });
    });

    it('omits cooldown_until when the pending cooldown has elapsed', () => {
      const item = makeItem({
        status: QueueStatus.pending,
        cooldown_until: past,
        source_comment_id: getUniqueInt(),
        sourceCommentType: CodeRabbitCommentType.review_limited,
      });

      const result = deriveActivityStatus(item, now);

      expect(result).toStrictEqual({
        state: 'pending',
        link_url: item.source_comment_url,
        source_badge: { kind: 'rate_limit' },
      });
    });
  });

  describe('source badge mapping', () => {
    it('maps review_refused to refused', () => {
      const item = makeItem({
        status: QueueStatus.pending,
        source_comment_id: getUniqueInt(),
        sourceCommentType: CodeRabbitCommentType.review_refused,
      });

      expect(deriveActivityStatus(item, now).source_badge).toStrictEqual({ kind: 'refused' });
    });

    it.each([CodeRabbitCommentType.review_approved, CodeRabbitCommentType.review_changes_suggested, CodeRabbitCommentType.unknown])(
      'maps %s to unknown',
      (commentType) => {
        const item = makeItem({
          status: QueueStatus.pending,
          source_comment_id: getUniqueInt(),
          sourceCommentType: commentType,
        });

        expect(deriveActivityStatus(item, now).source_badge).toStrictEqual({ kind: 'unknown' });
      },
    );

    it('maps a positive id with no comment row to comment gone', () => {
      const item = makeItem({
        status: QueueStatus.pending,
        source_comment_id: getUniqueInt(),
        sourceCommentType: undefined,
      });

      expect(deriveActivityStatus(item, now).source_badge).toStrictEqual({ kind: 'comment_gone' });
    });

    it('maps a negative id with no comment row to head drift', () => {
      const item = makeItem({
        status: QueueStatus.pending,
        source_comment_id: -getUniqueInt(),
        sourceCommentType: undefined,
      });

      expect(deriveActivityStatus(item, now).source_badge).toStrictEqual({ kind: 'head_drift' });
    });

    it('maps a negative id with a comment row to comment gone', () => {
      const item = makeItem({
        status: QueueStatus.pending,
        source_comment_id: -getUniqueInt(),
        sourceCommentType: CodeRabbitCommentType.review_limited,
      });

      expect(deriveActivityStatus(item, now).source_badge).toStrictEqual({ kind: 'comment_gone' });
    });

    it('throws DetailedError for an unrecognized source comment type', () => {
      const item = makeItem({
        status: QueueStatus.pending,
        source_comment_id: getUniqueInt(),
        sourceCommentType: 'future_type' as CodeRabbitCommentType,
      });

      expect(() => deriveActivityStatus(item, now)).toThrowDetailedError('UNEXPECTED_SWITCH_VALUE', {
        message: 'Unexpected source comment type: "future_type"',
        functionName: 'deriveSourceBadgeKind',
        details: { unexpectedValue: 'future_type' },
      });
    });
  });

  describe('unexpected status', () => {
    it('throws DetailedError for unrecognized status', () => {
      const item = makeItem({ status: 'unexpected_value' as QueueStatus });

      expect(() => deriveActivityStatus(item, now)).toThrowDetailedError('UNEXPECTED_SWITCH_VALUE', {
        message: 'Unexpected queue item status: "unexpected_value"',
        functionName: 'deriveActivityStatus',
        details: { unexpectedValue: 'unexpected_value' },
      });
    });
  });
});
