import type { PullRequestRepository, QueueRepository, SystemStateRepository } from './db/index.js';
import { RabbitMaximizerError, RabbitMaximizerErrorCodes, StaleCommentRescheduledError } from './errors/index.js';
import { validateAttributes, withAttributes } from './external-deps/couimet/execution-context/src/index.js';
import {
  type CoderabbitCommentClassifier,
  type CoderabbitGitHubClient,
  type CoderabbitMarkers,
  type GitHubRateLimitGate,
  hasOwnRetriggerMarker,
  hasRateLimitMarker,
  parseWaitSeconds,
  splitRepo,
} from './github/index.js';
import { ProbeFactory, type ReviewRetriggerProbe } from './probes/index.js';
import type { CommentDiagnosis, QueueItem, RetriggerDecision, RetriggerDiagnosis } from './types/index.js';
import { extractCoderabbitRunId, isTerminalHttpStatus, MS_PER_SECOND } from './utils/index.js';
import type { Config } from './config.js';
import { CodeRabbitCommentType, EXECUTION_CONTEXT_ATTRIBUTES, QueueStatus, RabbitResult, TriggerSource } from './domain.js';
import type { RunIdGenerator } from './RunIdGenerator.js';
import { TYPES } from './server-domain.js';

import type { Logger } from '@couimet/logger-contract';
import type { PrismaClient } from '@prisma/client';
import { inject, injectable } from 'inversify';

export type TriggerDetails = { retriggeredCommentUrl: string };

@injectable()
export class ReviewTrigger {
  private readonly postCooldownMs: number;
  private readonly fallbackWaitSeconds: number;
  private readonly bufferSeconds: number;

  /* c8 ignore start — decorator emit branches */
  constructor(
    @inject(TYPES.CoderabbitGitHubClient)
    private readonly github: CoderabbitGitHubClient,
    @inject(TYPES.ProbeFactory)
    private readonly probeFactory: ProbeFactory,
    @inject(TYPES.QueueRepository)
    private readonly queue: QueueRepository,
    @inject(TYPES.PullRequestRepository)
    private readonly pullRequests: PullRequestRepository,
    @inject(TYPES.PrismaClient)
    private readonly prisma: PrismaClient,
    @inject(TYPES.SystemStateRepository)
    private readonly systemState: SystemStateRepository,
    @inject(TYPES.RunIdGenerator)
    private readonly runIdGenerator: RunIdGenerator,
    @inject(TYPES.Config) cfg: Config,
    @inject(TYPES.CoderabbitCommentClassifier)
    private readonly classifier: CoderabbitCommentClassifier,
    @inject(TYPES.CoderabbitMarkers)
    private readonly markers: CoderabbitMarkers,
    @inject(TYPES.GitHubRateLimitGate)
    private readonly rateLimitGate: GitHubRateLimitGate,
    @inject(TYPES.Logger) private readonly log: Logger,
  ) {
    this.postCooldownMs = cfg.CODERABBIT_ACCOUNT_COOLDOWN_SEC * MS_PER_SECOND;
    this.fallbackWaitSeconds = cfg.REVIEW_LIMIT_FALLBACK_WAIT_SEC;
    this.bufferSeconds = cfg.REVIEW_LIMIT_BUFFER_SEC;
  }
  /* c8 ignore stop */

  async trigger(item: QueueItem, triggerSource: TriggerSource): Promise<RabbitResult<TriggerDetails>> {
    try {
      return await this.triggerItem(item, triggerSource);
    } catch (err: unknown) {
      // Every GitHub call of a retrigger passes through here, so a manual retrigger
      // that meets the window closes the gate for every service.
      await this.rateLimitGate.recordError(err);
      throw err;
    }
  }

