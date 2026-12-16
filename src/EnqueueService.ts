import type { CoderabbitCommentRepository, PullRequestRepository, QueueRepository, UpsertCommentData } from './db/index.js';
import { type CoderabbitCommentClassifier, parseWaitSeconds } from './github/index.js';
import type { ProbeFactory } from './probes/index.js';
import { type CreateResolvedQueueItemData, type DetectedComment, type IgnoreRuleMatch, type OnDetectedCallback } from './types/index.js';
import { extractCoderabbitRunId, isReviewVerdictState, MS_PER_SECOND } from './utils/index.js';
import { config } from './config.js';
import { CodeRabbitCommentType, Resolution } from './domain.js';
import type { IgnoreRules } from './IgnoreRules.js';
import { TYPES } from './server-domain.js';

import { type PrismaClient } from '@prisma/client';
import { inject, injectable } from 'inversify';

@injectable()
export class EnqueueService {
  /* c8 ignore start — decorator emit branches */
  constructor(
    @inject(TYPES.QueueRepository)
    private readonly queue: QueueRepository,
    @inject(TYPES.PullRequestRepository)
    private readonly pullRequests: PullRequestRepository,
    @inject(TYPES.PrismaClient)
    private readonly prisma: PrismaClient,
    @inject(TYPES.ProbeFactory)
    private readonly probes: ProbeFactory,
    @inject(TYPES.CoderabbitCommentRepository)
    private readonly coderabbitComments: CoderabbitCommentRepository,
    @inject(TYPES.CoderabbitCommentClassifier)
    private readonly classifier: CoderabbitCommentClassifier,
    @inject(TYPES.IgnoreRules)
    private readonly ignoreRules: IgnoreRules,
  ) {}
  /* c8 ignore stop */

  private async findIgnoreMatch(pullRequestId: number, prTitle: string): Promise<IgnoreRuleMatch | undefined> {
    if (!this.ignoreRules.hasRules()) {
      return undefined;
    }
    const target = await this.pullRequests.findIgnoreRuleTarget(pullRequestId);
    return target === null ? undefined : this.ignoreRules.match({ authorLogin: target.authorLogin, title: prTitle });
  }

  private resolvedItemData(
    comment: DetectedComment,
    pullRequestId: number,
    coderabbitRunId: string | undefined,
    resolution: Resolution,
  ): CreateResolvedQueueItemData {
    return {
      repo: comment.repoFullName,
      pr: comment.prNumber,
      prTitle: comment.prTitle,
      sourceCommentUrl: comment.url,
      sourceCommentId: comment.commentId,
      pullRequestId,
      coderabbitRunId,
      resolution,
    };
  }

