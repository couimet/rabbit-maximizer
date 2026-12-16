import type { Config } from '../config.js';
import { CodeRabbitCommentType, QueueStatus, Resolution, SkipReason, TriggerSource } from '../domain.js';
import { RabbitMaximizerError, RabbitMaximizerErrorCodes } from '../errors/index.js';
import { BasePrismaRepository, PrismaRecordNotFoundError, PrismaUniqueConstraintViolationError } from '../external-deps/couimet/prisma-repo/index.js';
import { ReviewQueueToQueueItemMapper } from '../mappers/index.js';
import { getRunIdAttribute } from '../node-utils/index.js';
import type { ProbeFactory } from '../probes/index.js';
import { TYPES } from '../server-domain.js';
import {
  type CommentDetails,
  type CreateResolvedQueueItemData,
  type EnqueueData,
  type EnqueueResult,
  type PaginatedResult,
  type QueueItem,
  type ReopenStaleRetriggeredOptions,
} from '../types/index.js';
import { MS_PER_MINUTE, MS_PER_SECOND, nullToUndefined, shouldReopenStaleRetriggered, toSqlDateTime } from '../utils/index.js';

import type { Logger } from '@couimet/logger-contract';
import { Prisma, type PrismaClient, type ReviewQueue } from '@prisma/client';
import { inject, injectable } from 'inversify';

const COMPLETED_GUARD_WINDOW_MS = 5 * MS_PER_MINUTE;
const MAX_SKIPPED_ITEMS = 50;
const REOPENABLE_RESOLUTIONS: readonly Resolution[] = [
  Resolution.ReviewCompleted,
  Resolution.Failed,
  Resolution.Skipped,
  Resolution.Excluded,
  Resolution.StaleComment,
] as const;
const REQUEUEABLE_RESOLUTIONS: readonly string[] = [Resolution.PermanentlyRefused, Resolution.Excluded];
const ACTIVE_STATUSES: readonly QueueStatus[] = [QueueStatus.pending, QueueStatus.retriggered] as const;
const REVIEW_QUEUE_TABLE = 'review_queue';
const ACTIVITY_AT_SQL =
  'max(COALESCE(julianday(resolved_at), 0), COALESCE(julianday(failed_at), 0), COALESCE(julianday(retriggered_at), 0), COALESCE(julianday(created_at), 0))';
const ACTIVITY_LIST_COUNT_SQL = `
  SELECT COUNT(*) AS count
  FROM ${REVIEW_QUEUE_TABLE}
  WHERE ${ACTIVITY_AT_SQL} >= julianday(?)
`;
const ACTIVITY_LIST_IDS_SQL = `
  SELECT id
  FROM ${REVIEW_QUEUE_TABLE}
  WHERE ${ACTIVITY_AT_SQL} >= julianday(?)
  ORDER BY ${ACTIVITY_AT_SQL} DESC, id DESC
  LIMIT ? OFFSET ?
`;

type ActivityCountRawRow = {
  readonly count: number;
};

type ActivityIdRawRow = {
  readonly id: number;
};

@injectable()
export class QueueRepository extends BasePrismaRepository {
  /* c8 ignore start — decorator emit branches */
  constructor(
    @inject(TYPES.PrismaClient) prisma: PrismaClient,
    @inject(TYPES.ProbeFactory) private readonly probeFactory: ProbeFactory,
    @inject(TYPES.ReviewQueueToQueueItemMapper) private readonly mapper: ReviewQueueToQueueItemMapper,
    @inject(TYPES.Config) private readonly config: Config,
    @inject(TYPES.Logger) log: Logger,
  ) {
    super(prisma, Prisma.ModelName.ReviewQueue, log);
  }
  /* c8 ignore stop */

  async enqueue(data: EnqueueData, tx: Prisma.TransactionClient): Promise<EnqueueResult> {
    const probe = this.probeFactory.createEnqueueProbe(tx);
    const db = this.client(tx);
    return (
      (await this.tryAdoptRetriggered(data, db, probe)) ??
      (await this.tryCooldownGuard(data, db, probe)) ??
      (await this.tryRecentResolvedGuard(data, db, probe)) ??
      this.createQueueRow(data, db, probe)
    );
  }