  private async triggerItem(item: QueueItem, triggerSource: TriggerSource): Promise<RabbitResult<TriggerDetails>> {
    if (item.status !== QueueStatus.pending) {
      this.log.warn({ fn: 'ReviewTrigger.trigger', queueId: item.id, status: item.status }, 'Item not pending; refusing to trigger');
      return RabbitResult.err(
        new RabbitMaximizerError({
          code: RabbitMaximizerErrorCodes.RETRIGGER_ITEM_NOT_PENDING,
          message: 'Item is not in pending status',
          functionName: 'ReviewTrigger.trigger',
          details: { status: item.status },
        }),
      );
    }

    const probe = this.probeFactory.createReviewRetriggerProbe(item);
    const { owner, repo } = splitRepo(item.repo_full_name);
    const includeDiagnosis = triggerSource === TriggerSource.scheduler;

    // An automatic retrigger asks CodeRabbit to review the current head. A recorded review of
    // that head already answers the request, so a new post only adds noise to the pull request.
    // A dashboard retrigger stays manual: the operator may want a second review of the same head.
    if (includeDiagnosis) {
      const reviewedHeadSha = await this.pullRequests.findReviewedHeadSha(item.pull_request_id, undefined);
      if (reviewedHeadSha !== null) {
        probe.headAlreadyReviewed(reviewedHeadSha);
        return RabbitResult.err(
          new RabbitMaximizerError({
            code: RabbitMaximizerErrorCodes.RETRIGGER_HEAD_ALREADY_REVIEWED,
            message: 'A recorded review already covers the pull request head',
            functionName: 'ReviewTrigger.trigger',
            details: { headSha: reviewedHeadSha },
          }),
        );
      }
    }

    if (this.rateLimitGate.isBlocked()) {
      probe.rateLimitBlocked();
      return RabbitResult.err(
        new RabbitMaximizerError({
          code: RabbitMaximizerErrorCodes.RETRIGGER_RATE_LIMIT_BLOCKED,
          message: 'GitHub rate limit window is active',
          functionName: 'ReviewTrigger.trigger',
          details: { blockedUntil: new Date(Date.now() + (this.rateLimitGate.retryAfterMs() ?? 0)).toISOString() },
        }),
      );
    }

    let storedBody: string;
    let sourceCreatedAt: string;
    let sourceUpdatedAt: string;
    try {
      const result = await this.github.fetchComment(owner, repo, item.source_comment_id);
      storedBody = result.body;
      sourceCreatedAt = result.createdAt;
      sourceUpdatedAt = result.updatedAt;
    } catch (err: unknown) {
      const error = err as { status?: number };
      if (isTerminalHttpStatus(error.status)) {
        storedBody = '';
        sourceCreatedAt = '';
        sourceUpdatedAt = '';
      } else {
        throw err;
      }
    }

    const sourceRunId = extractCoderabbitRunId(storedBody);
    const storedClassification = this.classifier.classify(storedBody);

    if (storedBody !== '' && hasRateLimitMarker(storedBody, this.markers.rateLimit) && !hasOwnRetriggerMarker(storedBody)) {
      const isReplacement = item.original_source_comment_url !== undefined;
      const diagnosis = includeDiagnosis
        ? isReplacement
          ? await this.buildReplacementDiagnosis(item, storedBody, sourceCreatedAt, sourceUpdatedAt)
          : this.buildDiagnosis(item.source_comment_url, sourceCreatedAt, sourceUpdatedAt, storedBody, 'source')
        : undefined;
      return this.postAndRecord(item, probe, triggerSource, item.source_comment_url, diagnosis, sourceRunId);
    }

    // A refused source comment posts too: the operator re-queued the PR because the refusal
    // cause was cleared, so the retrigger must reach GitHub rather than die as a stale comment.
    if (
      storedBody !== '' &&
      (storedClassification.classification === CodeRabbitCommentType.review_skipped ||
        storedClassification.classification === CodeRabbitCommentType.review_refused) &&
      !hasOwnRetriggerMarker(storedBody)
    ) {
      const diagnosis = includeDiagnosis ? this.buildDiagnosis(item.source_comment_url, sourceCreatedAt, sourceUpdatedAt, storedBody, 'source') : undefined;
      return this.postAndRecord(item, probe, triggerSource, item.source_comment_url, diagnosis, sourceRunId);
    }

    const latest = await this.github.findLatestReviewLimitComment(owner, repo, item.pr_number);

    if (!latest) {
      if (storedBody === '') {
        this.log.info(
          { fn: 'ReviewTrigger.trigger', repo: item.repo_full_name, pr: item.pr_number, queueId: item.id },
          'No review-limit comment found; posting retrigger without a reply target',
        );
        const diagnosis = includeDiagnosis ? this.buildDirectDiagnosis(item.source_comment_url) : undefined;
        return this.postAndRecord(item, probe, triggerSource, undefined, diagnosis, sourceRunId);
      }
      probe.staleCommentSkipped();
      return RabbitResult.err(
        new RabbitMaximizerError({
          code: RabbitMaximizerErrorCodes.RETRIGGER_STALE_COMMENT_SKIP,
          message: 'No replacement rate-limit comment found',
          functionName: 'ReviewTrigger.trigger',
        }),
      );
    }

    let latestBody: string;
    try {
      const result = await this.github.fetchComment(owner, repo, latest.commentId);
      latestBody = result.body;
    } catch (err: unknown) {
      const error = err as { status?: number };
      if (isTerminalHttpStatus(error.status)) {
        probe.staleCommentReplacementDeleted(latest.commentId);
        return RabbitResult.err(
          new RabbitMaximizerError({
            code: RabbitMaximizerErrorCodes.RETRIGGER_STALE_COMMENT_REPLACEMENT_DELETED,
            message: 'Replacement comment was deleted before fetch',
            functionName: 'ReviewTrigger.trigger',
          }),
        );
      }
      throw err;
    }

    const waitSeconds = (parseWaitSeconds(latestBody) ?? this.fallbackWaitSeconds) + this.bufferSeconds;
    const rescheduleEarliest = new Date(new Date(latest.updatedAt).getTime() + waitSeconds * MS_PER_SECOND);

    probe.staleCommentRescheduled(rescheduleEarliest);
    const { classification, matchedPhrase, matchedOffset } = storedClassification;
    return RabbitResult.err(
      new StaleCommentRescheduledError(
        { commentId: latest.commentId, commentUrl: latest.url, coderabbitRunId: extractCoderabbitRunId(latestBody) },
        {
          url: item.original_source_comment_url ?? item.source_comment_url,
          createdAt: sourceCreatedAt,
          updatedAt: sourceUpdatedAt,
          classification,
          matchedPhrase,
          matchedOffset,
        },
        rescheduleEarliest,
        'ReviewTrigger.trigger',
      ),
    );
  }

