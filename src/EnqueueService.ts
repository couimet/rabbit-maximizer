import type { CoderabbitCommentRepository, PullRequestRepository, QueueRepository, UpsertCommentData } from './db/index.js';
import { type CoderabbitCommentClassifier, parseWaitSeconds } from './github/index.js';
import type { ProbeFactory } from './probes/index.js';
import { type IgnoreRuleMatch, type OnDetectedCallback } from './types/index.js';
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

  private async findIgnoreMatch(pullRequestId: number): Promise<IgnoreRuleMatch | undefined> {
    if (!this.ignoreRules.hasRules()) {
      return undefined;
    }
    const target = await this.pullRequests.findIgnoreRuleTarget(pullRequestId);
    return target === null ? undefined : this.ignoreRules.match(target);
  }

  readonly handle: OnDetectedCallback = async (comment, pullRequestId) => {
    const coderabbitRunId = extractCoderabbitRunId(comment.body);
    // The rules match the current row, so a retitle or a removed rule ends the match
    // with no second write.
    const ignoreMatch = await this.findIgnoreMatch(pullRequestId);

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
        const changed = await this.queue.markResolvedByPullRequestId(pullRequestId, Resolution.Excluded, tx);
        if (changed > 0) {
          await probe.excluded(tx, ignoreMatch);
        } else {
          probe.alreadyExcluded(ignoreMatch);
        }
        return;
      }

      if (classification === CodeRabbitCommentType.review_refused) {
        await this.pullRequests.setPermanentRefusalAt(pullRequestId, tx);
        await this.queue.markResolvedByPullRequestId(pullRequestId, Resolution.PermanentlyRefused, tx);
        await probe.refused(tx, matchedPhrase, matchedOffset);
        return;
      }

      // A review that covers the head fulfils every queued request for that head, so the
      // comment must not queue the same work again.
      if (!isReviewVerdictState(classification)) {
        const reviewedHeadSha = await this.pullRequests.findReviewedHeadSha(pullRequestId, tx);
        if (reviewedHeadSha !== null) {
          probe.headAlreadyReviewed(reviewedHeadSha);
          return;
        }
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

      if (isReviewVerdictState(classification)) {
        await this.pullRequests.recordReview(pullRequestId, comment.url, classification, undefined, tx);
        await probe.verdictResolved(tx, classification, matchedPhrase, matchedOffset);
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