  private async tryAdoptRetriggered(
    data: EnqueueData,
    db: Prisma.TransactionClient,
    probe: ReturnType<ProbeFactory['createEnqueueProbe']>,
  ): Promise<EnqueueResult | undefined> {
    const { repo, pr, prTitle, sourceCommentUrl, sourceCommentId } = data;
    const recentRetriggered = await db.reviewQueue.findFirst({
      where: {
        repo_full_name: repo,
        pr_number: pr,
        status: QueueStatus.retriggered,
      },
    });
    if (!recentRetriggered) {
      return undefined;
    }
    if (recentRetriggered.source_comment_id === sourceCommentId) {
      const reopened = await this.tryReopenStaleRetriggered(data, db, probe, recentRetriggered);
      if (reopened) {
        return reopened;
      }
      // Same comment: no-op unless the comment carries a NEW run — then the in-flight
      // run fulfills the outstanding trigger, so adopt it in place and restart the clock.
      if (data.coderabbitRunId !== undefined && recentRetriggered.source_comment_run_id !== data.coderabbitRunId) {
        const { count } = await db.reviewQueue.updateMany({
          where: { id: recentRetriggered.id, status: QueueStatus.retriggered },
          data: { source_comment_run_id: data.coderabbitRunId, retriggered_at: new Date() },
        });
        if (count === 0) {
          probe.recentlyRetriggered(repo, pr, sourceCommentId, data.coderabbitRunId);
          return { item: this.mapper.fromReviewQueue(recentRetriggered), created: false };
        }
        probe.retriggeredRunAdopted(
          repo,
          pr,
          recentRetriggered.id,
          sourceCommentId,
          nullToUndefined(recentRetriggered.source_comment_run_id),
          data.coderabbitRunId,
        );
        return {
          item: this.mapper.fromReviewQueue({
            ...recentRetriggered,
            source_comment_run_id: data.coderabbitRunId,
            retriggered_at: new Date(),
          }),
          created: false,
        };
      }
      probe.recentlyRetriggered(repo, pr, sourceCommentId, data.coderabbitRunId);
      return { item: this.mapper.fromReviewQueue(recentRetriggered), created: false };
    }
    const conflictingResolved = await db.reviewQueue.findFirst({
      where: {
        source_comment_id: sourceCommentId,
        id: { not: recentRetriggered.id },
        status: QueueStatus.resolved,
        resolution: { in: [...REOPENABLE_RESOLUTIONS] },
      },
    });
    if (conflictingResolved) {
      if (data.commentUpdatedAt !== undefined && data.commentUpdatedAt > conflictingResolved.resolved_at!) {
        const reopened = await db.reviewQueue.update({
          where: { id: conflictingResolved.id },
          data: {
            status: QueueStatus.pending,
            resolution: null,
            resolved_at: null,
            attempts: 0,
            pr_title: prTitle,
            source_comment_run_id: data.coderabbitRunId ?? null,
            cooldown_until: data.cooldownUntil ?? null,
            last_skipped_at: null,
            last_skip_reason: null,
            retrigger_skip_count: 0,
          },
        });

        const existingOrder = await db.queueOrder.findUnique({ where: { queue_item_id: conflictingResolved.id } });
        if (!existingOrder) {
          await db.queueOrder.create({ data: { queue_item_id: conflictingResolved.id } });
        }

        await db.reviewQueue.updateMany({
          where: { id: recentRetriggered.id, status: QueueStatus.retriggered },
          data: { status: QueueStatus.resolved, resolution: Resolution.Skipped, resolved_at: new Date() },
        });

        await probe.enqueued({ repo, pr });
        probe.resolvedReEnqueued(repo, pr, sourceCommentId);
        return { item: this.mapper.fromReviewQueue(reopened), created: true };
      }
      probe.recentlyRetriggered(repo, pr, sourceCommentId, data.coderabbitRunId);
      return { item: this.mapper.fromReviewQueue(recentRetriggered), created: false };
    }
    const { count } = await db.reviewQueue.updateMany({
      where: { id: recentRetriggered.id, status: QueueStatus.retriggered },
      data: {
        source_comment_url: sourceCommentUrl,
        source_comment_id: sourceCommentId,
        source_comment_run_id: data.coderabbitRunId ?? null,
        retriggered_at: new Date(),
      },
    });
    if (count === 0) {
      probe.recentlyRetriggered(repo, pr, sourceCommentId, data.coderabbitRunId);
      return { item: this.mapper.fromReviewQueue(recentRetriggered), created: false };
    }
    probe.retriggeredReplaced(repo, pr, recentRetriggered.source_comment_id, sourceCommentId);
    return {
      item: this.mapper.fromReviewQueue({
        ...recentRetriggered,
        source_comment_url: sourceCommentUrl,
        source_comment_id: sourceCommentId,
        source_comment_run_id: data.coderabbitRunId ?? null,
        retriggered_at: new Date(),
      }),
      created: false,
    };
  }