  private buildDiagnosis(
    sourceCommentUrl: string,
    sourceCreatedAt: string,
    sourceUpdatedAt: string,
    storedBody: string,
    decision: RetriggerDecision,
  ): RetriggerDiagnosis {
    const { classification, matchedPhrase, matchedOffset } = this.classifier.classify(storedBody);

    const sourceComment: CommentDiagnosis = {
      url: sourceCommentUrl,
      createdAt: sourceCreatedAt,
      updatedAt: sourceUpdatedAt,
      classification,
      matchedPhrase,
      matchedOffset,
    };

    const waitSeconds = parseWaitSeconds(storedBody);

    return { sourceComment, waitSeconds, decision };
  }

  private async buildReplacementDiagnosis(
    item: QueueItem,
    replacementBody: string,
    replacementCreatedAt: string,
    replacementUpdatedAt: string,
  ): Promise<RetriggerDiagnosis> {
    const originalUrl = item.original_source_comment_url!;

    const emptyOriginal = (): CommentDiagnosis => ({
      url: originalUrl,
      createdAt: '',
      updatedAt: '',
      classification: CodeRabbitCommentType.unknown,
      matchedPhrase: undefined,
      matchedOffset: undefined,
    });

    let original: CommentDiagnosis;
    try {
      const result = await this.github.fetchCommentByUrl(originalUrl);
      const { classification, matchedPhrase, matchedOffset } = this.classifier.classify(result.body);
      original = { url: originalUrl, createdAt: result.createdAt, updatedAt: result.updatedAt, classification, matchedPhrase, matchedOffset };
    } catch (err: unknown) {
      const error = err as { status?: number };
      if (isTerminalHttpStatus(error.status)) {
        original = emptyOriginal();
      } else {
        this.log.warn(
          { fn: 'ReviewTrigger.buildReplacementDiagnosis', originalUrl, error: err },
          'Failed to fetch original source comment; falling back to empty diagnosis',
        );
        original = emptyOriginal();
      }
    }

    const { classification, matchedPhrase, matchedOffset } = this.classifier.classify(replacementBody);
    const replacementComment: CommentDiagnosis = {
      url: item.source_comment_url,
      createdAt: replacementCreatedAt,
      updatedAt: replacementUpdatedAt,
      classification,
      matchedPhrase,
      matchedOffset,
    };

    return { sourceComment: original, replacementComment, waitSeconds: parseWaitSeconds(replacementBody), decision: 'replacement' };
  }