  readonly handle: OnDetectedCallback = async (comment, pullRequestId) => {
    const coderabbitRunId = extractCoderabbitRunId(comment.body);
    // Title rules match the detected title and author rules match the current row, so
    // a retitle or a removed rule ends the match with no second write.
    const ignoreMatch = await this.findIgnoreMatch(pullRequestId, comment.prTitle);

    const probe = this.probes.createDetectedProbe({
      repo_full_name: comment.repoFullName,
      pr_number: comment.prNumber,
      source_ts: new Date(comment.createdAt),
      source_comment_url: comment.url,
      coderabbit_run_id: coderabbitRunId,
      detectedVia: comment.detectedVia,
    });
    await probe.detected();

    const { classification, matchedPhrase, matchedOffset } = this.classifier.classify(comment.body);
    const commentData: UpsertCommentData = {
      comment_id: comment.commentId,
      pull_request_id: pullRequestId,
      url: comment.url,
      comment_type: classification,
      body: comment.body,
      matched_phrase: matchedPhrase,
      matched_offset: matchedOffset,
      gh_created_at: new Date(comment.createdAt),
      gh_updated_at: new Date(comment.updatedAt),
      coderabbit_run_id: coderabbitRunId ?? null,
    };

    // A completed review only dismisses comments from runs it already saw. CodeRabbit
    // edits its comment in place per push, so an edit newer than the recorded verdict
    // is a new run and must flow through the normal branches.
    const existingReview = await this.coderabbitComments.findCompletedReview(pullRequestId);
    if (existingReview && new Date(comment.updatedAt) <= existingReview.gh_updated_at) {
      await this.prisma.$transaction(async (tx) => {
        // Latch last_seen_at even when dismissing, or the DirectCommentChecker
        // freshness gate re-detects this comment on every scan.
        await this.coderabbitComments.upsert(commentData, tx);
        if (ignoreMatch !== undefined) {
          const changed = await this.queue.markResolvedByPullRequestId(pullRequestId, Resolution.Excluded, tx);
          if (changed > 0) {
            await probe.excluded(tx, ignoreMatch);
          } else {
            probe.alreadyExcluded(ignoreMatch);
          }
        }
      });
      probe.alreadyReviewed(existingReview);
      return;
    }

    await this.prisma.$transaction(async (tx) => {
      await this.pullRequests.recordReviewLimitDetection(pullRequestId, new Date(), tx);
      await this.coderabbitComments.upsert(commentData, tx);

      if (ignoreMatch !== undefined) {
        // The exclusion resolves the item, but the refusal mark must still land or
        // stale recovery re-queues the PR once the rule is removed. A verdict must
        // land the same way, or recovery cannot tell that CodeRabbit reviewed it.
        if (classification === CodeRabbitCommentType.review_refused) {
          await this.pullRequests.setPermanentRefusalAt(pullRequestId, tx);
        }
        if (isReviewVerdictState(classification)) {
          await this.pullRequests.recordReview(pullRequestId, comment.url, classification, undefined, tx);
        }
        let changed = await this.queue.markResolvedByPullRequestId(pullRequestId, Resolution.Excluded, tx);
        if (changed === 0 && classification === CodeRabbitCommentType.review_refused) {
          // A refusal with no active item must still leave a re-queueable row behind
          // the refusal mark, or the hold blocks every later comment with no dashboard
          // action to clear it.
          await this.queue.createResolved(this.resolvedItemData(comment, pullRequestId, coderabbitRunId, Resolution.Excluded), tx);
          changed = 1;
        }
        if (changed > 0) {
          await probe.excluded(tx, ignoreMatch);
        } else {
          probe.alreadyExcluded(ignoreMatch);
        }
        return;
      }

      if (classification === CodeRabbitCommentType.review_refused) {
        await this.pullRequests.setPermanentRefusalAt(pullRequestId, tx);
        const changed = await this.queue.markResolvedByPullRequestId(pullRequestId, Resolution.PermanentlyRefused, tx);
        if (changed === 0) {
          // Without an item the operator has no dashboard control to clear the
          // refusal mark, so the PR would stay held with no restore path.
          await this.queue.createResolved(this.resolvedItemData(comment, pullRequestId, coderabbitRunId, Resolution.PermanentlyRefused), tx);
        }
        await probe.refused(tx, matchedPhrase, matchedOffset);
        return;
      }

      if (isReviewVerdictState(classification)) {
        await this.pullRequests.recordReview(pullRequestId, comment.url, classification, undefined, tx);
        await probe.verdictResolved(tx, classification, matchedPhrase, matchedOffset);
        return;
      }

      // Only the dashboard re-queue clears the refusal mark (BR-7-5), so no comment
      // may enqueue or reopen an item while it stands (invariant 15).
      if (await this.pullRequests.isPermanentlyRefused(pullRequestId, tx)) {
        probe.refusalHeld();
        return;
      }

      // A review that covers the head fulfils every queued request for that head, so the
      // comment must not queue the same work again.
      const reviewedHeadSha = await this.pullRequests.findReviewedHeadSha(pullRequestId, tx);
      if (reviewedHeadSha !== null) {
        probe.headAlreadyReviewed(reviewedHeadSha);
        return;
      }

      if (classification === CodeRabbitCommentType.review_skipped) {
        const { created } = await this.queue.enqueue(
          {
            repo: comment.repoFullName,
            pr: comment.prNumber,
            prTitle: comment.prTitle,
            sourceCommentUrl: comment.url,
            sourceCommentId: comment.commentId,
            coderabbitRunId,
            commentUpdatedAt: new Date(comment.updatedAt),
            cooldownUntil: undefined,
            sourceCommentType: classification,
            pullRequestId,
          },
          tx,
        );
        if (created) {
          await probe.enqueued(tx);
        } else {
          probe.alreadyQueued();
        }
        await probe.skipped(tx, matchedPhrase, matchedOffset);
        return;
      }

      const waitSeconds = parseWaitSeconds(comment.body);
      const effectiveWait = (waitSeconds ?? config.REVIEW_LIMIT_FALLBACK_WAIT_SEC) * MS_PER_SECOND;
      const cooldownUntil = new Date(new Date(comment.updatedAt).getTime() + effectiveWait);

      const { created } = await this.queue.enqueue(
        {
          repo: comment.repoFullName,
          pr: comment.prNumber,
          prTitle: comment.prTitle,
          sourceCommentUrl: comment.url,
          sourceCommentId: comment.commentId,
          coderabbitRunId,
          commentUpdatedAt: new Date(comment.updatedAt),
          cooldownUntil,
          sourceCommentType: classification,
          pullRequestId,
        },
        tx,
      );
      if (created) {
        await probe.enqueued(tx);
      } else {
        probe.alreadyQueued();
      }
    });
  };
}