  private async tryReopenStaleRetriggered(
    data: EnqueueData,
    db: Prisma.TransactionClient,
    probe: ReturnType<ProbeFactory['createEnqueueProbe']>,
    recentRetriggered: ReviewQueue,
  ): Promise<EnqueueResult | undefined> {
    if (data.sourceCommentType !== CodeRabbitCommentType.review_skipped) {
      return undefined;
    }
    // A push following a triggered review re-edits the same skip comment; if the head
    // is still unreviewed and the trigger is stale, reopen as pending so the scheduler
    // re-triggers instead of adopting the edit in place and deadlocking the item.
    const pullRequest = await db.pullRequest.findUnique({ where: { id: data.pullRequestId } });
    if (
      !pullRequest ||
      !shouldReopenStaleRetriggered(
        recentRetriggered,
        pullRequest.head_sha ?? undefined,
        pullRequest.reviewed_head_sha ?? undefined,
        this.config.REVIEW_DETECTION_LOOKBACK_SEC * MS_PER_SECOND,
        new Date(),
      )
    ) {
      return undefined;
    }
    const reopened = await this.reopenStaleRetriggered(
      recentRetriggered.id,
      { prTitle: data.prTitle, coderabbitRunId: data.coderabbitRunId, cooldownUntil: data.cooldownUntil },
      db,
    );
    if (!reopened) {
      return undefined;
    }
    probe.staleRetriggeredReopened(data.repo, data.pr, recentRetriggered.id, data.coderabbitRunId);
    return {
      item: this.mapper.fromReviewQueue({
        ...recentRetriggered,
        status: QueueStatus.pending,
        pr_title: data.prTitle,
        source_comment_run_id: data.coderabbitRunId ?? null,
        cooldown_until: data.cooldownUntil ?? null,
      }),
      created: true,
    };
  }

  private isReopenableEdit(data: EnqueueData, resolvedRow: ReviewQueue): boolean {
    return (
      data.commentUpdatedAt !== undefined &&
      data.commentUpdatedAt > resolvedRow.resolved_at! &&
      REOPENABLE_RESOLUTIONS.includes(resolvedRow.resolution as Resolution)
    );
  }

  private async tryCooldownGuard(
    data: EnqueueData,
    db: Prisma.TransactionClient,
    probe: ReturnType<ProbeFactory['createEnqueueProbe']>,
  ): Promise<EnqueueResult | undefined> {
    const { repo, pr, sourceCommentId } = data;
    if (!data.cooldownUntil || Date.now() >= data.cooldownUntil.getTime()) {
      return undefined;
    }
    const cooldownResolved = await db.reviewQueue.findFirst({
      where: {
        repo_full_name: repo,
        pr_number: pr,
        source_comment_id: sourceCommentId,
        status: QueueStatus.resolved,
      },
    });
    if (!cooldownResolved) {
      return undefined;
    }
    if (this.isReopenableEdit(data, cooldownResolved)) {
      return undefined;
    }
    probe.recentlyResolved(repo, pr, cooldownResolved.uuid, sourceCommentId, cooldownResolved.resolved_at!);
    return { item: this.mapper.fromReviewQueue(cooldownResolved), created: false };
  }

  private async tryRecentResolvedGuard(
    data: EnqueueData,
    db: Prisma.TransactionClient,
    probe: ReturnType<ProbeFactory['createEnqueueProbe']>,
  ): Promise<EnqueueResult | undefined> {
    const { repo, pr, sourceCommentId } = data;
    const recentResolved = await db.reviewQueue.findFirst({
      where: {
        repo_full_name: repo,
        pr_number: pr,
        source_comment_id: sourceCommentId,
        status: QueueStatus.resolved,
        resolved_at: { gte: new Date(Date.now() - COMPLETED_GUARD_WINDOW_MS) },
      },
    });
    if (!recentResolved) {
      return undefined;
    }
    if (this.isReopenableEdit(data, recentResolved)) {
      return undefined;
    }
    probe.recentlyResolved(repo, pr, recentResolved.uuid, sourceCommentId, recentResolved.resolved_at!);
    return { item: this.mapper.fromReviewQueue(recentResolved), created: false };
  }

  private async createQueueRow(data: EnqueueData, db: Prisma.TransactionClient, probe: ReturnType<ProbeFactory['createEnqueueProbe']>): Promise<EnqueueResult> {
    const { repo, pr, prTitle, sourceCommentUrl, sourceCommentId } = data;
    try {
      const row = await this.withPrismaErrorHandling(
        () =>
          db.reviewQueue.create({
            data: {
              pull_request_id: data.pullRequestId,
              repo_full_name: repo,
              pr_number: pr,
              pr_title: prTitle,
              source_comment_url: sourceCommentUrl,
              source_comment_id: sourceCommentId,
              source_comment_run_id: data.coderabbitRunId ?? null,
              trigger_source: TriggerSource.scheduler,
              cooldown_until: data.cooldownUntil ?? null,
            },
          }),
        'QueueRepository.enqueue',
      );

      await db.queueOrder.create({ data: { queue_item_id: row.id } });

      await probe.enqueued({ repo, pr });

      return { item: this.mapper.fromReviewQueue(row), created: true };
    } catch (err) {
      return this.handleEnqueueConflict(err, data, db, probe);
    }
  }