  private buildDirectDiagnosis(sourceCommentUrl: string): RetriggerDiagnosis {
    const sourceComment: CommentDiagnosis = {
      url: sourceCommentUrl,
      createdAt: '',
      updatedAt: '',
      classification: CodeRabbitCommentType.unknown,
      matchedPhrase: undefined,
      matchedOffset: undefined,
    };

    return { sourceComment, waitSeconds: undefined, decision: 'direct' };
  }

  private async postAndRecord(
    item: QueueItem,
    probe: ReviewRetriggerProbe,
    triggerSource: TriggerSource,
    replyToCommentUrl: string | undefined,
    diagnosis: RetriggerDiagnosis | undefined,
    sourceRunId: string | undefined,
  ): Promise<RabbitResult<TriggerDetails>> {
    const runId = this.runIdGenerator.generate();

    // Scoped to this run: a scheduler tick retriggers several items in one context,
    // and an inherited run_id would tag the next item's logs with the wrong run.
    return await withAttributes(validateAttributes(EXECUTION_CONTEXT_ATTRIBUTES, { runId }), async () => {
      const status = await this.queue.getStatusById(item.id);
      if (status !== QueueStatus.pending) {
        this.log.warn(
          { fn: 'ReviewTrigger.trigger', repo: item.repo_full_name, pr: item.pr_number, queueId: item.id, status },
          'Item not pending before post; refusing to trigger',
        );
        return RabbitResult.err(
          new RabbitMaximizerError({
            code: RabbitMaximizerErrorCodes.RETRIGGER_ITEM_NOT_PENDING,
            message: 'Item is not in pending status',
            functionName: 'ReviewTrigger.trigger',
            details: { status },
          }),
        );
      }

      this.log.info({ fn: 'ReviewTrigger.trigger', repo: item.repo_full_name, pr: item.pr_number, queueId: item.id }, 'Posting retrigger');

      const { htmlUrl: retriggeredCommentUrl } = await this.github.postRetrigger(
        item.repo_full_name,
        item.pr_number,
        replyToCommentUrl,
        runId,
        triggerSource,
        diagnosis,
      );

      const cooldownUntil = new Date(Date.now() + this.postCooldownMs);

      const marked = await this.prisma.$transaction(async (tx) => {
        const updated = await this.queue.markRetriggered(item.id, cooldownUntil, retriggeredCommentUrl, sourceRunId, tx);
        if (updated) {
          await this.pullRequests.incrementRetriggerCount(item.pull_request_id, tx);
          await probe.reviewRetriggered(retriggeredCommentUrl, tx);
        }
        const existing = await this.systemState.getNextReviewAvailableAt(tx);
        const nextAvailable = existing !== undefined && existing > cooldownUntil ? existing : cooldownUntil;
        await this.systemState.setNextReviewAvailableAt(nextAvailable, tx);
        return updated;
      });

      if (!marked) {
        this.log.warn(
          { fn: 'ReviewTrigger.trigger', repo: item.repo_full_name, pr: item.pr_number, queueId: item.id },
          'Item resolved before the retrigger completed; kept its resolution',
        );
        return RabbitResult.err(
          new RabbitMaximizerError({
            code: RabbitMaximizerErrorCodes.RETRIGGER_ITEM_NOT_PENDING,
            message: 'Item is not in pending status',
            functionName: 'ReviewTrigger.trigger',
          }),
        );
      }

      return RabbitResult.ok({ retriggeredCommentUrl });
    });
  }
}