  private async handleEnqueueConflict(
    err: unknown,
    data: EnqueueData,
    db: Prisma.TransactionClient,
    probe: ReturnType<ProbeFactory['createEnqueueProbe']>,
  ): Promise<EnqueueResult> {
    const { repo, pr, prTitle, sourceCommentId } = data;

    if (err instanceof PrismaUniqueConstraintViolationError) {
      const existingPending = await db.reviewQueue.findFirst({
        where: {
          repo_full_name: repo,
          pr_number: pr,
          status: QueueStatus.pending,
        },
      });
      if (existingPending) {
        probe.alreadyQueued(repo, pr, existingPending.status);
        return { item: this.mapper.fromReviewQueue(existingPending), created: false };
      }

      const existingResolved = await db.reviewQueue.findFirst({
        where: {
          source_comment_id: sourceCommentId,
          status: QueueStatus.resolved,
          resolution: { in: [...REOPENABLE_RESOLUTIONS] },
        },
      });
      if (existingResolved) {
        if (data.commentUpdatedAt && data.commentUpdatedAt > existingResolved.resolved_at!) {
          const updated = await db.reviewQueue.update({
            where: { id: existingResolved.id },
            data: {
              status: QueueStatus.pending,
              resolution: null,
              resolved_at: null,
              attempts: 0,
              pr_title: prTitle,
              source_comment_run_id: data.coderabbitRunId ?? null,
              cooldown_until: data.cooldownUntil ?? null,
              last_skipped_at: null,
              last_skip_reason: null,
              retrigger_skip_count: 0,
            },
          });

          const existingOrder = await db.queueOrder.findUnique({ where: { queue_item_id: existingResolved.id } });
          if (!existingOrder) {
            await db.queueOrder.create({ data: { queue_item_id: existingResolved.id } });
          }

          await probe.enqueued({ repo, pr });
          probe.resolvedReEnqueued(repo, pr, sourceCommentId);
          return { item: this.mapper.fromReviewQueue(updated), created: true };
        }
        probe.resolvedNotEdited(repo, pr, sourceCommentId);
        return { item: this.mapper.fromReviewQueue(existingResolved), created: false };
      }
    }
    this.log.warn({ fn: 'QueueRepository.enqueue', repo, pr, error: err }, 'Enqueue failed; rethrowing');
    throw err;
  }

  // Guarded on pending: an exclusion or refusal may resolve the item while the
  // trigger waits for GitHub, and a late completion must not revive the item.
  async markRetriggered(
    id: number,
    cooldownUntil: Date,
    retriggerCommentUrl: string,
    coderabbitRunId: string | undefined,
    tx: Prisma.TransactionClient,
  ): Promise<boolean> {
    const runId = getRunIdAttribute();
    const result = await this.withPrismaErrorHandling(
      () =>
        this.client(tx).reviewQueue.updateMany({
          where: { id, status: QueueStatus.pending },
          data: {
            status: QueueStatus.retriggered,
            retriggered_at: new Date(),
            retrigger_comment_url: retriggerCommentUrl,
            run_id: runId,
            // Snapshot the run the comment carries at trigger time; undefined preserves
            // the adopted run (deleted source comment path) instead of wiping it.
            source_comment_run_id: coderabbitRunId,
            cooldown_until: cooldownUntil,
          },
        }),
      'QueueRepository.markRetriggered',
    );
    const changed = result.count === 1;
    this.log.debug({ fn: 'QueueRepository.markRetriggered', id, cooldownUntil, retriggerCommentUrl, coderabbitRunId, changed }, 'Marked review retriggered');
    return changed;
  }

  async markRetriggerSkipped(id: number, reason: SkipReason, tx: Prisma.TransactionClient): Promise<boolean> {
    const result = await this.client(tx).reviewQueue.updateMany({
      where: { id, status: QueueStatus.pending },
      data: {
        last_skipped_at: new Date(),
        last_skip_reason: reason,
        retrigger_skip_count: { increment: 1 },
      },
    });
    const changed = result.count === 1;
    this.log.debug({ fn: 'QueueRepository.markRetriggerSkipped', id, reason, changed }, 'Marked review retrigger skipped');
    return changed;
  }

  async markResolved(id: number, resolution: Resolution, tx: Prisma.TransactionClient): Promise<QueueItem> {
    const row = await this.withPrismaErrorHandling(
      () =>
        this.client(tx).reviewQueue.update({
          where: { id },
          data: { status: QueueStatus.resolved, resolution, resolved_at: new Date() },
        }),
      'QueueRepository.markResolved',
    );
    this.log.debug({ fn: 'QueueRepository.markResolved', id, resolution }, 'Marked review resolved');
    return this.mapper.fromReviewQueue(row);
  }

  async markResolvedIfStillRetriggered(id: number, resolution: Resolution, tx: Prisma.TransactionClient): Promise<boolean> {
    const result = await this.client(tx).reviewQueue.updateMany({
      where: { id, status: QueueStatus.retriggered },
      data: { status: QueueStatus.resolved, resolution, resolved_at: new Date() },
    });
    const changed = result.count === 1;
    this.log.debug({ fn: 'QueueRepository.markResolvedIfStillRetriggered', id, resolution, changed }, 'Marked review resolved if still retriggered');
    return changed;
  }

  // Resolves whatever active item the PR holds, so a refusal or an exclusion clears the
  // queue entry that a retrigger loop would otherwise keep alive. Returns the number of
  // rows changed. The startup sweep passes an undefined transaction.
  async markResolvedByPullRequestId(pullRequestId: number, resolution: Resolution, tx: Prisma.TransactionClient | undefined): Promise<number> {
    const result = await this.client(tx).reviewQueue.updateMany({
      where: { pull_request_id: pullRequestId, status: { in: [...ACTIVE_STATUSES] } },
      data: { status: QueueStatus.resolved, resolution, resolved_at: new Date() },
    });
    this.log.debug(
      { fn: 'QueueRepository.markResolvedByPullRequestId', pullRequestId, resolution, changed: result.count },
      'Resolved active queue items of a pull request',
    );
    return result.count;
  }

  // Records the refusal or exclusion for a PR that held no active item, so the
  // dashboard re-queue still has a row to restore.
  async createResolved(data: CreateResolvedQueueItemData, tx: Prisma.TransactionClient): Promise<QueueItem> {
    const db = this.client(tx);
    const existing = await db.reviewQueue.findFirst({ where: { source_comment_id: data.sourceCommentId } });
    if (existing) {
      const reused = await this.withPrismaErrorHandling(
        () =>
          db.reviewQueue.update({
            where: { id: existing.id },
            data: {
              status: QueueStatus.resolved,
              resolution: data.resolution,
              resolved_at: new Date(),
            },
          }),
        'QueueRepository.createResolved',
      );
      this.log.debug(
        { fn: 'QueueRepository.createResolved', id: reused.id, resolution: data.resolution, reusedExisting: true },
        'Reused existing queue item as resolved',
      );
      return this.mapper.fromReviewQueue(reused);
    }

    const row = await this.withPrismaErrorHandling(
      () =>
        db.reviewQueue.create({
          data: {
            pull_request_id: data.pullRequestId,
            repo_full_name: data.repo,
            pr_number: data.pr,
            pr_title: data.prTitle,
            source_comment_url: data.sourceCommentUrl,
            source_comment_id: data.sourceCommentId,
            source_comment_run_id: data.coderabbitRunId ?? null,
            trigger_source: TriggerSource.scheduler,
            status: QueueStatus.resolved,
            resolution: data.resolution,
            resolved_at: new Date(),
          },
        }),
      'QueueRepository.createResolved',
    );
    this.log.debug({ fn: 'QueueRepository.createResolved', id: row.id, resolution: data.resolution }, 'Created resolved queue item');
    return this.mapper.fromReviewQueue(row);
  }

  // Guard on the loaded run: a delayed adoption must not regress a newer run
  // the scheduler wrote while this item was being processed.
  async adoptRunIfStillRetriggered(id: number, expectedRunId: string | undefined, adoptedRunId: string, tx: Prisma.TransactionClient): Promise<boolean> {
    const result = await this.client(tx).reviewQueue.updateMany({
      where: { id, status: QueueStatus.retriggered, source_comment_run_id: expectedRunId ?? null },
      data: { source_comment_run_id: adoptedRunId, retriggered_at: new Date() },
    });
    const changed = result.count === 1;
    this.log.debug({ fn: 'QueueRepository.adoptRunIfStillRetriggered', id, expectedRunId, adoptedRunId, changed }, 'Adopted run on retriggered item');
    return changed;
  }

  // Reopens a stale, unreviewed retriggered item as pending so the scheduler re-triggers the new head.
  async reopenStaleRetriggered(id: number, opts: ReopenStaleRetriggeredOptions, tx: Prisma.TransactionClient): Promise<boolean> {
    const db = this.client(tx);
    const { count } = await db.reviewQueue.updateMany({
      where: { id, status: QueueStatus.retriggered },
      data: {
        status: QueueStatus.pending,
        resolution: null,
        resolved_at: null,
        pr_title: opts.prTitle,
        source_comment_run_id: opts.coderabbitRunId ?? null,
        cooldown_until: opts.cooldownUntil ?? null,
        last_skipped_at: null,
        last_skip_reason: null,
        retrigger_skip_count: 0,
      },
    });
    if (count === 0) {
      this.log.debug({ fn: 'QueueRepository.reopenStaleRetriggered', id, changed: false }, 'Stale retriggered item already moved on; skipping reopen');
      return false;
    }
    const existingOrder = await db.queueOrder.findUnique({ where: { queue_item_id: id } });
    if (!existingOrder) {
      await db.queueOrder.create({ data: { queue_item_id: id } });
    }
    this.log.debug({ fn: 'QueueRepository.reopenStaleRetriggered', id, changed: true }, 'Reopened stale retriggered item as pending');
    return true;
  }

  // eslint-disable-next-line require-await
  async markResolvedByUuid(uuid: string, resolution: Resolution, tx?: Prisma.TransactionClient): Promise<QueueItem | undefined> {
    return this.enforceTx(tx, async (db) => {
      const probe = this.probeFactory.createMarkQueueItemReviewedProbe(uuid);

      try {
        const updated = await this.withPrismaErrorHandling(
          () =>
            db.reviewQueue.update({
              where: { uuid },
              data: { status: QueueStatus.resolved, resolution, resolved_at: new Date() },
            }),
          'QueueRepository.markResolvedByUuid',
        );
        probe.queueItemMarkedReviewed(updated);
        return this.mapper.fromReviewQueue(updated);
      } catch (err) {
        if (err instanceof PrismaRecordNotFoundError) {
          probe.queueItemNotFound();
          return undefined;
        }
        throw err;
      }
    });
  }

  // Returns a permanently-refused or excluded item to pending with a fresh attempt
  // budget, so an operator can retry the PR once the cause is cleared. Throws when the
  // item does not exist, or when it is not resolved as one of those two states.
  async requeueByUuid(uuid: string, tx: Prisma.TransactionClient): Promise<QueueItem> {
    const db = this.client(tx);
    const row = await db.reviewQueue.findUnique({ where: { uuid } });
    if (!row) {
      throw new PrismaRecordNotFoundError({
        tableName: 'reviewQueue',
        functionName: 'QueueRepository.requeueByUuid',
        details: { uuid },
      });
    }
    if (row.status !== QueueStatus.resolved || row.resolution === null || !REQUEUEABLE_RESOLUTIONS.includes(row.resolution)) {
      throw new RabbitMaximizerError({
        code: RabbitMaximizerErrorCodes.QUEUE_ITEM_NOT_REQUEUEABLE,
        message: `Queue item ${uuid} is not resolved as a permanently-refused or excluded review`,
        functionName: 'QueueRepository.requeueByUuid',
        details: { uuid, status: row.status, resolution: row.resolution },
      });
    }

    const updated = await db.reviewQueue.update({
      where: { id: row.id },
      data: {
        status: QueueStatus.pending,
        resolution: null,
        resolved_at: null,
        attempts: 0,
        cooldown_until: null,
        last_skipped_at: null,
        last_skip_reason: null,
        retrigger_skip_count: 0,
      },
    });

    const existingOrder = await db.queueOrder.findUnique({ where: { queue_item_id: row.id } });
    if (!existingOrder) {
      await db.queueOrder.create({ data: { queue_item_id: row.id } });
    }

    this.log.info({ fn: 'QueueRepository.requeueByUuid', uuid, id: row.id }, 'Re-queued a permanently-refused or excluded item as pending');
    return this.mapper.fromReviewQueue(updated);
  }

  async reschedule(id: number, sourceComment: CommentDetails, originalSourceCommentUrl: string | undefined, tx: Prisma.TransactionClient): Promise<QueueItem> {
    try {
      const row = await this.withPrismaErrorHandling(
        () =>
          this.client(tx).reviewQueue.update({
            where: { id },
            data: {
              attempts: { increment: 1 },
              source_comment_id: sourceComment.commentId,
              source_comment_url: sourceComment.commentUrl,
              source_comment_run_id: sourceComment.coderabbitRunId ?? null,
              original_source_comment_url: originalSourceCommentUrl,
              retriggered_at: new Date(),
            },
          }),
        'QueueRepository.reschedule',
      );
      this.log.debug({ fn: 'QueueRepository.reschedule', id }, 'Rescheduled review');
      return this.mapper.fromReviewQueue(row);
    } catch (err) {
      if (err instanceof PrismaUniqueConstraintViolationError) {
        const db = this.client(tx);
        const existing = await db.reviewQueue.findFirst({
          where: { source_comment_id: sourceComment.commentId, status: QueueStatus.resolved },
        });
        if (existing && existing.status === QueueStatus.resolved) {
          await db.reviewQueue.update({
            where: { id },
            data: { status: QueueStatus.resolved, resolution: Resolution.ReviewCompleted, resolved_at: new Date() },
          });
          this.log.info(
            { fn: 'QueueRepository.reschedule', id, existingId: existing.id, sourceCommentId: sourceComment.commentId },
            'Reschedule collision: source_comment_id already exists on a resolved row; marking current item as resolved',
          );
          return this.mapper.fromReviewQueue(existing);
        }
      }
      this.log.error(
        { fn: 'QueueRepository.reschedule', id, sourceCommentId: sourceComment.commentId, error: err },
        'Reschedule failed with no existing row to recover; rethrowing',
      );
      throw err;
    }
  }

  async backoff(id: number, tx: Prisma.TransactionClient): Promise<QueueItem> {
    const row = await this.withPrismaErrorHandling(
      () =>
        this.client(tx).reviewQueue.update({
          where: { id },
          data: {
            attempts: { increment: 1 },
            status: QueueStatus.retriggered,
            retriggered_at: new Date(),
          },
        }),
      'QueueRepository.backoff',
    );
    this.log.debug({ fn: 'QueueRepository.backoff', id }, 'Backoff applied');
    return this.mapper.fromReviewQueue(row);
  }

  // eslint-disable-next-line require-await
  async getStatusById(id: number, tx?: Prisma.TransactionClient): Promise<QueueStatus | undefined> {
    return this.enforceTx(tx, async (db) => {
      const row = await db.reviewQueue.findUnique({ where: { id }, select: { status: true } });
      const status = row === null ? undefined : (row.status as QueueStatus);
      this.log.debug({ fn: 'QueueRepository.getStatusById', id, status }, 'Fetched queue item status');
      return status;
    });
  }

  // eslint-disable-next-line require-await
  async findBySourceCommentId(commentId: number, tx?: Prisma.TransactionClient): Promise<QueueItem | undefined> {
    return this.enforceTx(tx, async (db) => {
      const row = await db.reviewQueue.findFirst({
        where: { source_comment_id: commentId },
      });
      this.log.debug({ fn: 'QueueRepository.findBySourceCommentId', commentId, found: row !== null }, 'Searched by source comment ID');
      return row ? this.mapper.fromReviewQueue(row) : undefined;
    });
  }

  async existsByPullRequestId(pullRequestId: number): Promise<boolean> {
    const db = this.client();
    const count = await db.reviewQueue.count({ where: { pull_request_id: pullRequestId } });
    const exists = count > 0;
    this.log.debug({ fn: 'QueueRepository.existsByPullRequestId', pullRequestId, exists }, 'Checked queue existence by pull request');
    return exists;
  }

  async resolveStaleRetriggered(maxAgeMs: number, tx: Prisma.TransactionClient): Promise<number> {
    const db = this.client(tx);
    const cutoff = new Date(Date.now() - maxAgeMs);
    const result = await db.reviewQueue.updateMany({
      where: {
        status: QueueStatus.retriggered,
        retriggered_at: { lt: cutoff },
      },
      data: {
        status: QueueStatus.resolved,
        resolution: Resolution.Failed,
        resolved_at: new Date(),
      },
    });
    return result.count;
  }

  // eslint-disable-next-line require-await
  async getPendingQueue(tx?: Prisma.TransactionClient): Promise<QueueItem[]> {
    return this.enforceTx(tx, async (db) => {
      const rows = await db.reviewQueue.findMany({
        where: { status: QueueStatus.pending },
        orderBy: { id: 'asc' },
      });
      this.log.debug({ fn: 'QueueRepository.getPendingQueue', count: rows.length }, 'Fetched pending queue');
      return rows.map((row) => this.mapper.fromReviewQueue(row));
    });
  }

  // eslint-disable-next-line require-await
  async getRetriggeredQueue(tx?: Prisma.TransactionClient): Promise<QueueItem[]> {
    return this.enforceTx(tx, async (db) => {
      const rows = await db.reviewQueue.findMany({
        where: { status: QueueStatus.retriggered },
        orderBy: { retriggered_at: 'asc' },
      });
      this.log.debug({ fn: 'QueueRepository.getRetriggeredQueue', count: rows.length }, 'Fetched retriggered queue');
      return rows.map((row) => this.mapper.fromReviewQueue(row));
    });
  }

  // eslint-disable-next-line require-await
  async getActiveQueue(tx?: Prisma.TransactionClient): Promise<QueueItem[]> {
    return this.enforceTx(tx, async (db) => {
      const rows = await db.reviewQueue.findMany({
        where: { status: { in: [...ACTIVE_STATUSES] } },
        orderBy: { id: 'asc' },
      });
      this.log.debug({ fn: 'QueueRepository.getActiveQueue', count: rows.length }, 'Fetched active queue');
      return rows.map((row) => this.mapper.fromReviewQueue(row));
    });
  }

  // eslint-disable-next-line require-await
  async getActivityList(since: Date, skip: number, take: number, tx?: Prisma.TransactionClient): Promise<PaginatedResult<QueueItem>> {
    return this.enforceTx(tx, async (db) => {
      const sinceSql = toSqlDateTime(since);
      const [countRows, idRows] = await Promise.all([
        db.$queryRawUnsafe<ActivityCountRawRow[]>(ACTIVITY_LIST_COUNT_SQL, sinceSql),
        db.$queryRawUnsafe<ActivityIdRawRow[]>(ACTIVITY_LIST_IDS_SQL, sinceSql, take, skip),
      ]);
      const total = Number(countRows[0].count);

      const ids = idRows.map((row) => row.id);
      const rows = ids.length === 0 ? [] : await db.reviewQueue.findMany({ where: { id: { in: ids } } });
      const rowsById = new Map(rows.map((row) => [row.id, row]));
      const orderedRows = ids.map((id) => rowsById.get(id)!);

      this.log.debug({ fn: 'QueueRepository.getActivityList', since, skip, take, count: orderedRows.length, total }, 'Fetched activity list');
      return {
        items: orderedRows.map((row) => this.mapper.fromReviewQueue(row)),
        total,
      };
    });
  }

  // eslint-disable-next-line require-await
  async getOldestPending(tx?: Prisma.TransactionClient): Promise<QueueItem | undefined> {
    return this.enforceTx(tx, async (db) => {
      const row = await db.reviewQueue.findFirst({
        where: { status: QueueStatus.pending },
        orderBy: { id: 'asc' },
      });
      this.log.debug({ fn: 'QueueRepository.getOldestPending', found: row !== null }, 'Fetched oldest pending item');
      return row ? this.mapper.fromReviewQueue(row) : undefined;
    });
  }

  // eslint-disable-next-line require-await
  async getAll(skip: number, take: number, tx?: Prisma.TransactionClient): Promise<PaginatedResult<QueueItem>> {
    return this.enforceTx(tx, async (db) => {
      const [rows, total] = await Promise.all([db.reviewQueue.findMany({ orderBy: { id: 'asc' }, skip, take }), db.reviewQueue.count()]);
      this.log.debug({ fn: 'QueueRepository.getAll', count: rows.length, total }, 'Fetched all queue items');
      return { items: rows.map((row) => this.mapper.fromReviewQueue(row)), total };
    });
  }

  // eslint-disable-next-line require-await
  async getCountsByStatus(tx?: Prisma.TransactionClient): Promise<Record<QueueStatus, number>> {
    return this.enforceTx(tx, async (db) => {
      const rows = await db.reviewQueue.groupBy({
        by: ['status'],
        _count: { status: true },
      });
      const counts: Record<QueueStatus, number> = { pending: 0, retriggered: 0, resolved: 0 };
      for (const row of rows) {
        counts[row.status as QueueStatus] = row._count.status;
      }
      this.log.debug({ fn: 'QueueRepository.getCountsByStatus', counts }, 'Fetched queue counts by status');
      return counts;
    });
  }

  // eslint-disable-next-line require-await
  async getSkippedItems(tx?: Prisma.TransactionClient): Promise<QueueItem[]> {
    return this.enforceTx(tx, async (db) => {
      const rows = await db.reviewQueue.findMany({
        where: { status: QueueStatus.resolved, resolution: Resolution.Skipped },
        orderBy: { created_at: 'desc' },
        take: MAX_SKIPPED_ITEMS,
      });
      this.log.debug({ fn: 'QueueRepository.getSkippedItems', count: rows.length }, 'Fetched skipped items');
      return rows.map((row) => this.mapper.fromReviewQueue(row));
    });
  }

  // eslint-disable-next-line require-await
  async getResolvedStaleCommentQueue(tx?: Prisma.TransactionClient): Promise<QueueItem[]> {
    return this.enforceTx(tx, async (db) => {
      const rows = await db.reviewQueue.findMany({
        where: { status: QueueStatus.resolved, resolution: Resolution.StaleComment },
        orderBy: { id: 'asc' },
      });
      this.log.debug({ fn: 'QueueRepository.getResolvedStaleCommentQueue', count: rows.length }, 'Fetched resolved stale-comment items');
      return rows.map((row) => this.mapper.fromReviewQueue(row));
    });
  }

  async incrementAttempts(id: number, attempts: number, tx: Prisma.TransactionClient): Promise<void> {
    await this.client(tx).reviewQueue.update({
      where: { id },
      data: { attempts },
    });
  }
}
