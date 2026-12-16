import type { Config } from '../../src/config.js';
import { QueueRepository } from '../../src/db/index.js';
import { CodeRabbitCommentType, QueueStatus, Resolution, SkipReason } from '../../src/domain.js';
import { PrismaUniqueConstraintViolationError } from '../../src/external-deps/couimet/prisma-repo/index.js';
import { buildCommentUrl } from '../../src/github/index.js';
import { ReviewQueueToQueueItemMapper } from '../../src/mappers/index.js';
import { ProbeFactory } from '../../src/probes/index.js';
import { TYPES } from '../../src/server-domain.js';
import { MS_PER_SECOND, toSqlDateTime } from '../../src/utils/index.js';
import { withTestExecutionContext } from '../external-deps/couimet/execution-context-testing/index.js';
import {
  createMockPrismaClient,
  createMockReviewQueueToQueueItemMapper,
  createResolvedMock,
  generateReviewQueueHydrationData,
  generateReviewRef,
} from '../helpers/index.js';

import { getUniqueDate, getUniqueInt, getUniqueIntsNamed, getUniqueString, getUuid } from '@couimet/dynamic-testing';
import type { Logger } from '@couimet/logger-contract';
import { createMockLogger } from '@couimet/logger-contract-testing';
import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { Prisma, type PrismaClient, type ReviewQueue } from '@prisma/client';
import { Container } from 'inversify';

const FIVE_MINUTES_MS = 5 * 60 * 1000;
const TEN_MINUTES_MS = 10 * 60 * 1000;
const THIRTY_MINUTES_MS = 30 * 60 * 1000;
const MINUTE_MS = 60 * 1000;
const LOOKBACK_SEC = 2 * 60 * 60;
const LOOKBACK_MS = LOOKBACK_SEC * MS_PER_SECOND;
const STALE_MARGIN_MS = 1_000;
const config = { REVIEW_DETECTION_LOOKBACK_SEC: LOOKBACK_SEC } as unknown as Config;
const ACTIVITY_AT_SQL_EXPRESSION =
  'max(COALESCE(julianday(resolved_at), 0), COALESCE(julianday(failed_at), 0), COALESCE(julianday(retriggered_at), 0), COALESCE(julianday(created_at), 0))';
const ACTIVITY_LIST_COUNT_SQL = `SELECT COUNT(*) AS count FROM review_queue WHERE ${ACTIVITY_AT_SQL_EXPRESSION} >= julianday(?)`;
const ACTIVITY_LIST_IDS_SQL = `SELECT id FROM review_queue WHERE ${ACTIVITY_AT_SQL_EXPRESSION} >= julianday(?) ORDER BY ${ACTIVITY_AT_SQL_EXPRESSION} DESC, id DESC LIMIT ? OFFSET ?`;

describe('QueueRepository', () => {
  let frozenNow: Date;
  let correlationId: string;
  let logger: ReturnType<typeof createMockLogger>;
  let probeEvents: { record: jest.Mock<any>; listForPr: jest.Mock<any> };
  let probeFactory: ProbeFactory;
  let requestId: string;
  let runId: string;
  let mapper: ReviewQueueToQueueItemMapper;
  let version: string;
  let prTitle: string;

  const runInContext = <T>(fn: () => Promise<T>): Promise<T> =>
    withTestExecutionContext({ correlationId, requestId, attributes: { run_id: runId, version } }, fn);

  beforeEach(() => {
    frozenNow = getUniqueDate();
    correlationId = getUuid();
    requestId = getUuid();
    runId = getUniqueString({ prefix: 'run-' });
    version = '1.0.0-test';
    prTitle = getUniqueString({ prefix: 'PR title' });
    logger = createMockLogger();
    probeEvents = { record: jest.fn<any>().mockResolvedValue({ uuid: getUuid() }), listForPr: jest.fn<any>() };
    probeFactory = new ProbeFactory(probeEvents as any, logger);
    mapper = createMockReviewQueueToQueueItemMapper();
    jest.useFakeTimers();
    jest.setSystemTime(frozenNow);
  });

  describe('enqueue', () => {
    it('creates a pending row, records enqueued event, inserts queue_order, and returns it', async () => {
      const ref = generateReviewRef();
      const pullRequestId = getUniqueInt();
      const row = generateReviewQueueHydrationData({
        repo_full_name: ref.repoFullName,
        pr_number: ref.prNumber,
        source_comment_url: ref.commentUrl,
        source_comment_id: ref.commentId,
      });

      const { prisma, reviewQueue, queueOrder } = createMockPrismaClient({
        reviewQueue: { findFirst: createResolvedMock(null), create: createResolvedMock(row) },
      });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);

      const { item: result, created } = await runInContext(() =>
        sut.enqueue(
          {
            repo: ref.repoFullName,
            pr: ref.prNumber,
            prTitle,
            sourceCommentUrl: ref.commentUrl,
            sourceCommentId: ref.commentId,
            coderabbitRunId: undefined,

            pullRequestId,
            sourceCommentType: undefined,
          },
          prisma as unknown as Prisma.TransactionClient,
        ),
      );

      expect(reviewQueue.create).toHaveBeenCalledWith({
        data: {
          pull_request_id: pullRequestId,
          repo_full_name: ref.repoFullName,
          pr_number: ref.prNumber,
          pr_title: prTitle,
          source_comment_url: ref.commentUrl,
          source_comment_id: ref.commentId,
          source_comment_run_id: null,
          trigger_source: 'scheduler',
          cooldown_until: null,
        },
      });
      expect(queueOrder.create).toHaveBeenCalledWith({ data: { queue_item_id: row.id } });
      expect(created).toBe(true);
      expect(result.source_comment_url).toBe(ref.commentUrl);
      expect(result.source_comment_id).toBe(ref.commentId);
      expect(result).toStrictEqual(row);
      expect(mapper.fromReviewQueue).toHaveBeenCalledWith(row);
    });

    it('returns the existing pending row when the PR is already queued (P2002)', async () => {
      const ref = generateReviewRef();
      const existing = generateReviewQueueHydrationData({ repo_full_name: ref.repoFullName, pr_number: ref.prNumber, status: QueueStatus.pending });
      const p2002 = new Prisma.PrismaClientKnownRequestError('Unique constraint', { code: 'P2002', clientVersion: '7.8.0' });

      const { prisma, reviewQueue } = createMockPrismaClient({
        reviewQueue: {
          findFirst: jest.fn<any>().mockResolvedValueOnce(null).mockResolvedValueOnce(null).mockResolvedValueOnce(existing),
          create: jest.fn<any>().mockRejectedValue(p2002),
        },
      });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);

      const { item: result, created } = await runInContext(() =>
        sut.enqueue(
          {
            repo: ref.repoFullName,
            pr: ref.prNumber,
            prTitle,
            sourceCommentUrl: ref.commentUrl,
            sourceCommentId: ref.commentId,
            coderabbitRunId: undefined,

            pullRequestId: getUniqueInt(),
            sourceCommentType: undefined,
          },
          prisma as unknown as Prisma.TransactionClient,
        ),
      );

      expect(reviewQueue.findFirst).toHaveBeenNthCalledWith(3, { where: { repo_full_name: ref.repoFullName, pr_number: ref.prNumber, status: 'pending' } });
      expect(created).toBe(false);
      expect(result).toStrictEqual(existing);
      expect(mapper.fromReviewQueue).toHaveBeenCalledWith(existing);
    });

    it('returns the existing retriggered item when a recent retriggered row exists with the same source_comment_id', async () => {
      const ref = generateReviewRef();
      const recentRetriggered = generateReviewQueueHydrationData({
        repo_full_name: ref.repoFullName,
        pr_number: ref.prNumber,
        status: QueueStatus.retriggered,
        source_comment_id: ref.commentId,
      });

      const { prisma, reviewQueue } = createMockPrismaClient({
        reviewQueue: { findFirst: createResolvedMock(recentRetriggered) },
      });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);

      const { item: result, created } = await runInContext(() =>
        sut.enqueue(
          {
            repo: ref.repoFullName,
            pr: ref.prNumber,
            prTitle,
            sourceCommentUrl: ref.commentUrl,
            sourceCommentId: ref.commentId,
            coderabbitRunId: undefined,

            pullRequestId: getUniqueInt(),
            sourceCommentType: undefined,
          },
          prisma as unknown as Prisma.TransactionClient,
        ),
      );

      expect(reviewQueue.findFirst).toHaveBeenCalledWith({
        where: { repo_full_name: ref.repoFullName, pr_number: ref.prNumber, status: 'retriggered' },
      });
      expect(reviewQueue.create).not.toHaveBeenCalled();
      expect(created).toBe(false);
      expect(result).toStrictEqual(recentRetriggered);
      expect(mapper.fromReviewQueue).toHaveBeenCalledWith(recentRetriggered);
    });

    it('does not update the item when the same comment carries the same run ID', async () => {
      const ref = generateReviewRef();
      const runId = getUniqueString({ prefix: 'run-' });
      const recentRetriggered = generateReviewQueueHydrationData({
        repo_full_name: ref.repoFullName,
        pr_number: ref.prNumber,
        status: QueueStatus.retriggered,
        source_comment_id: ref.commentId,
        source_comment_run_id: runId,
      });

      const { prisma, reviewQueue } = createMockPrismaClient({
        reviewQueue: { findFirst: createResolvedMock(recentRetriggered) },
      });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);

      const { item: result, created } = await runInContext(() =>
        sut.enqueue(
          {
            repo: ref.repoFullName,
            pr: ref.prNumber,
            prTitle,
            sourceCommentUrl: ref.commentUrl,
            sourceCommentId: ref.commentId,
            coderabbitRunId: runId,
            pullRequestId: getUniqueInt(),
            sourceCommentType: undefined,
          },
          prisma as unknown as Prisma.TransactionClient,
        ),
      );

      expect(reviewQueue.updateMany).not.toHaveBeenCalled();
      expect(reviewQueue.create).not.toHaveBeenCalled();
      expect(created).toBe(false);
      expect(result).toStrictEqual(recentRetriggered);
      expect(mapper.fromReviewQueue).toHaveBeenCalledWith(recentRetriggered);
      expect(logger.info).toHaveBeenCalledWith(
        {
          fn: 'EnqueueProbe.recentlyRetriggered',
          repo: ref.repoFullName,
          pr: ref.prNumber,
          commentId: ref.commentId,
          coderabbit_run_id: runId,
        },
        'PR was recently retriggered; skipping',
      );
    });

    it('does not adopt when the enqueue carries no run ID even if the stored row has one', async () => {
      const ref = generateReviewRef();
      const recentRetriggered = generateReviewQueueHydrationData({
        repo_full_name: ref.repoFullName,
        pr_number: ref.prNumber,
        status: QueueStatus.retriggered,
        source_comment_id: ref.commentId,
        source_comment_run_id: getUniqueString({ prefix: 'run-' }),
      });

      const { prisma, reviewQueue } = createMockPrismaClient({
        reviewQueue: { findFirst: createResolvedMock(recentRetriggered) },
      });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);

      const { item: result, created } = await runInContext(() =>
        sut.enqueue(
          {
            repo: ref.repoFullName,
            pr: ref.prNumber,
            prTitle,
            sourceCommentUrl: ref.commentUrl,
            sourceCommentId: ref.commentId,
            coderabbitRunId: undefined,
            pullRequestId: getUniqueInt(),
            sourceCommentType: undefined,
          },
          prisma as unknown as Prisma.TransactionClient,
        ),
      );

      expect(reviewQueue.updateMany).not.toHaveBeenCalled();
      expect(reviewQueue.create).not.toHaveBeenCalled();
      expect(created).toBe(false);
      expect(result).toStrictEqual(recentRetriggered);
      expect(mapper.fromReviewQueue).toHaveBeenCalledWith(recentRetriggered);
      expect(logger.info).toHaveBeenCalledWith(
        {
          fn: 'EnqueueProbe.recentlyRetriggered',
          repo: ref.repoFullName,
          pr: ref.prNumber,
          commentId: ref.commentId,
        },
        'PR was recently retriggered; skipping',
      );
    });

    it('adopts the new run ID in place when the same comment carries a new CodeRabbit run', async () => {
      const ref = generateReviewRef();
      const oldRunId = getUniqueString({ prefix: 'run-' });
      const newRunId = getUniqueString({ prefix: 'run-' });
      const recentRetriggered = generateReviewQueueHydrationData({
        repo_full_name: ref.repoFullName,
        pr_number: ref.prNumber,
        status: QueueStatus.retriggered,
        source_comment_id: ref.commentId,
        source_comment_run_id: oldRunId,
      });

      const { prisma, reviewQueue, queueOrder } = createMockPrismaClient({
        reviewQueue: { findFirst: createResolvedMock(recentRetriggered), updateMany: createResolvedMock({ count: 1 }) },
      });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);

      const { item: result, created } = await runInContext(() =>
        sut.enqueue(
          {
            repo: ref.repoFullName,
            pr: ref.prNumber,
            prTitle,
            sourceCommentUrl: ref.commentUrl,
            sourceCommentId: ref.commentId,
            coderabbitRunId: newRunId,
            pullRequestId: getUniqueInt(),
            sourceCommentType: undefined,
          },
          prisma as unknown as Prisma.TransactionClient,
        ),
      );

      expect(reviewQueue.updateMany).toHaveBeenCalledWith({
        where: { id: recentRetriggered.id, status: 'retriggered' },
        data: { source_comment_run_id: newRunId, retriggered_at: frozenNow },
      });
      expect(reviewQueue.create).not.toHaveBeenCalled();
      expect(queueOrder.create).not.toHaveBeenCalled();
      expect(created).toBe(false);
      expect(result.id).toBe(recentRetriggered.id);
      expect(result.source_comment_run_id).toBe(newRunId);
      expect(result.retriggered_at).toStrictEqual(frozenNow);
      expect(logger.info).toHaveBeenCalledWith(
        {
          fn: 'EnqueueProbe.retriggeredRunAdopted',
          repo: ref.repoFullName,
          pr: ref.prNumber,
          queueItemId: recentRetriggered.id,
          commentId: ref.commentId,
          previousCoderabbitRunId: oldRunId,
          coderabbit_run_id: newRunId,
        },
        'Same-comment retriggered item adopted the new CodeRabbit run in place',
      );
    });

    it('falls back to recentRetriggered probe when run adoption affects zero rows (lost the race)', async () => {
      const ref = generateReviewRef();
      const oldRunId = getUniqueString({ prefix: 'run-' });
      const newRunId = getUniqueString({ prefix: 'run-' });
      const recentRetriggered = generateReviewQueueHydrationData({
        repo_full_name: ref.repoFullName,
        pr_number: ref.prNumber,
        status: QueueStatus.retriggered,
        source_comment_id: ref.commentId,
        source_comment_run_id: oldRunId,
      });

      const { prisma, reviewQueue, queueOrder } = createMockPrismaClient({
        reviewQueue: {
          findFirst: createResolvedMock(recentRetriggered),
          updateMany: createResolvedMock({ count: 0 }),
        },
      });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);

      const { item: result, created } = await runInContext(() =>
        sut.enqueue(
          {
            repo: ref.repoFullName,
            pr: ref.prNumber,
            prTitle,
            sourceCommentUrl: ref.commentUrl,
            sourceCommentId: ref.commentId,
            coderabbitRunId: newRunId,
            pullRequestId: getUniqueInt(),
            sourceCommentType: undefined,
          },
          prisma as unknown as Prisma.TransactionClient,
        ),
      );

      expect(reviewQueue.updateMany).toHaveBeenCalledWith({
        where: { id: recentRetriggered.id, status: 'retriggered' },
        data: { source_comment_run_id: newRunId, retriggered_at: frozenNow },
      });
      expect(reviewQueue.create).not.toHaveBeenCalled();
      expect(queueOrder.create).not.toHaveBeenCalled();
      expect(created).toBe(false);
      expect(result).toStrictEqual(recentRetriggered);
      expect(mapper.fromReviewQueue).toHaveBeenCalledWith(recentRetriggered);
      expect(logger.info).toHaveBeenCalledWith(
        {
          fn: 'EnqueueProbe.recentlyRetriggered',
          repo: ref.repoFullName,
          pr: ref.prNumber,
          commentId: ref.commentId,
          coderabbit_run_id: newRunId,
        },
        'PR was recently retriggered; skipping',
      );
    });

    it('stores the run ID on a newly created pending row', async () => {
      const ref = generateReviewRef();
      const runId = getUniqueString({ prefix: 'run-' });
      const newRow = generateReviewQueueHydrationData({ repo_full_name: ref.repoFullName, pr_number: ref.prNumber, status: QueueStatus.pending });

      const { prisma, reviewQueue, queueOrder } = createMockPrismaClient({
        reviewQueue: { findFirst: createResolvedMock(null), create: createResolvedMock(newRow) },
      });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);

      const pullRequestId = getUniqueInt();
      const { item: result, created } = await runInContext(() =>
        sut.enqueue(
          {
            repo: ref.repoFullName,
            pr: ref.prNumber,
            prTitle,
            sourceCommentUrl: ref.commentUrl,
            sourceCommentId: ref.commentId,
            coderabbitRunId: runId,
            pullRequestId,
            sourceCommentType: undefined,
          },
          prisma as unknown as Prisma.TransactionClient,
        ),
      );

      expect(reviewQueue.create).toHaveBeenCalledWith({
        data: {
          pull_request_id: pullRequestId,
          repo_full_name: ref.repoFullName,
          pr_number: ref.prNumber,
          pr_title: prTitle,
          source_comment_url: ref.commentUrl,
          source_comment_id: ref.commentId,
          source_comment_run_id: runId,
          trigger_source: 'scheduler',
          cooldown_until: null,
        },
      });
      expect(queueOrder.create).toHaveBeenCalledWith({ data: { queue_item_id: newRow.id } });
      expect(created).toBe(true);
      expect(result).toStrictEqual(newRow);
      expect(mapper.fromReviewQueue).toHaveBeenCalledWith(newRow);
    });

    it('updates the retriggered item source comment and returns created: false when source_comment_id differs', async () => {
      const ref = generateReviewRef();
      const oldCommentId = getUniqueInt();
      const newCommentId = getUniqueInt();
      const oldRetriggered = generateReviewQueueHydrationData({
        repo_full_name: ref.repoFullName,
        pr_number: ref.prNumber,
        status: QueueStatus.retriggered,
        source_comment_id: oldCommentId,
      });

      const { prisma, reviewQueue, queueOrder } = createMockPrismaClient({
        reviewQueue: {
          findFirst: jest.fn<any>().mockResolvedValueOnce(oldRetriggered),
          updateMany: createResolvedMock({ count: 1 }),
        },
      });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);

      const newCommentUrl = buildCommentUrl(ref.repoFullName, ref.prNumber, newCommentId);

      const { item: result, created } = await runInContext(() =>
        sut.enqueue(
          {
            repo: ref.repoFullName,
            pr: ref.prNumber,
            prTitle,
            sourceCommentUrl: newCommentUrl,
            sourceCommentId: newCommentId,
            coderabbitRunId: undefined,
            pullRequestId: getUniqueInt(),
            sourceCommentType: undefined,
          },
          prisma as unknown as Prisma.TransactionClient,
        ),
      );

      expect(reviewQueue.updateMany).toHaveBeenCalledWith({
        where: { id: oldRetriggered.id, status: 'retriggered' },
        data: { source_comment_url: newCommentUrl, source_comment_id: newCommentId, source_comment_run_id: null, retriggered_at: frozenNow },
      });
      expect(reviewQueue.create).not.toHaveBeenCalled();
      expect(queueOrder.create).not.toHaveBeenCalled();
      expect(created).toBe(false);
      expect(result.source_comment_url).toBe(newCommentUrl);
      expect(result.source_comment_id).toBe(newCommentId);
      expect(result.retriggered_at).toStrictEqual(frozenNow);
      expect(result.id).toBe(oldRetriggered.id);
      expect(result.repo_full_name).toBe(oldRetriggered.repo_full_name);
      expect(result.pr_number).toBe(oldRetriggered.pr_number);
      expect(logger.info).toHaveBeenCalledWith(
        {
          fn: 'EnqueueProbe.retriggeredReplaced',
          repo: ref.repoFullName,
          pr: ref.prNumber,
          oldCommentId,
          newCommentId,
        },
        'Recycled review-limit comment detected; updating retriggered item source comment to prevent duplicate items',
      );
    });

    it('falls back to recentRetriggered probe when updateMany affects zero rows (lost the race)', async () => {
      const ref = generateReviewRef();
      const oldCommentId = getUniqueInt();
      const newCommentId = getUniqueInt();
      const oldRetriggered = generateReviewQueueHydrationData({
        repo_full_name: ref.repoFullName,
        pr_number: ref.prNumber,
        status: QueueStatus.retriggered,
        source_comment_id: oldCommentId,
      });

      const { prisma, reviewQueue, queueOrder } = createMockPrismaClient({
        reviewQueue: {
          findFirst: jest.fn<any>().mockResolvedValueOnce(oldRetriggered),
          updateMany: createResolvedMock({ count: 0 }),
        },
      });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);

      const newCommentUrl = buildCommentUrl(ref.repoFullName, ref.prNumber, newCommentId);

      const { item: result, created } = await runInContext(() =>
        sut.enqueue(
          {
            repo: ref.repoFullName,
            pr: ref.prNumber,
            prTitle,
            sourceCommentUrl: newCommentUrl,
            sourceCommentId: newCommentId,
            coderabbitRunId: undefined,
            pullRequestId: getUniqueInt(),
            sourceCommentType: undefined,
          },
          prisma as unknown as Prisma.TransactionClient,
        ),
      );

      expect(reviewQueue.updateMany).toHaveBeenCalledWith({
        where: { id: oldRetriggered.id, status: 'retriggered' },
        data: { source_comment_url: newCommentUrl, source_comment_id: newCommentId, source_comment_run_id: null, retriggered_at: frozenNow },
      });
      expect(reviewQueue.create).not.toHaveBeenCalled();
      expect(queueOrder.create).not.toHaveBeenCalled();
      expect(created).toBe(false);
      expect(result).toStrictEqual(oldRetriggered);
      expect(mapper.fromReviewQueue).toHaveBeenCalledWith(oldRetriggered);
      expect(logger.info).toHaveBeenCalledWith(
        {
          fn: 'EnqueueProbe.recentlyRetriggered',
          repo: ref.repoFullName,
          pr: ref.prNumber,
          commentId: newCommentId,
        },
        'PR was recently retriggered; skipping',
      );
    });

    it('reopens a resolved row owning the incoming comment id and resolves the superseded retriggered row', async () => {
      const ref = generateReviewRef();
      const oldCommentId = getUniqueInt();
      const newCommentId = getUniqueInt();
      const tenMinAgo = new Date(frozenNow.getTime() - TEN_MINUTES_MS);
      const oldRetriggered = generateReviewQueueHydrationData({
        repo_full_name: ref.repoFullName,
        pr_number: ref.prNumber,
        status: QueueStatus.retriggered,
        source_comment_id: oldCommentId,
      });
      const conflictingResolved = generateReviewQueueHydrationData({
        repo_full_name: ref.repoFullName,
        pr_number: ref.prNumber,
        source_comment_id: newCommentId,
        status: QueueStatus.resolved,
        resolution: Resolution.ReviewCompleted,
        resolved_at: tenMinAgo,
      });
      const reopened = {
        ...conflictingResolved,
        status: QueueStatus.pending as const,
        resolution: null,
        resolved_at: null,
      };

      const { prisma, reviewQueue, queueOrder } = createMockPrismaClient({
        reviewQueue: {
          findFirst: jest.fn<any>().mockResolvedValueOnce(oldRetriggered).mockResolvedValueOnce(conflictingResolved),
          update: createResolvedMock(reopened),
          updateMany: createResolvedMock({ count: 1 }),
        },
        queueOrder: { findUnique: createResolvedMock({ queue_item_id: conflictingResolved.id }) },
      });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);

      const newCommentUrl = buildCommentUrl(ref.repoFullName, ref.prNumber, newCommentId);

      const { item: result, created } = await runInContext(() =>
        sut.enqueue(
          {
            repo: ref.repoFullName,
            pr: ref.prNumber,
            prTitle: 'Re-enqueued PR title',
            sourceCommentUrl: newCommentUrl,
            sourceCommentId: newCommentId,
            coderabbitRunId: undefined,
            commentUpdatedAt: frozenNow,
            pullRequestId: getUniqueInt(),
            sourceCommentType: undefined,
          },
          prisma as unknown as Prisma.TransactionClient,
        ),
      );

      expect(reviewQueue.update).toHaveBeenNthCalledWith(1, {
        where: { id: conflictingResolved.id },
        data: {
          status: 'pending',
          resolution: null,
          resolved_at: null,
          attempts: 0,
          pr_title: 'Re-enqueued PR title',
          source_comment_run_id: null,
          cooldown_until: null,
          last_skipped_at: null,
          last_skip_reason: null,
          retrigger_skip_count: 0,
        },
      });
      expect(reviewQueue.updateMany).toHaveBeenCalledWith({
        where: { id: oldRetriggered.id, status: 'retriggered' },
        data: { status: 'resolved', resolution: 'skipped', resolved_at: frozenNow },
      });
      expect(reviewQueue.create).not.toHaveBeenCalled();
      expect(created).toBe(true);
      expect(result).toStrictEqual(reopened);
      expect(mapper.fromReviewQueue).toHaveBeenCalledWith(reopened);
      expect(queueOrder.findUnique).toHaveBeenCalledWith({ where: { queue_item_id: conflictingResolved.id } });
      expect(queueOrder.create).not.toHaveBeenCalled();
      const [recordedEvent, recordedTx] = probeEvents.record.mock.lastCall!;
      expect(recordedEvent).toStrictEqual({
        type: 'enqueued',
        repo_full_name: ref.repoFullName,
        pr_number: ref.prNumber,
        correlation_id: correlationId,
        request_id: requestId,
        version,
        payload: {},
      });
      expect(recordedTx).toBe(prisma);
      expect(logger.info).toHaveBeenCalledWith(
        { fn: 'EnqueueProbe.resolvedReEnqueued', repo: ref.repoFullName, pr: ref.prNumber, sourceCommentId: newCommentId },
        'Resolved item re-enqueued after comment edit',
      );
    });

    it('reopens a row resolved as excluded and searches only the reopenable resolutions', async () => {
      const ref = generateReviewRef();
      const oldCommentId = getUniqueInt();
      const newCommentId = getUniqueInt();
      const tenMinAgo = new Date(frozenNow.getTime() - TEN_MINUTES_MS);
      const oldRetriggered = generateReviewQueueHydrationData({
        repo_full_name: ref.repoFullName,
        pr_number: ref.prNumber,
        status: QueueStatus.retriggered,
        source_comment_id: oldCommentId,
      });
      const conflictingResolved = generateReviewQueueHydrationData({
        repo_full_name: ref.repoFullName,
        pr_number: ref.prNumber,
        source_comment_id: newCommentId,
        status: QueueStatus.resolved,
        resolution: Resolution.Excluded,
        resolved_at: tenMinAgo,
      });
      const reopened = {
        ...conflictingResolved,
        status: QueueStatus.pending as const,
        resolution: null,
        resolved_at: null,
      };

      const { prisma, reviewQueue } = createMockPrismaClient({
        reviewQueue: {
          findFirst: jest.fn<any>().mockResolvedValueOnce(oldRetriggered).mockResolvedValueOnce(conflictingResolved),
          update: createResolvedMock(reopened),
          updateMany: createResolvedMock({ count: 1 }),
        },
        queueOrder: { findUnique: createResolvedMock({ queue_item_id: conflictingResolved.id }) },
      });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);

      const { item: result, created } = await runInContext(() =>
        sut.enqueue(
          {
            repo: ref.repoFullName,
            pr: ref.prNumber,
            prTitle: 'Re-enqueued PR title',
            sourceCommentUrl: buildCommentUrl(ref.repoFullName, ref.prNumber, newCommentId),
            sourceCommentId: newCommentId,
            coderabbitRunId: undefined,
            commentUpdatedAt: frozenNow,
            pullRequestId: getUniqueInt(),
            sourceCommentType: undefined,
          },
          prisma as unknown as Prisma.TransactionClient,
        ),
      );

      expect(reviewQueue.findFirst).toHaveBeenNthCalledWith(2, {
        where: {
          source_comment_id: newCommentId,
          id: { not: oldRetriggered.id },
          status: 'resolved',
          resolution: { in: ['review_completed', 'failed', 'skipped', 'excluded', 'stale_comment'] },
        },
      });
      expect(reviewQueue.update).toHaveBeenNthCalledWith(1, {
        where: { id: conflictingResolved.id },
        data: {
          status: 'pending',
          resolution: null,
          resolved_at: null,
          attempts: 0,
          pr_title: 'Re-enqueued PR title',
          source_comment_run_id: null,
          cooldown_until: null,
          last_skipped_at: null,
          last_skip_reason: null,
          retrigger_skip_count: 0,
        },
      });
      expect(created).toBe(true);
      expect(result).toStrictEqual(reopened);
    });

    it('creates the missing queue_order entry when reopening a resolved row', async () => {
      const ref = generateReviewRef();
      const oldCommentId = getUniqueInt();
      const newCommentId = getUniqueInt();
      const tenMinAgo = new Date(frozenNow.getTime() - TEN_MINUTES_MS);
      const oldRetriggered = generateReviewQueueHydrationData({
        repo_full_name: ref.repoFullName,
        pr_number: ref.prNumber,
        status: QueueStatus.retriggered,
        source_comment_id: oldCommentId,
      });
      const conflictingResolved = generateReviewQueueHydrationData({
        repo_full_name: ref.repoFullName,
        pr_number: ref.prNumber,
        source_comment_id: newCommentId,
        status: QueueStatus.resolved,
        resolution: Resolution.ReviewCompleted,
        resolved_at: tenMinAgo,
      });
      const reopened = {
        ...conflictingResolved,
        status: QueueStatus.pending as const,
        resolution: null,
        resolved_at: null,
      };

      const { prisma, reviewQueue, queueOrder } = createMockPrismaClient({
        reviewQueue: {
          findFirst: jest.fn<any>().mockResolvedValueOnce(oldRetriggered).mockResolvedValueOnce(conflictingResolved),
          update: createResolvedMock(reopened),
          updateMany: createResolvedMock({ count: 1 }),
        },
        queueOrder: { findUnique: createResolvedMock(null) },
      });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);

      const newCommentUrl = buildCommentUrl(ref.repoFullName, ref.prNumber, newCommentId);

      const { item: result, created } = await runInContext(() =>
        sut.enqueue(
          {
            repo: ref.repoFullName,
            pr: ref.prNumber,
            prTitle: 'Re-enqueued PR title',
            sourceCommentUrl: newCommentUrl,
            sourceCommentId: newCommentId,
            coderabbitRunId: undefined,
            commentUpdatedAt: frozenNow,
            pullRequestId: getUniqueInt(),
            sourceCommentType: undefined,
          },
          prisma as unknown as Prisma.TransactionClient,
        ),
      );

      expect(reviewQueue.update).toHaveBeenNthCalledWith(1, {
        where: { id: conflictingResolved.id },
        data: {
          status: 'pending',
          resolution: null,
          resolved_at: null,
          attempts: 0,
          pr_title: 'Re-enqueued PR title',
          source_comment_run_id: null,
          cooldown_until: null,
          last_skipped_at: null,
          last_skip_reason: null,
          retrigger_skip_count: 0,
        },
      });
      expect(reviewQueue.updateMany).toHaveBeenCalledWith({
        where: { id: oldRetriggered.id, status: 'retriggered' },
        data: { status: 'resolved', resolution: 'skipped', resolved_at: frozenNow },
      });
      expect(queueOrder.findUnique).toHaveBeenCalledWith({ where: { queue_item_id: conflictingResolved.id } });
      expect(queueOrder.create).toHaveBeenCalledWith({ data: { queue_item_id: conflictingResolved.id } });
      expect(reviewQueue.create).not.toHaveBeenCalled();
      expect(created).toBe(true);
      expect(result).toStrictEqual(reopened);
      expect(mapper.fromReviewQueue).toHaveBeenCalledWith(reopened);
      expect(logger.info).toHaveBeenCalledWith(
        { fn: 'EnqueueProbe.resolvedReEnqueued', repo: ref.repoFullName, pr: ref.prNumber, sourceCommentId: newCommentId },
        'Resolved item re-enqueued after comment edit',
      );
    });

    it('keeps the retriggered row when the incoming comment id is owned by a resolved row that was not edited', async () => {
      const ref = generateReviewRef();
      const oldCommentId = getUniqueInt();
      const newCommentId = getUniqueInt();
      const tenMinAgo = new Date(frozenNow.getTime() - TEN_MINUTES_MS);
      const oldRetriggered = generateReviewQueueHydrationData({
        repo_full_name: ref.repoFullName,
        pr_number: ref.prNumber,
        status: QueueStatus.retriggered,
        source_comment_id: oldCommentId,
      });
      const conflictingResolved = generateReviewQueueHydrationData({
        repo_full_name: ref.repoFullName,
        pr_number: ref.prNumber,
        source_comment_id: newCommentId,
        status: QueueStatus.resolved,
        resolution: Resolution.ReviewCompleted,
        resolved_at: frozenNow,
      });

      const { prisma, reviewQueue } = createMockPrismaClient({
        reviewQueue: {
          findFirst: jest.fn<any>().mockResolvedValueOnce(oldRetriggered).mockResolvedValueOnce(conflictingResolved),
        },
      });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);

      const newCommentUrl = buildCommentUrl(ref.repoFullName, ref.prNumber, newCommentId);

      const { item: result, created } = await runInContext(() =>
        sut.enqueue(
          {
            repo: ref.repoFullName,
            pr: ref.prNumber,
            prTitle,
            sourceCommentUrl: newCommentUrl,
            sourceCommentId: newCommentId,
            coderabbitRunId: undefined,
            commentUpdatedAt: tenMinAgo,
            pullRequestId: getUniqueInt(),
            sourceCommentType: undefined,
          },
          prisma as unknown as Prisma.TransactionClient,
        ),
      );

      expect(reviewQueue.update).not.toHaveBeenCalled();
      expect(reviewQueue.updateMany).not.toHaveBeenCalled();
      expect(reviewQueue.create).not.toHaveBeenCalled();
      expect(created).toBe(false);
      expect(result).toStrictEqual(oldRetriggered);
      expect(mapper.fromReviewQueue).toHaveBeenCalledWith(oldRetriggered);
      expect(logger.info).toHaveBeenCalledWith(
        {
          fn: 'EnqueueProbe.recentlyRetriggered',
          repo: ref.repoFullName,
          pr: ref.prNumber,
          commentId: newCommentId,
        },
        'PR was recently retriggered; skipping',
      );
    });

    it('creates a new pending row when the cooldown has expired', async () => {
      const ref = generateReviewRef();
      const newRow = generateReviewQueueHydrationData({ repo_full_name: ref.repoFullName, pr_number: ref.prNumber, status: QueueStatus.pending });

      const { prisma, reviewQueue, queueOrder } = createMockPrismaClient({
        reviewQueue: { findFirst: createResolvedMock(null), create: createResolvedMock(newRow) },
      });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);

      const pullRequestId = getUniqueInt();
      const { item: result, created } = await runInContext(() =>
        sut.enqueue(
          {
            repo: ref.repoFullName,
            pr: ref.prNumber,
            prTitle,
            sourceCommentUrl: ref.commentUrl,
            sourceCommentId: ref.commentId,
            coderabbitRunId: undefined,
            pullRequestId,
            sourceCommentType: undefined,
          },
          prisma as unknown as Prisma.TransactionClient,
        ),
      );

      expect(reviewQueue.findFirst).toHaveBeenCalledWith({
        where: { repo_full_name: ref.repoFullName, pr_number: ref.prNumber, status: 'retriggered' },
      });
      expect(reviewQueue.create).toHaveBeenCalledWith({
        data: {
          pull_request_id: pullRequestId,
          repo_full_name: ref.repoFullName,
          pr_number: ref.prNumber,
          pr_title: prTitle,
          source_comment_url: ref.commentUrl,
          source_comment_id: ref.commentId,
          source_comment_run_id: null,
          trigger_source: 'scheduler',
          cooldown_until: null,
        },
      });
      expect(queueOrder.create).toHaveBeenCalledWith({ data: { queue_item_id: newRow.id } });
      expect(created).toBe(true);
      expect(result).toStrictEqual(newRow);
      expect(mapper.fromReviewQueue).toHaveBeenCalledWith(newRow);
    });

    it('returns the existing resolved item when the same source_comment_id was recently resolved (completed-entry guard)', async () => {
      const ref = generateReviewRef();
      const recentResolved = generateReviewQueueHydrationData({
        repo_full_name: ref.repoFullName,
        pr_number: ref.prNumber,
        status: QueueStatus.resolved,
        source_comment_id: ref.commentId,
        resolved_at: frozenNow,
      });

      const { prisma, reviewQueue } = createMockPrismaClient({
        reviewQueue: {
          findFirst: jest.fn<any>().mockResolvedValueOnce(null).mockResolvedValueOnce(recentResolved),
        },
      });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);

      const { item: result, created } = await runInContext(() =>
        sut.enqueue(
          {
            repo: ref.repoFullName,
            pr: ref.prNumber,
            prTitle,
            sourceCommentUrl: ref.commentUrl,
            sourceCommentId: ref.commentId,
            coderabbitRunId: undefined,
            pullRequestId: getUniqueInt(),
            sourceCommentType: undefined,
          },
          prisma as unknown as Prisma.TransactionClient,
        ),
      );

      expect(reviewQueue.findFirst).toHaveBeenCalledTimes(2);
      expect(reviewQueue.create).not.toHaveBeenCalled();
      expect(created).toBe(false);
      expect(result).toStrictEqual(recentResolved);
      expect(mapper.fromReviewQueue).toHaveBeenCalledWith(recentResolved);
      expect(logger.warn).toHaveBeenCalledWith(
        {
          fn: 'EnqueueProbe.recentlyResolved',
          repo: ref.repoFullName,
          pr: ref.prNumber,
          existingUuid: recentResolved.uuid,
          sourceCommentId: ref.commentId,
          elapsedMs: expect.any(Number) as number,
        },
        'Loop detected: same source_comment_id re-enqueued within guard window',
      );
    });

    it('blocks re-enqueue when cooldownUntil is in the future and any resolved item exists for the same source_comment_id', async () => {
      const ref = generateReviewRef();
      const oldResolved = generateReviewQueueHydrationData({
        repo_full_name: ref.repoFullName,
        pr_number: ref.prNumber,
        status: QueueStatus.resolved,
        source_comment_id: ref.commentId,
        resolved_at: new Date(frozenNow.getTime() - TEN_MINUTES_MS),
      });
      const futureCooldownUntil = new Date(frozenNow.getTime() + 30 * 60 * 1000);

      const { prisma, reviewQueue } = createMockPrismaClient({
        reviewQueue: {
          findFirst: jest.fn<any>().mockResolvedValueOnce(null).mockResolvedValueOnce(oldResolved),
        },
      });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);

      const { created } = await runInContext(() =>
        sut.enqueue(
          {
            repo: ref.repoFullName,
            pr: ref.prNumber,
            prTitle,
            sourceCommentUrl: ref.commentUrl,
            sourceCommentId: ref.commentId,
            coderabbitRunId: undefined,
            cooldownUntil: futureCooldownUntil,
            pullRequestId: getUniqueInt(),
            sourceCommentType: undefined,
          },
          prisma as unknown as Prisma.TransactionClient,
        ),
      );

      expect(created).toBe(false);
      expect(reviewQueue.create).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledWith(
        {
          fn: 'EnqueueProbe.recentlyResolved',
          repo: ref.repoFullName,
          pr: ref.prNumber,
          existingUuid: oldResolved.uuid,
          sourceCommentId: ref.commentId,
          elapsedMs: expect.any(Number) as number,
        },
        'Loop detected: same source_comment_id re-enqueued within guard window',
      );
    });

    it('reopens an edited reopenable resolved row even while its cooldown window is still active', async () => {
      const ref = generateReviewRef();
      const resolvedAt = new Date(frozenNow.getTime() - TEN_MINUTES_MS);
      const commentUpdatedAt = new Date(resolvedAt.getTime() + MINUTE_MS);
      const futureCooldownUntil = new Date(frozenNow.getTime() + THIRTY_MINUTES_MS);
      const coderabbitRunId = getUniqueString({ prefix: 'coderabbit-run-' });
      const existingResolved = generateReviewQueueHydrationData({
        repo_full_name: ref.repoFullName,
        pr_number: ref.prNumber,
        status: QueueStatus.resolved,
        resolution: Resolution.StaleComment,
        source_comment_id: ref.commentId,
        resolved_at: resolvedAt,
      });
      const updatedRow = {
        ...existingResolved,
        status: QueueStatus.pending as const,
        resolution: null,
        resolved_at: null,
        source_comment_run_id: coderabbitRunId,
        cooldown_until: futureCooldownUntil,
      };
      const p2002 = new Prisma.PrismaClientKnownRequestError('Unique constraint', { code: 'P2002', clientVersion: '7.8.0' });

      const { prisma, reviewQueue, queueOrder } = createMockPrismaClient({
        reviewQueue: {
          findFirst: jest
            .fn<any>()
            .mockResolvedValueOnce(null)
            .mockResolvedValueOnce(existingResolved)
            .mockResolvedValueOnce(null)
            .mockResolvedValueOnce(null)
            .mockResolvedValueOnce(existingResolved),
          create: jest.fn<any>().mockRejectedValue(p2002),
          update: createResolvedMock(updatedRow),
        },
        queueOrder: { findUnique: createResolvedMock({ queue_item_id: existingResolved.id }) },
      });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);

      const { item: result, created } = await runInContext(() =>
        sut.enqueue(
          {
            repo: ref.repoFullName,
            pr: ref.prNumber,
            prTitle: 'Re-enqueued PR title',
            sourceCommentUrl: ref.commentUrl,
            sourceCommentId: ref.commentId,
            coderabbitRunId,
            commentUpdatedAt,
            cooldownUntil: futureCooldownUntil,
            pullRequestId: getUniqueInt(),
            sourceCommentType: undefined,
          },
          prisma as unknown as Prisma.TransactionClient,
        ),
      );

      expect(reviewQueue.update).toHaveBeenCalledWith({
        where: { id: existingResolved.id },
        data: {
          status: 'pending',
          resolution: null,
          resolved_at: null,
          attempts: 0,
          pr_title: 'Re-enqueued PR title',
          source_comment_run_id: coderabbitRunId,
          cooldown_until: futureCooldownUntil,
          last_skipped_at: null,
          last_skip_reason: null,
          retrigger_skip_count: 0,
        },
      });
      expect(queueOrder.findUnique).toHaveBeenCalledWith({ where: { queue_item_id: existingResolved.id } });
      expect(queueOrder.create).not.toHaveBeenCalled();
      expect(created).toBe(true);
      expect(result).toStrictEqual(updatedRow);
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it('reopens an edited reopenable resolved row even inside the five-minute resolved window', async () => {
      const ref = generateReviewRef();
      const resolvedAt = new Date(frozenNow.getTime() - MINUTE_MS);
      const existingResolved = generateReviewQueueHydrationData({
        repo_full_name: ref.repoFullName,
        pr_number: ref.prNumber,
        status: QueueStatus.resolved,
        resolution: Resolution.Excluded,
        source_comment_id: ref.commentId,
        resolved_at: resolvedAt,
      });
      const updatedRow = {
        ...existingResolved,
        status: QueueStatus.pending as const,
        resolution: null,
        resolved_at: null,
      };
      const p2002 = new Prisma.PrismaClientKnownRequestError('Unique constraint', { code: 'P2002', clientVersion: '7.8.0' });

      const { prisma, reviewQueue, queueOrder } = createMockPrismaClient({
        reviewQueue: {
          findFirst: jest
            .fn<any>()
            .mockResolvedValueOnce(null)
            .mockResolvedValueOnce(existingResolved)
            .mockResolvedValueOnce(null)
            .mockResolvedValueOnce(existingResolved),
          create: jest.fn<any>().mockRejectedValue(p2002),
          update: createResolvedMock(updatedRow),
        },
        queueOrder: { findUnique: createResolvedMock({ queue_item_id: existingResolved.id }) },
      });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);

      const { item: result, created } = await runInContext(() =>
        sut.enqueue(
          {
            repo: ref.repoFullName,
            pr: ref.prNumber,
            prTitle: 'Re-enqueued PR title',
            sourceCommentUrl: ref.commentUrl,
            sourceCommentId: ref.commentId,
            coderabbitRunId: undefined,
            commentUpdatedAt: frozenNow,
            pullRequestId: getUniqueInt(),
            sourceCommentType: undefined,
          },
          prisma as unknown as Prisma.TransactionClient,
        ),
      );

      expect(created).toBe(true);
      expect(result).toStrictEqual(updatedRow);
      expect(reviewQueue.update).toHaveBeenCalledWith({
        where: { id: existingResolved.id },
        data: {
          status: 'pending',
          resolution: null,
          resolved_at: null,
          attempts: 0,
          pr_title: 'Re-enqueued PR title',
          source_comment_run_id: null,
          cooldown_until: null,
          last_skipped_at: null,
          last_skip_reason: null,
          retrigger_skip_count: 0,
        },
      });
      expect(queueOrder.findUnique).toHaveBeenCalledWith({ where: { queue_item_id: existingResolved.id } });
      expect(queueOrder.create).not.toHaveBeenCalled();
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it('does not reopen when the comment was not updated after resolution', async () => {
      const ref = generateReviewRef();
      const resolvedAt = new Date(frozenNow.getTime() - TEN_MINUTES_MS);
      const oldResolved = generateReviewQueueHydrationData({
        repo_full_name: ref.repoFullName,
        pr_number: ref.prNumber,
        status: QueueStatus.resolved,
        resolution: Resolution.Failed,
        source_comment_id: ref.commentId,
        resolved_at: resolvedAt,
      });
      const futureCooldownUntil = new Date(frozenNow.getTime() + THIRTY_MINUTES_MS);

      const { prisma, reviewQueue } = createMockPrismaClient({
        reviewQueue: {
          findFirst: jest.fn<any>().mockResolvedValueOnce(null).mockResolvedValueOnce(oldResolved),
        },
      });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);

      const { item: result, created } = await runInContext(() =>
        sut.enqueue(
          {
            repo: ref.repoFullName,
            pr: ref.prNumber,
            prTitle,
            sourceCommentUrl: ref.commentUrl,
            sourceCommentId: ref.commentId,
            coderabbitRunId: undefined,
            commentUpdatedAt: new Date(resolvedAt.getTime() - MINUTE_MS),
            cooldownUntil: futureCooldownUntil,
            pullRequestId: getUniqueInt(),
            sourceCommentType: undefined,
          },
          prisma as unknown as Prisma.TransactionClient,
        ),
      );

      expect(created).toBe(false);
      expect(result).toStrictEqual(oldResolved);
      expect(reviewQueue.create).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledWith(
        {
          fn: 'EnqueueProbe.recentlyResolved',
          repo: ref.repoFullName,
          pr: ref.prNumber,
          existingUuid: oldResolved.uuid,
          sourceCommentId: ref.commentId,
          elapsedMs: expect.any(Number) as number,
        },
        'Loop detected: same source_comment_id re-enqueued within guard window',
      );
    });

    it('does not reopen when the resolved row is not reopenable', async () => {
      const ref = generateReviewRef();
      const resolvedAt = new Date(frozenNow.getTime() - TEN_MINUTES_MS);
      const oldResolved = generateReviewQueueHydrationData({
        repo_full_name: ref.repoFullName,
        pr_number: ref.prNumber,
        status: QueueStatus.resolved,
        resolution: Resolution.PermanentlyRefused,
        source_comment_id: ref.commentId,
        resolved_at: resolvedAt,
      });
      const futureCooldownUntil = new Date(frozenNow.getTime() + THIRTY_MINUTES_MS);

      const { prisma, reviewQueue } = createMockPrismaClient({
        reviewQueue: {
          findFirst: jest.fn<any>().mockResolvedValueOnce(null).mockResolvedValueOnce(oldResolved),
        },
      });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);

      const { item: result, created } = await runInContext(() =>
        sut.enqueue(
          {
            repo: ref.repoFullName,
            pr: ref.prNumber,
            prTitle,
            sourceCommentUrl: ref.commentUrl,
            sourceCommentId: ref.commentId,
            coderabbitRunId: undefined,
            commentUpdatedAt: frozenNow,
            cooldownUntil: futureCooldownUntil,
            pullRequestId: getUniqueInt(),
            sourceCommentType: undefined,
          },
          prisma as unknown as Prisma.TransactionClient,
        ),
      );

      expect(created).toBe(false);
      expect(result).toStrictEqual(oldResolved);
      expect(reviewQueue.create).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalled();
    });

    it('falls back to 5-minute window guard when cooldownUntil is in the past', async () => {
      const ref = generateReviewRef();
      const pastCooldownUntil = new Date(frozenNow.getTime() - 60 * 60 * 1000);
      const newRow = generateReviewQueueHydrationData({ repo_full_name: ref.repoFullName, pr_number: ref.prNumber, status: QueueStatus.pending });

      const { prisma, reviewQueue, queueOrder } = createMockPrismaClient({
        reviewQueue: {
          findFirst: createResolvedMock(null),
          create: createResolvedMock(newRow),
        },
      });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);

      const pullRequestId = getUniqueInt();
      const { created } = await runInContext(() =>
        sut.enqueue(
          {
            repo: ref.repoFullName,
            pr: ref.prNumber,
            prTitle,
            sourceCommentUrl: ref.commentUrl,
            sourceCommentId: ref.commentId,
            coderabbitRunId: undefined,
            cooldownUntil: pastCooldownUntil,
            pullRequestId,
            sourceCommentType: undefined,
          },
          prisma as unknown as Prisma.TransactionClient,
        ),
      );

      expect(created).toBe(true);
      expect(reviewQueue.create).toHaveBeenCalledWith({
        data: {
          pull_request_id: pullRequestId,
          repo_full_name: ref.repoFullName,
          pr_number: ref.prNumber,
          pr_title: prTitle,
          source_comment_url: ref.commentUrl,
          source_comment_id: ref.commentId,
          source_comment_run_id: null,
          trigger_source: 'scheduler',
          cooldown_until: pastCooldownUntil,
        },
      });
      expect(queueOrder.create).toHaveBeenCalled();
    });

    it('creates a new pending item when the resolved item is outside the guard window', async () => {
      const ref = generateReviewRef();
      const newRow = generateReviewQueueHydrationData({ repo_full_name: ref.repoFullName, pr_number: ref.prNumber, status: QueueStatus.pending });

      const { prisma, reviewQueue, queueOrder } = createMockPrismaClient({
        reviewQueue: {
          findFirst: createResolvedMock(null),
          create: createResolvedMock(newRow),
        },
      });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);

      const pullRequestId = getUniqueInt();
      const { created } = await runInContext(() =>
        sut.enqueue(
          {
            repo: ref.repoFullName,
            pr: ref.prNumber,
            prTitle,
            sourceCommentUrl: ref.commentUrl,
            sourceCommentId: ref.commentId,
            coderabbitRunId: undefined,
            pullRequestId,
            sourceCommentType: undefined,
          },
          prisma as unknown as Prisma.TransactionClient,
        ),
      );

      expect(reviewQueue.create).toHaveBeenCalled();
      expect(queueOrder.create).toHaveBeenCalled();
      expect(created).toBe(true);
    });

    it('re-enqueues a resolved review_completed item when the comment was edited', async () => {
      const ref = generateReviewRef();
      const commentId = getUniqueInt();
      const tenMinAgo = new Date(frozenNow.getTime() - TEN_MINUTES_MS);
      const existingResolved = generateReviewQueueHydrationData({
        repo_full_name: ref.repoFullName,
        pr_number: ref.prNumber,
        source_comment_id: commentId,
        status: QueueStatus.resolved,
        resolution: Resolution.ReviewCompleted,
        created_at: tenMinAgo,
        resolved_at: tenMinAgo,
      });
      const updatedRow = {
        ...existingResolved,
        status: QueueStatus.pending as const,
        resolution: null,
        resolved_at: null,
      };
      const p2002 = new Prisma.PrismaClientKnownRequestError('Unique constraint', { code: 'P2002', clientVersion: '7.8.0' });

      const { prisma, reviewQueue, queueOrder } = createMockPrismaClient({
        reviewQueue: {
          findFirst: jest.fn<any>().mockResolvedValueOnce(null).mockResolvedValueOnce(null).mockResolvedValueOnce(null).mockResolvedValueOnce(existingResolved),
          create: jest.fn<any>().mockRejectedValue(p2002),
          update: createResolvedMock(updatedRow),
        },
        queueOrder: { findUnique: createResolvedMock({ queue_item_id: existingResolved.id }) },
      });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);

      const { item: result, created } = await runInContext(() =>
        sut.enqueue(
          {
            repo: ref.repoFullName,
            pr: ref.prNumber,
            prTitle: 'Re-enqueued PR title',
            sourceCommentUrl: ref.commentUrl,
            sourceCommentId: commentId,
            coderabbitRunId: undefined,
            commentUpdatedAt: frozenNow,
            pullRequestId: getUniqueInt(),
            sourceCommentType: undefined,
          },
          prisma as unknown as Prisma.TransactionClient,
        ),
      );

      expect(reviewQueue.update).toHaveBeenCalledWith({
        where: { id: existingResolved.id },
        data: {
          status: 'pending',
          resolution: null,
          resolved_at: null,
          attempts: 0,
          pr_title: 'Re-enqueued PR title',
          cooldown_until: null,
          last_skipped_at: null,
          last_skip_reason: null,
          retrigger_skip_count: 0,
          source_comment_run_id: null,
        },
      });
      expect(created).toBe(true);
      expect(result).toStrictEqual(updatedRow);
      expect(mapper.fromReviewQueue).toHaveBeenCalledWith(updatedRow);
      const [recordedEvent, recordedTx] = probeEvents.record.mock.lastCall!;
      expect(recordedEvent).toStrictEqual({
        type: 'enqueued',
        repo_full_name: ref.repoFullName,
        pr_number: ref.prNumber,
        correlation_id: correlationId,
        request_id: requestId,
        version,
        payload: {},
      });
      expect(recordedTx).toBe(prisma);
      expect(logger.info).toHaveBeenCalledWith(
        { fn: 'EnqueueProbe.resolvedReEnqueued', repo: ref.repoFullName, pr: ref.prNumber, sourceCommentId: commentId },
        'Resolved item re-enqueued after comment edit',
      );
      expect(queueOrder.findUnique).toHaveBeenCalledWith({ where: { queue_item_id: existingResolved.id } });
      expect(queueOrder.create).not.toHaveBeenCalled();
    });

    it('stores the fresh cooldown on a re-enqueued resolved item', async () => {
      // One extra findFirst(null): the future cooldownUntil triggers the cooldown-resolved lookup before the guard-window lookup.
      const ref = generateReviewRef();
      const commentId = getUniqueInt();
      const tenMinAgo = new Date(frozenNow.getTime() - TEN_MINUTES_MS);
      const futureCooldownUntil = new Date(frozenNow.getTime() + THIRTY_MINUTES_MS);
      const existingResolved = generateReviewQueueHydrationData({
        repo_full_name: ref.repoFullName,
        pr_number: ref.prNumber,
        source_comment_id: commentId,
        status: QueueStatus.resolved,
        resolution: Resolution.ReviewCompleted,
        created_at: tenMinAgo,
        resolved_at: tenMinAgo,
      });
      const updatedRow = {
        ...existingResolved,
        status: QueueStatus.pending as const,
        resolution: null,
        resolved_at: null,
      };
      const p2002 = new Prisma.PrismaClientKnownRequestError('Unique constraint', { code: 'P2002', clientVersion: '7.8.0' });

      const { prisma, reviewQueue } = createMockPrismaClient({
        reviewQueue: {
          findFirst: jest
            .fn<any>()
            .mockResolvedValueOnce(null)
            .mockResolvedValueOnce(null)
            .mockResolvedValueOnce(null)
            .mockResolvedValueOnce(null)
            .mockResolvedValueOnce(existingResolved),
          create: jest.fn<any>().mockRejectedValue(p2002),
          update: createResolvedMock(updatedRow),
        },
        queueOrder: { findUnique: createResolvedMock({ queue_item_id: existingResolved.id }) },
      });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);

      const { created } = await runInContext(() =>
        sut.enqueue(
          {
            repo: ref.repoFullName,
            pr: ref.prNumber,
            prTitle: 'Re-enqueued PR title',
            sourceCommentUrl: ref.commentUrl,
            sourceCommentId: commentId,
            coderabbitRunId: undefined,
            commentUpdatedAt: frozenNow,
            cooldownUntil: futureCooldownUntil,
            pullRequestId: getUniqueInt(),
            sourceCommentType: undefined,
          },
          prisma as unknown as Prisma.TransactionClient,
        ),
      );

      expect(reviewQueue.update).toHaveBeenCalledWith({
        where: { id: existingResolved.id },
        data: {
          status: 'pending',
          resolution: null,
          resolved_at: null,
          attempts: 0,
          pr_title: 'Re-enqueued PR title',
          cooldown_until: futureCooldownUntil,
          last_skipped_at: null,
          last_skip_reason: null,
          retrigger_skip_count: 0,
          source_comment_run_id: null,
        },
      });
      expect(created).toBe(true);
    });

    it('re-enqueues a resolved failed item when the comment was edited', async () => {
      const ref = generateReviewRef();
      const commentId = getUniqueInt();
      const tenMinAgo = new Date(frozenNow.getTime() - TEN_MINUTES_MS);
      const existingResolved = generateReviewQueueHydrationData({
        repo_full_name: ref.repoFullName,
        pr_number: ref.prNumber,
        source_comment_id: commentId,
        status: QueueStatus.resolved,
        resolution: Resolution.Failed,
        created_at: tenMinAgo,
        resolved_at: tenMinAgo,
      });
      const updatedRow = {
        ...existingResolved,
        status: QueueStatus.pending as const,
        resolution: null,
        resolved_at: null,
      };
      const p2002 = new Prisma.PrismaClientKnownRequestError('Unique constraint', { code: 'P2002', clientVersion: '7.8.0' });

      const { prisma, reviewQueue, queueOrder } = createMockPrismaClient({
        reviewQueue: {
          findFirst: jest.fn<any>().mockResolvedValueOnce(null).mockResolvedValueOnce(null).mockResolvedValueOnce(null).mockResolvedValueOnce(existingResolved),
          create: jest.fn<any>().mockRejectedValue(p2002),
          update: createResolvedMock(updatedRow),
        },
        queueOrder: { findUnique: createResolvedMock({ queue_item_id: existingResolved.id }) },
      });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);

      const { item: result, created } = await runInContext(() =>
        sut.enqueue(
          {
            repo: ref.repoFullName,
            pr: ref.prNumber,
            prTitle: 'Re-enqueued PR title',
            sourceCommentUrl: ref.commentUrl,
            sourceCommentId: commentId,
            coderabbitRunId: undefined,
            commentUpdatedAt: frozenNow,
            pullRequestId: getUniqueInt(),
            sourceCommentType: undefined,
          },
          prisma as unknown as Prisma.TransactionClient,
        ),
      );

      expect(reviewQueue.update).toHaveBeenCalledWith({
        where: { id: existingResolved.id },
        data: {
          status: 'pending',
          resolution: null,
          resolved_at: null,
          attempts: 0,
          pr_title: 'Re-enqueued PR title',
          cooldown_until: null,
          last_skipped_at: null,
          last_skip_reason: null,
          retrigger_skip_count: 0,
          source_comment_run_id: null,
        },
      });
      expect(created).toBe(true);
      expect(result).toStrictEqual(updatedRow);
      expect(mapper.fromReviewQueue).toHaveBeenCalledWith(updatedRow);
      expect(queueOrder.findUnique).toHaveBeenCalledWith({ where: { queue_item_id: existingResolved.id } });
      expect(queueOrder.create).not.toHaveBeenCalled();
    });

    it('returns existing resolved item with created:false when the comment was NOT edited', async () => {
      const ref = generateReviewRef();
      const commentId = getUniqueInt();
      const tenMinAgo = new Date(frozenNow.getTime() - TEN_MINUTES_MS);
      const commentUpdatedAt = new Date(tenMinAgo.getTime() - FIVE_MINUTES_MS); // Before resolved_at
      const existingResolved = generateReviewQueueHydrationData({
        repo_full_name: ref.repoFullName,
        pr_number: ref.prNumber,
        source_comment_id: commentId,
        status: QueueStatus.resolved,
        resolution: Resolution.ReviewCompleted,
        created_at: tenMinAgo,
        resolved_at: tenMinAgo,
      });
      const p2002 = new Prisma.PrismaClientKnownRequestError('Unique constraint', { code: 'P2002', clientVersion: '7.8.0' });

      const { prisma, reviewQueue } = createMockPrismaClient({
        reviewQueue: {
          findFirst: jest.fn<any>().mockResolvedValueOnce(null).mockResolvedValueOnce(null).mockResolvedValueOnce(null).mockResolvedValueOnce(existingResolved),
          create: jest.fn<any>().mockRejectedValue(p2002),
        },
      });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);

      const { item: result, created } = await runInContext(() =>
        sut.enqueue(
          {
            repo: ref.repoFullName,
            pr: ref.prNumber,
            prTitle,
            sourceCommentUrl: ref.commentUrl,
            sourceCommentId: commentId,
            coderabbitRunId: undefined,
            commentUpdatedAt,
            pullRequestId: getUniqueInt(),
            sourceCommentType: undefined,
          },
          prisma as unknown as Prisma.TransactionClient,
        ),
      );

      expect(created).toBe(false);
      expect(result).toStrictEqual(existingResolved);
      expect(mapper.fromReviewQueue).toHaveBeenCalledWith(existingResolved);
      expect(reviewQueue.update).not.toHaveBeenCalled();
      expect(logger.debug).toHaveBeenCalledWith(
        { fn: 'EnqueueProbe.resolvedNotEdited', repo: ref.repoFullName, pr: ref.prNumber, sourceCommentId: commentId },
        'Resolved item exists for source comment; comment not edited',
      );
    });

    it('re-enqueues a resolved skipped item and creates queueOrder when comment was edited', async () => {
      const ref = generateReviewRef();
      const commentId = getUniqueInt();
      const tenMinAgo = new Date(frozenNow.getTime() - TEN_MINUTES_MS);
      const existingResolved = generateReviewQueueHydrationData({
        repo_full_name: ref.repoFullName,
        pr_number: ref.prNumber,
        source_comment_id: commentId,
        status: QueueStatus.resolved,
        resolution: Resolution.Skipped,
        created_at: tenMinAgo,
        resolved_at: tenMinAgo,
      });
      const updatedRow = {
        ...existingResolved,
        status: QueueStatus.pending as const,
        resolution: null,
        resolved_at: null,
      };
      const p2002 = new Prisma.PrismaClientKnownRequestError('Unique constraint', { code: 'P2002', clientVersion: '7.8.0' });

      const { prisma, reviewQueue, queueOrder } = createMockPrismaClient({
        reviewQueue: {
          findFirst: jest.fn<any>().mockResolvedValueOnce(null).mockResolvedValueOnce(null).mockResolvedValueOnce(null).mockResolvedValueOnce(existingResolved),
          create: jest.fn<any>().mockRejectedValue(p2002),
          update: createResolvedMock(updatedRow),
        },
        queueOrder: { findUnique: createResolvedMock(null) },
      });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);

      const { item: result, created } = await runInContext(() =>
        sut.enqueue(
          {
            repo: ref.repoFullName,
            pr: ref.prNumber,
            prTitle: 'Re-enqueued PR title',
            sourceCommentUrl: ref.commentUrl,
            sourceCommentId: commentId,
            coderabbitRunId: undefined,
            commentUpdatedAt: frozenNow,
            pullRequestId: getUniqueInt(),
            sourceCommentType: undefined,
          },
          prisma as unknown as Prisma.TransactionClient,
        ),
      );

      expect(reviewQueue.update).toHaveBeenCalledWith({
        where: { id: existingResolved.id },
        data: {
          status: 'pending',
          resolution: null,
          resolved_at: null,
          attempts: 0,
          pr_title: 'Re-enqueued PR title',
          cooldown_until: null,
          last_skipped_at: null,
          last_skip_reason: null,
          retrigger_skip_count: 0,
          source_comment_run_id: null,
        },
      });
      expect(queueOrder.findUnique).toHaveBeenCalledWith({ where: { queue_item_id: existingResolved.id } });
      expect(queueOrder.create).toHaveBeenCalledWith({ data: { queue_item_id: existingResolved.id } });
      expect(created).toBe(true);
      expect(result).toStrictEqual(updatedRow);
      expect(mapper.fromReviewQueue).toHaveBeenCalledWith(updatedRow);
    });

    it('re-enqueues a resolved stale_comment item and keeps its queueOrder row when the comment was edited', async () => {
      const ref = generateReviewRef();
      const commentId = getUniqueInt();
      const tenMinAgo = new Date(frozenNow.getTime() - TEN_MINUTES_MS);
      const coderabbitRunId = getUniqueString({ prefix: 'coderabbit-run-' });
      const pastCooldownUntil = new Date(frozenNow.getTime() - MINUTE_MS);
      const existingResolved = generateReviewQueueHydrationData({
        repo_full_name: ref.repoFullName,
        pr_number: ref.prNumber,
        source_comment_id: commentId,
        status: QueueStatus.resolved,
        resolution: Resolution.StaleComment,
        created_at: tenMinAgo,
        resolved_at: tenMinAgo,
      });
      const updatedRow = {
        ...existingResolved,
        status: QueueStatus.pending as const,
        resolution: null,
        resolved_at: null,
        source_comment_run_id: coderabbitRunId,
        cooldown_until: pastCooldownUntil,
      };
      const p2002 = new Prisma.PrismaClientKnownRequestError('Unique constraint', { code: 'P2002', clientVersion: '7.8.0' });

      const { prisma, reviewQueue, queueOrder } = createMockPrismaClient({
        reviewQueue: {
          findFirst: jest.fn<any>().mockResolvedValueOnce(null).mockResolvedValueOnce(null).mockResolvedValueOnce(null).mockResolvedValueOnce(existingResolved),
          create: jest.fn<any>().mockRejectedValue(p2002),
          update: createResolvedMock(updatedRow),
        },
        queueOrder: { findUnique: createResolvedMock({ queue_item_id: existingResolved.id }) },
      });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);

      const { item: result, created } = await runInContext(() =>
        sut.enqueue(
          {
            repo: ref.repoFullName,
            pr: ref.prNumber,
            prTitle: 'Re-enqueued PR title',
            sourceCommentUrl: ref.commentUrl,
            sourceCommentId: commentId,
            coderabbitRunId,
            commentUpdatedAt: frozenNow,
            cooldownUntil: pastCooldownUntil,
            pullRequestId: getUniqueInt(),
            sourceCommentType: undefined,
          },
          prisma as unknown as Prisma.TransactionClient,
        ),
      );

      expect(reviewQueue.update).toHaveBeenCalledWith({
        where: { id: existingResolved.id },
        data: {
          status: 'pending',
          resolution: null,
          resolved_at: null,
          attempts: 0,
          pr_title: 'Re-enqueued PR title',
          cooldown_until: pastCooldownUntil,
          last_skipped_at: null,
          last_skip_reason: null,
          retrigger_skip_count: 0,
          source_comment_run_id: coderabbitRunId,
        },
      });
      expect(queueOrder.findUnique).toHaveBeenCalledWith({ where: { queue_item_id: existingResolved.id } });
      expect(queueOrder.create).not.toHaveBeenCalled();
      expect(created).toBe(true);
      expect(result).toStrictEqual(updatedRow);
      expect(mapper.fromReviewQueue).toHaveBeenCalledWith(updatedRow);
      expect(logger.info).toHaveBeenCalledWith(
        { fn: 'EnqueueProbe.resolvedReEnqueued', repo: ref.repoFullName, pr: ref.prNumber, sourceCommentId: commentId },
        'Resolved item re-enqueued after comment edit',
      );
    });
  });

  describe('markRetriggered', () => {
    const COMMENT_URL = 'https://github.com/owner/repo/pull/1#issuecomment-123';

    it('marks a pending row retriggered with cooldown', async () => {
      const cooldownUntil = getUniqueDate();
      const row = generateReviewQueueHydrationData({ status: QueueStatus.pending });
      const { prisma, reviewQueue } = createMockPrismaClient({ reviewQueue: { updateMany: createResolvedMock({ count: 1 }) } });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);

      const result = await runInContext(() =>
        sut.markRetriggered(row.id, cooldownUntil, COMMENT_URL, undefined, prisma as unknown as Prisma.TransactionClient),
      );

      expect(reviewQueue.updateMany).toHaveBeenCalledWith({
        where: { id: row.id, status: 'pending' },
        data: { status: 'retriggered', retriggered_at: frozenNow, retrigger_comment_url: COMMENT_URL, run_id: runId, cooldown_until: cooldownUntil },
      });
      expect(result).toBe(true);
      expect(logger.debug).toHaveBeenCalledWith(
        { fn: 'QueueRepository.markRetriggered', id: row.id, cooldownUntil, retriggerCommentUrl: COMMENT_URL, coderabbitRunId: undefined, changed: true },
        'Marked review retriggered',
      );
    });

    it('stores the run ID snapshot on the update when provided', async () => {
      const cooldownUntil = getUniqueDate();
      const coderabbitRunId = getUniqueString({ prefix: 'coderabbit-run-' });
      const row = generateReviewQueueHydrationData({ status: QueueStatus.pending });
      const { prisma, reviewQueue } = createMockPrismaClient({ reviewQueue: { updateMany: createResolvedMock({ count: 1 }) } });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);

      const result = await runInContext(() =>
        sut.markRetriggered(row.id, cooldownUntil, COMMENT_URL, coderabbitRunId, prisma as unknown as Prisma.TransactionClient),
      );

      expect(reviewQueue.updateMany).toHaveBeenCalledWith({
        where: { id: row.id, status: 'pending' },
        data: {
          status: 'retriggered',
          retriggered_at: frozenNow,
          retrigger_comment_url: COMMENT_URL,
          run_id: runId,
          source_comment_run_id: coderabbitRunId,
          cooldown_until: cooldownUntil,
        },
      });
      expect(result).toBe(true);
      expect(logger.debug).toHaveBeenCalledWith(
        { fn: 'QueueRepository.markRetriggered', id: row.id, cooldownUntil, retriggerCommentUrl: COMMENT_URL, coderabbitRunId, changed: true },
        'Marked review retriggered',
      );
    });

    it('returns false when the row is no longer pending', async () => {
      const cooldownUntil = getUniqueDate();
      const row = generateReviewQueueHydrationData({ status: QueueStatus.resolved, resolution: Resolution.Excluded });
      const { prisma, reviewQueue } = createMockPrismaClient({ reviewQueue: { updateMany: createResolvedMock({ count: 0 }) } });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);

      const result = await runInContext(() =>
        sut.markRetriggered(row.id, cooldownUntil, COMMENT_URL, undefined, prisma as unknown as Prisma.TransactionClient),
      );

      expect(reviewQueue.updateMany).toHaveBeenCalledWith({
        where: { id: row.id, status: 'pending' },
        data: { status: 'retriggered', retriggered_at: frozenNow, retrigger_comment_url: COMMENT_URL, run_id: runId, cooldown_until: cooldownUntil },
      });
      expect(result).toBe(false);
      expect(logger.debug).toHaveBeenCalledWith(
        { fn: 'QueueRepository.markRetriggered', id: row.id, cooldownUntil, retriggerCommentUrl: COMMENT_URL, coderabbitRunId: undefined, changed: false },
        'Marked review retriggered',
      );
    });

    it('throws when the context carries no run id', async () => {
      const cooldownUntil = getUniqueDate();
      const { prisma } = createMockPrismaClient();
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);

      await expect(
        sut.markRetriggered(getUniqueInt(), cooldownUntil, COMMENT_URL, undefined, prisma as unknown as Prisma.TransactionClient),
      ).rejects.toBeDetailedError('MISSING_CONTEXT_ATTRIBUTE', {
        message: 'Active execution context is missing the attribute',
        functionName: 'getAttribute',
        details: { key: 'run_id' },
      });
    });

    it('wraps P2025 errors in PrismaRecordNotFoundError', async () => {
      const cooldownUntil = getUniqueDate();
      const p2025 = new Prisma.PrismaClientKnownRequestError('Record not found', { code: 'P2025', clientVersion: '7.8.0' });
      const { prisma } = createMockPrismaClient({
        reviewQueue: { updateMany: jest.fn<any>().mockRejectedValue(p2025) },
      });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);

      await expect(
        runInContext(() => sut.markRetriggered(getUniqueInt(), cooldownUntil, COMMENT_URL, undefined, prisma as unknown as Prisma.TransactionClient)),
      ).rejects.toBeDetailedError('PRISMA_RECORD_NOT_FOUND_P2025', {
        message: "Record not found in table 'ReviewQueue'",
        functionName: 'QueueRepository.markRetriggered',
        details: { tableName: 'ReviewQueue' },
        cause: p2025,
      });
      expect(logger.debug).toHaveBeenCalledWith(
        { fn: 'QueueRepository.markRetriggered', modelName: 'ReviewQueue', prismaCode: 'P2025' },
        'Prisma record not found, throwing typed error',
      );
    });

    it('wraps P2005 errors in PrismaFieldTypeMismatchError', async () => {
      const cooldownUntil = getUniqueDate();
      const p2005 = new Prisma.PrismaClientKnownRequestError('Field type mismatch', { code: 'P2005', clientVersion: '7.8.0' });
      const { prisma } = createMockPrismaClient({
        reviewQueue: { updateMany: jest.fn<any>().mockRejectedValue(p2005) },
      });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);

      await expect(
        runInContext(() => sut.markRetriggered(getUniqueInt(), cooldownUntil, COMMENT_URL, undefined, prisma as unknown as Prisma.TransactionClient)),
      ).rejects.toBeDetailedError('PRISMA_FIELD_TYPE_MISMATCH_P2005', {
        message: "Field type mismatch in table 'ReviewQueue'",
        functionName: 'QueueRepository.markRetriggered',
        details: { tableName: 'ReviewQueue' },
        cause: p2005,
      });
      expect(logger.debug).toHaveBeenCalledWith(
        { fn: 'QueueRepository.markRetriggered', modelName: 'ReviewQueue', prismaCode: 'P2005' },
        'Prisma field type mismatch, throwing typed error',
      );
    });

    it('rethrows unrecognized Prisma errors', async () => {
      const cooldownUntil = getUniqueDate();
      const unrecognizedError = new Prisma.PrismaClientKnownRequestError('Something unexpected', { code: 'P9999', clientVersion: '7.8.0' });
      const { prisma } = createMockPrismaClient({
        reviewQueue: { updateMany: jest.fn<any>().mockRejectedValue(unrecognizedError) },
      });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);

      await expect(
        runInContext(() => sut.markRetriggered(getUniqueInt(), cooldownUntil, COMMENT_URL, undefined, prisma as unknown as Prisma.TransactionClient)),
      ).rejects.toThrow(unrecognizedError);
      expect(logger.warn).toHaveBeenCalledWith(
        { fn: 'QueueRepository.markRetriggered', modelName: 'ReviewQueue', prismaCode: 'P9999', error: unrecognizedError },
        'Unrecognized Prisma error code, rethrowing original',
      );
    });
  });

  describe('markRetriggerSkipped', () => {
    it('records the skip reason and increments the skip count when the row is still pending', async () => {
      const row = generateReviewQueueHydrationData();
      const { prisma, reviewQueue } = createMockPrismaClient({ reviewQueue: { updateMany: createResolvedMock({ count: 1 }) } });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);

      const result = await sut.markRetriggerSkipped(row.id, SkipReason.cooldown, prisma as unknown as Prisma.TransactionClient);

      expect(reviewQueue.updateMany).toHaveBeenCalledWith({
        where: { id: row.id, status: 'pending' },
        data: { last_skipped_at: frozenNow, last_skip_reason: 'cooldown', retrigger_skip_count: { increment: 1 } },
      });
      expect(result).toBe(true);
      expect(logger.debug).toHaveBeenCalledWith(
        { fn: 'QueueRepository.markRetriggerSkipped', id: row.id, reason: 'cooldown', changed: true },
        'Marked review retrigger skipped',
      );
    });

    it('returns false when the row is no longer pending (status changed after selection)', async () => {
      const row = generateReviewQueueHydrationData();
      const { prisma, reviewQueue } = createMockPrismaClient({ reviewQueue: { updateMany: createResolvedMock({ count: 0 }) } });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);

      const result = await sut.markRetriggerSkipped(row.id, SkipReason.cooldown, prisma as unknown as Prisma.TransactionClient);

      expect(reviewQueue.updateMany).toHaveBeenCalledWith({
        where: { id: row.id, status: 'pending' },
        data: { last_skipped_at: frozenNow, last_skip_reason: 'cooldown', retrigger_skip_count: { increment: 1 } },
      });
      expect(result).toBe(false);
      expect(logger.debug).toHaveBeenCalledWith(
        { fn: 'QueueRepository.markRetriggerSkipped', id: row.id, reason: 'cooldown', changed: false },
        'Marked review retrigger skipped',
      );
    });
  });

  describe('markResolved', () => {
    it('updates the row to resolved', async () => {
      const row = generateReviewQueueHydrationData({ status: QueueStatus.resolved });
      const { prisma, reviewQueue } = createMockPrismaClient({ reviewQueue: { update: createResolvedMock(row) } });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);
      const result = await sut.markResolved(row.id, Resolution.Failed, prisma as unknown as Prisma.TransactionClient);
      expect(reviewQueue.update).toHaveBeenCalledWith({
        where: { id: row.id },
        data: { status: 'resolved', resolution: 'failed', resolved_at: frozenNow },
      });
      expect(result).toStrictEqual(row);
      expect(mapper.fromReviewQueue).toHaveBeenCalledWith(row);
      expect(logger.debug).toHaveBeenCalledWith({ fn: 'QueueRepository.markResolved', id: row.id, resolution: 'failed' }, 'Marked review resolved');
    });

    it('wraps P2025 errors in PrismaRecordNotFoundError', async () => {
      const p2025 = new Prisma.PrismaClientKnownRequestError('Record not found', { code: 'P2025', clientVersion: '7.8.0' });
      const { prisma, reviewQueue: _reviewQueue } = createMockPrismaClient({
        reviewQueue: { update: jest.fn<any>().mockRejectedValue(p2025) },
      });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);

      await expect(sut.markResolved(getUniqueInt(), Resolution.Failed, prisma as unknown as Prisma.TransactionClient)).rejects.toBeDetailedError(
        'PRISMA_RECORD_NOT_FOUND_P2025',
        {
          message: "Record not found in table 'ReviewQueue'",
          functionName: 'QueueRepository.markResolved',
          details: { tableName: 'ReviewQueue' },
          cause: p2025,
        },
      );
      expect(logger.debug).toHaveBeenCalledWith(
        { fn: 'QueueRepository.markResolved', modelName: 'ReviewQueue', prismaCode: 'P2025' },
        'Prisma record not found, throwing typed error',
      );
    });
  });

  describe('markResolvedIfStillRetriggered', () => {
    it('returns true and logs when the row is still retriggered', async () => {
      const id = getUniqueInt();
      const { prisma, reviewQueue } = createMockPrismaClient({
        reviewQueue: { updateMany: createResolvedMock({ count: 1 }) },
      });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);

      const result = await sut.markResolvedIfStillRetriggered(id, Resolution.ReviewCompleted, prisma as unknown as Prisma.TransactionClient);

      expect(reviewQueue.updateMany).toHaveBeenCalledWith({
        where: { id, status: 'retriggered' },
        data: { status: 'resolved', resolution: 'review_completed', resolved_at: frozenNow },
      });
      expect(result).toBe(true);
      expect(logger.debug).toHaveBeenCalledWith(
        { fn: 'QueueRepository.markResolvedIfStillRetriggered', id, resolution: 'review_completed', changed: true },
        'Marked review resolved if still retriggered',
      );
    });

    it('returns false when the row is no longer retriggered (lost the race)', async () => {
      const id = getUniqueInt();
      const { prisma, reviewQueue } = createMockPrismaClient({
        reviewQueue: { updateMany: createResolvedMock({ count: 0 }) },
      });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);

      const result = await sut.markResolvedIfStillRetriggered(id, Resolution.ReviewCompleted, prisma as unknown as Prisma.TransactionClient);

      expect(reviewQueue.updateMany).toHaveBeenCalledWith({
        where: { id, status: 'retriggered' },
        data: { status: 'resolved', resolution: 'review_completed', resolved_at: frozenNow },
      });
      expect(result).toBe(false);
      expect(logger.debug).toHaveBeenCalledWith(
        { fn: 'QueueRepository.markResolvedIfStillRetriggered', id, resolution: 'review_completed', changed: false },
        'Marked review resolved if still retriggered',
      );
    });
  });

  describe('adoptRunIfStillRetriggered', () => {
    it('adopts the run in place and restarts the clock when the row still carries the expected run', async () => {
      const id = getUniqueInt();
      const expectedRunId = getUuid();
      const adoptedRunId = getUuid();
      const { prisma, reviewQueue } = createMockPrismaClient({
        reviewQueue: { updateMany: createResolvedMock({ count: 1 }) },
      });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);

      const result = await sut.adoptRunIfStillRetriggered(id, expectedRunId, adoptedRunId, prisma as unknown as Prisma.TransactionClient);

      expect(reviewQueue.updateMany).toHaveBeenCalledWith({
        where: { id, status: 'retriggered', source_comment_run_id: expectedRunId },
        data: { source_comment_run_id: adoptedRunId, retriggered_at: frozenNow },
      });
      expect(result).toBe(true);
      expect(logger.debug).toHaveBeenCalledWith(
        { fn: 'QueueRepository.adoptRunIfStillRetriggered', id, expectedRunId, adoptedRunId, changed: true },
        'Adopted run on retriggered item',
      );
    });

    it('returns false when a newer run replaced the expected run (delayed adoption)', async () => {
      const id = getUniqueInt();
      const expectedRunId = getUuid();
      const adoptedRunId = getUuid();
      const { prisma, reviewQueue } = createMockPrismaClient({
        reviewQueue: { updateMany: createResolvedMock({ count: 0 }) },
      });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);

      const result = await sut.adoptRunIfStillRetriggered(id, expectedRunId, adoptedRunId, prisma as unknown as Prisma.TransactionClient);

      expect(reviewQueue.updateMany).toHaveBeenCalledWith({
        where: { id, status: 'retriggered', source_comment_run_id: expectedRunId },
        data: { source_comment_run_id: adoptedRunId, retriggered_at: frozenNow },
      });
      expect(result).toBe(false);
      expect(logger.debug).toHaveBeenCalledWith(
        { fn: 'QueueRepository.adoptRunIfStillRetriggered', id, expectedRunId, adoptedRunId, changed: false },
        'Adopted run on retriggered item',
      );
    });

    it('matches a null stored run when no expected run is known', async () => {
      const id = getUniqueInt();
      const adoptedRunId = getUuid();
      const { prisma, reviewQueue } = createMockPrismaClient({
        reviewQueue: { updateMany: createResolvedMock({ count: 1 }) },
      });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);

      const result = await sut.adoptRunIfStillRetriggered(id, undefined, adoptedRunId, prisma as unknown as Prisma.TransactionClient);

      expect(reviewQueue.updateMany).toHaveBeenCalledWith({
        where: { id, status: 'retriggered', source_comment_run_id: null },
        data: { source_comment_run_id: adoptedRunId, retriggered_at: frozenNow },
      });
      expect(result).toBe(true);
    });

    it('reopens a stale retriggered item as pending when a push re-edits a review_skipped comment', async () => {
      const ref = generateReviewRef();
      const runId = getUniqueString({ prefix: 'run-' });
      const pullRequestId = getUniqueInt();
      const recentRetriggered = generateReviewQueueHydrationData({
        repo_full_name: ref.repoFullName,
        pr_number: ref.prNumber,
        status: QueueStatus.retriggered,
        source_comment_id: ref.commentId,
        retriggered_at: new Date(frozenNow.getTime() - LOOKBACK_MS - STALE_MARGIN_MS),
      });

      const { prisma, reviewQueue, queueOrder, pullRequest } = createMockPrismaClient({
        reviewQueue: { findFirst: createResolvedMock(recentRetriggered), updateMany: createResolvedMock({ count: 1 }) },
        pullRequest: { findUnique: createResolvedMock({ head_sha: 'sha-new', reviewed_head_sha: 'sha-old' }) },
        queueOrder: { findUnique: createResolvedMock(null), create: createResolvedMock({}) },
      });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);

      const { item: result, created } = await runInContext(() =>
        sut.enqueue(
          {
            repo: ref.repoFullName,
            pr: ref.prNumber,
            prTitle,
            sourceCommentUrl: ref.commentUrl,
            sourceCommentId: ref.commentId,
            coderabbitRunId: runId,
            commentUpdatedAt: new Date(),
            cooldownUntil: undefined,
            sourceCommentType: CodeRabbitCommentType.review_skipped,
            pullRequestId,
          },
          prisma as unknown as Prisma.TransactionClient,
        ),
      );
      const expectedReopened: ReviewQueue = {
        ...recentRetriggered,
        status: QueueStatus.pending,
        pr_title: prTitle,
        source_comment_run_id: runId,
        cooldown_until: null,
      };

      expect(pullRequest.findUnique).toHaveBeenCalledWith({ where: { id: pullRequestId } });
      expect(reviewQueue.updateMany).toHaveBeenCalledWith({
        where: { id: recentRetriggered.id, status: 'retriggered' },
        data: {
          status: 'pending',
          resolution: null,
          resolved_at: null,
          pr_title: prTitle,
          source_comment_run_id: runId,
          cooldown_until: null,
          last_skipped_at: null,
          last_skip_reason: null,
          retrigger_skip_count: 0,
        },
      });
      expect(queueOrder.findUnique).toHaveBeenCalledWith({ where: { queue_item_id: recentRetriggered.id } });
      expect(queueOrder.create).toHaveBeenCalledWith({ data: { queue_item_id: recentRetriggered.id } });
      expect(reviewQueue.create).not.toHaveBeenCalled();
      expect(created).toBe(true);
      expect(result).toStrictEqual(expectedReopened);
      expect(mapper.fromReviewQueue).toHaveBeenCalledWith(expectedReopened);
      expect(logger.info).toHaveBeenCalledWith(
        {
          fn: 'EnqueueProbe.staleRetriggeredReopened',
          repo: ref.repoFullName,
          pr: ref.prNumber,
          queueItemId: recentRetriggered.id,
          coderabbit_run_id: runId,
        },
        'Stale retriggered item reopened as pending after a post-push re-edit',
      );
    });

    it('does not reopen when the PR head already matches the reviewed head', async () => {
      const ref = generateReviewRef();
      const pullRequestId = getUniqueInt();
      const recentRetriggered = generateReviewQueueHydrationData({
        repo_full_name: ref.repoFullName,
        pr_number: ref.prNumber,
        status: QueueStatus.retriggered,
        source_comment_id: ref.commentId,
        retriggered_at: new Date(frozenNow.getTime() - LOOKBACK_MS - STALE_MARGIN_MS),
      });

      const { prisma, reviewQueue, pullRequest } = createMockPrismaClient({
        reviewQueue: { findFirst: createResolvedMock(recentRetriggered) },
        pullRequest: { findUnique: createResolvedMock({ head_sha: 'sha-same', reviewed_head_sha: 'sha-same' }) },
      });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);

      const { item: result, created } = await runInContext(() =>
        sut.enqueue(
          {
            repo: ref.repoFullName,
            pr: ref.prNumber,
            prTitle,
            sourceCommentUrl: ref.commentUrl,
            sourceCommentId: ref.commentId,
            coderabbitRunId: undefined,
            cooldownUntil: undefined,
            sourceCommentType: CodeRabbitCommentType.review_skipped,
            pullRequestId,
          },
          prisma as unknown as Prisma.TransactionClient,
        ),
      );

      expect(pullRequest.findUnique).toHaveBeenCalledWith({ where: { id: pullRequestId } });
      expect(reviewQueue.updateMany).not.toHaveBeenCalled();
      expect(created).toBe(false);
      expect(result).toStrictEqual(recentRetriggered);
      expect(mapper.fromReviewQueue).toHaveBeenCalledWith(recentRetriggered);
    });

    it('does not reopen when the item was retriggered within the lookback window', async () => {
      const ref = generateReviewRef();
      const pullRequestId = getUniqueInt();
      const recentRetriggered = generateReviewQueueHydrationData({
        repo_full_name: ref.repoFullName,
        pr_number: ref.prNumber,
        status: QueueStatus.retriggered,
        source_comment_id: ref.commentId,
        retriggered_at: frozenNow,
      });

      const { prisma, reviewQueue, pullRequest } = createMockPrismaClient({
        reviewQueue: { findFirst: createResolvedMock(recentRetriggered) },
        pullRequest: { findUnique: createResolvedMock({ head_sha: 'sha-new', reviewed_head_sha: 'sha-old' }) },
      });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);

      const { item: result, created } = await runInContext(() =>
        sut.enqueue(
          {
            repo: ref.repoFullName,
            pr: ref.prNumber,
            prTitle,
            sourceCommentUrl: ref.commentUrl,
            sourceCommentId: ref.commentId,
            coderabbitRunId: undefined,
            cooldownUntil: undefined,
            sourceCommentType: CodeRabbitCommentType.review_skipped,
            pullRequestId,
          },
          prisma as unknown as Prisma.TransactionClient,
        ),
      );

      expect(pullRequest.findUnique).toHaveBeenCalledWith({ where: { id: pullRequestId } });
      expect(reviewQueue.updateMany).not.toHaveBeenCalled();
      expect(created).toBe(false);
      expect(result).toStrictEqual(recentRetriggered);
      expect(mapper.fromReviewQueue).toHaveBeenCalledWith(recentRetriggered);
    });

    it('does not fetch the pull request when the comment is not a review_skipped skip', async () => {
      const ref = generateReviewRef();
      const recentRetriggered = generateReviewQueueHydrationData({
        repo_full_name: ref.repoFullName,
        pr_number: ref.prNumber,
        status: QueueStatus.retriggered,
        source_comment_id: ref.commentId,
        retriggered_at: new Date(frozenNow.getTime() - LOOKBACK_MS - STALE_MARGIN_MS),
      });

      const { prisma, reviewQueue, pullRequest } = createMockPrismaClient({
        reviewQueue: { findFirst: createResolvedMock(recentRetriggered) },
      });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);

      const { item: result, created } = await runInContext(() =>
        sut.enqueue(
          {
            repo: ref.repoFullName,
            pr: ref.prNumber,
            prTitle,
            sourceCommentUrl: ref.commentUrl,
            sourceCommentId: ref.commentId,
            coderabbitRunId: undefined,
            cooldownUntil: undefined,
            sourceCommentType: CodeRabbitCommentType.review_limited,
            pullRequestId: getUniqueInt(),
          },
          prisma as unknown as Prisma.TransactionClient,
        ),
      );

      expect(pullRequest.findUnique).not.toHaveBeenCalled();
      expect(reviewQueue.updateMany).not.toHaveBeenCalled();
      expect(created).toBe(false);
      expect(result).toStrictEqual(recentRetriggered);
      expect(mapper.fromReviewQueue).toHaveBeenCalledWith(recentRetriggered);
    });

    it('does not reopen when the pull request row is missing', async () => {
      const ref = generateReviewRef();
      const recentRetriggered = generateReviewQueueHydrationData({
        repo_full_name: ref.repoFullName,
        pr_number: ref.prNumber,
        status: QueueStatus.retriggered,
        source_comment_id: ref.commentId,
        retriggered_at: new Date(frozenNow.getTime() - LOOKBACK_MS - STALE_MARGIN_MS),
      });

      const { prisma, reviewQueue, pullRequest } = createMockPrismaClient({
        reviewQueue: { findFirst: createResolvedMock(recentRetriggered) },
        pullRequest: { findUnique: createResolvedMock(null) },
      });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);

      const { item: result, created } = await runInContext(() =>
        sut.enqueue(
          {
            repo: ref.repoFullName,
            pr: ref.prNumber,
            prTitle,
            sourceCommentUrl: ref.commentUrl,
            sourceCommentId: ref.commentId,
            coderabbitRunId: undefined,
            cooldownUntil: undefined,
            sourceCommentType: CodeRabbitCommentType.review_skipped,
            pullRequestId: getUniqueInt(),
          },
          prisma as unknown as Prisma.TransactionClient,
        ),
      );

      expect(pullRequest.findUnique).toHaveBeenCalled();
      expect(reviewQueue.updateMany).not.toHaveBeenCalled();
      expect(created).toBe(false);
      expect(result).toStrictEqual(recentRetriggered);
      expect(mapper.fromReviewQueue).toHaveBeenCalledWith(recentRetriggered);
    });

    it('does not reopen when the PR head shas are unknown', async () => {
      const ref = generateReviewRef();
      const recentRetriggered = generateReviewQueueHydrationData({
        repo_full_name: ref.repoFullName,
        pr_number: ref.prNumber,
        status: QueueStatus.retriggered,
        source_comment_id: ref.commentId,
        retriggered_at: new Date(frozenNow.getTime() - LOOKBACK_MS - STALE_MARGIN_MS),
      });

      const { prisma, reviewQueue, pullRequest } = createMockPrismaClient({
        reviewQueue: { findFirst: createResolvedMock(recentRetriggered) },
        pullRequest: { findUnique: createResolvedMock({ head_sha: null, reviewed_head_sha: null }) },
      });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);

      const { item: result, created } = await runInContext(() =>
        sut.enqueue(
          {
            repo: ref.repoFullName,
            pr: ref.prNumber,
            prTitle,
            sourceCommentUrl: ref.commentUrl,
            sourceCommentId: ref.commentId,
            coderabbitRunId: undefined,
            cooldownUntil: undefined,
            sourceCommentType: CodeRabbitCommentType.review_skipped,
            pullRequestId: getUniqueInt(),
          },
          prisma as unknown as Prisma.TransactionClient,
        ),
      );

      expect(pullRequest.findUnique).toHaveBeenCalled();
      expect(reviewQueue.updateMany).not.toHaveBeenCalled();
      expect(created).toBe(false);
      expect(result).toStrictEqual(recentRetriggered);
      expect(mapper.fromReviewQueue).toHaveBeenCalledWith(recentRetriggered);
    });

    it('reopens with a null run and the provided cooldown when the re-edit carries no run', async () => {
      const ref = generateReviewRef();
      const pullRequestId = getUniqueInt();
      const cooldownUntil = getUniqueDate();
      const recentRetriggered = generateReviewQueueHydrationData({
        repo_full_name: ref.repoFullName,
        pr_number: ref.prNumber,
        status: QueueStatus.retriggered,
        source_comment_id: ref.commentId,
        retriggered_at: new Date(frozenNow.getTime() - LOOKBACK_MS - STALE_MARGIN_MS),
      });

      const { prisma, reviewQueue } = createMockPrismaClient({
        reviewQueue: { findFirst: createResolvedMock(recentRetriggered), updateMany: createResolvedMock({ count: 1 }) },
        pullRequest: { findUnique: createResolvedMock({ head_sha: 'sha-new', reviewed_head_sha: 'sha-old' }) },
      });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);

      const { item: result, created } = await runInContext(() =>
        sut.enqueue(
          {
            repo: ref.repoFullName,
            pr: ref.prNumber,
            prTitle,
            sourceCommentUrl: ref.commentUrl,
            sourceCommentId: ref.commentId,
            coderabbitRunId: undefined,
            commentUpdatedAt: new Date(),
            cooldownUntil,
            sourceCommentType: CodeRabbitCommentType.review_skipped,
            pullRequestId,
          },
          prisma as unknown as Prisma.TransactionClient,
        ),
      );
      const expectedReopened: ReviewQueue = {
        ...recentRetriggered,
        status: QueueStatus.pending,
        pr_title: prTitle,
        source_comment_run_id: null,
        cooldown_until: cooldownUntil,
      };

      expect(reviewQueue.updateMany).toHaveBeenCalledWith({
        where: { id: recentRetriggered.id, status: 'retriggered' },
        data: {
          status: 'pending',
          resolution: null,
          resolved_at: null,
          pr_title: prTitle,
          source_comment_run_id: null,
          cooldown_until: cooldownUntil,
          last_skipped_at: null,
          last_skip_reason: null,
          retrigger_skip_count: 0,
        },
      });
      expect(created).toBe(true);
      expect(result).toStrictEqual(expectedReopened);
      expect(mapper.fromReviewQueue).toHaveBeenCalledWith(expectedReopened);
    });

    it('falls back to adoption when the reopen loses the race', async () => {
      const ref = generateReviewRef();
      const runId = getUniqueString({ prefix: 'run-' });
      const pullRequestId = getUniqueInt();
      const recentRetriggered = generateReviewQueueHydrationData({
        repo_full_name: ref.repoFullName,
        pr_number: ref.prNumber,
        status: QueueStatus.retriggered,
        source_comment_id: ref.commentId,
        retriggered_at: new Date(frozenNow.getTime() - LOOKBACK_MS - STALE_MARGIN_MS),
      });

      const { prisma, reviewQueue, queueOrder, pullRequest } = createMockPrismaClient({
        reviewQueue: { findFirst: createResolvedMock(recentRetriggered), updateMany: createResolvedMock({ count: 0 }) },
        pullRequest: { findUnique: createResolvedMock({ head_sha: 'sha-new', reviewed_head_sha: 'sha-old' }) },
      });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);

      const { item: result, created } = await runInContext(() =>
        sut.enqueue(
          {
            repo: ref.repoFullName,
            pr: ref.prNumber,
            prTitle,
            sourceCommentUrl: ref.commentUrl,
            sourceCommentId: ref.commentId,
            coderabbitRunId: runId,
            commentUpdatedAt: new Date(),
            cooldownUntil: undefined,
            sourceCommentType: CodeRabbitCommentType.review_skipped,
            pullRequestId,
          },
          prisma as unknown as Prisma.TransactionClient,
        ),
      );

      expect(pullRequest.findUnique).toHaveBeenCalledWith({ where: { id: pullRequestId } });
      expect(reviewQueue.updateMany).toHaveBeenNthCalledWith(1, {
        where: { id: recentRetriggered.id, status: 'retriggered' },
        data: {
          status: 'pending',
          resolution: null,
          resolved_at: null,
          pr_title: prTitle,
          source_comment_run_id: runId,
          cooldown_until: null,
          last_skipped_at: null,
          last_skip_reason: null,
          retrigger_skip_count: 0,
        },
      });
      expect(reviewQueue.updateMany).toHaveBeenNthCalledWith(2, {
        where: { id: recentRetriggered.id, status: 'retriggered' },
        data: { source_comment_run_id: runId, retriggered_at: frozenNow },
      });
      expect(queueOrder.findUnique).not.toHaveBeenCalled();
      expect(created).toBe(false);
      expect(result).toStrictEqual(recentRetriggered);
      expect(mapper.fromReviewQueue).toHaveBeenCalledWith(recentRetriggered);
    });
  });

  describe('reopenStaleRetriggered', () => {
    it('reopens a still-retriggered item as pending and ensures a queueOrder row', async () => {
      const id = getUniqueInt();
      const runId = getUuid();
      const { prisma, reviewQueue, queueOrder } = createMockPrismaClient({
        reviewQueue: { updateMany: createResolvedMock({ count: 1 }) },
        queueOrder: { findUnique: jest.fn<any>().mockResolvedValue(null), create: createResolvedMock({}) },
      });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);

      const result = await sut.reopenStaleRetriggered(
        id,
        { prTitle, coderabbitRunId: runId, cooldownUntil: undefined },
        prisma as unknown as Prisma.TransactionClient,
      );

      expect(reviewQueue.updateMany).toHaveBeenCalledWith({
        where: { id, status: 'retriggered' },
        data: {
          status: 'pending',
          resolution: null,
          resolved_at: null,
          pr_title: prTitle,
          source_comment_run_id: runId,
          cooldown_until: null,
          last_skipped_at: null,
          last_skip_reason: null,
          retrigger_skip_count: 0,
        },
      });
      expect(queueOrder.findUnique).toHaveBeenCalledWith({ where: { queue_item_id: id } });
      expect(queueOrder.create).toHaveBeenCalledWith({ data: { queue_item_id: id } });
      expect(result).toBe(true);
      expect(logger.debug).toHaveBeenCalledWith(
        { fn: 'QueueRepository.reopenStaleRetriggered', id, changed: true },
        'Reopened stale retriggered item as pending',
      );
    });

    it('returns false when the item is no longer retriggered (lost race)', async () => {
      const id = getUniqueInt();
      const { prisma, queueOrder } = createMockPrismaClient({
        reviewQueue: { updateMany: createResolvedMock({ count: 0 }) },
      });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);

      const result = await sut.reopenStaleRetriggered(
        id,
        { prTitle, coderabbitRunId: undefined, cooldownUntil: undefined },
        prisma as unknown as Prisma.TransactionClient,
      );

      expect(result).toBe(false);
      expect(queueOrder.findUnique).not.toHaveBeenCalled();
      expect(logger.debug).toHaveBeenCalledWith(
        { fn: 'QueueRepository.reopenStaleRetriggered', id, changed: false },
        'Stale retriggered item already moved on; skipping reopen',
      );
    });

    it('reuses an existing queueOrder row and clears cooldown via the provided value', async () => {
      const id = getUniqueInt();
      const runId = getUuid();
      const cooldownUntil = getUniqueDate();
      const { prisma, reviewQueue, queueOrder } = createMockPrismaClient({
        reviewQueue: { updateMany: createResolvedMock({ count: 1 }) },
        queueOrder: { findUnique: createResolvedMock({ queue_item_id: id }) },
      });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);

      const result = await sut.reopenStaleRetriggered(id, { prTitle, coderabbitRunId: runId, cooldownUntil }, prisma as unknown as Prisma.TransactionClient);

      expect(reviewQueue.updateMany).toHaveBeenCalledWith({
        where: { id, status: 'retriggered' },
        data: {
          status: 'pending',
          resolution: null,
          resolved_at: null,
          pr_title: prTitle,
          source_comment_run_id: runId,
          cooldown_until: cooldownUntil,
          last_skipped_at: null,
          last_skip_reason: null,
          retrigger_skip_count: 0,
        },
      });
      expect(queueOrder.create).not.toHaveBeenCalled();
      expect(result).toBe(true);
    });
  });

  describe('markResolvedByUuid', () => {
    it('finds by UUID, marks the row resolved, and logs the event', async () => {
      const commentUrl = 'https://gh/c/retriggered-123';
      const row = generateReviewQueueHydrationData({ status: QueueStatus.retriggered, retrigger_comment_url: commentUrl });
      const completedRow = { ...row, status: QueueStatus.resolved, resolution: Resolution.ReviewCompleted, resolved_at: frozenNow };
      const { prisma, reviewQueue } = createMockPrismaClient({
        reviewQueue: { update: createResolvedMock(completedRow) },
      });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);

      const result = await sut.markResolvedByUuid(row.uuid, Resolution.ReviewCompleted, prisma as unknown as Prisma.TransactionClient);

      expect(reviewQueue.update).toHaveBeenCalledWith({
        where: { uuid: row.uuid },
        data: { status: 'resolved', resolution: 'review_completed', resolved_at: frozenNow },
      });
      expect(result).toStrictEqual(completedRow);
      expect(mapper.fromReviewQueue).toHaveBeenCalledWith(completedRow);
      expect(logger.debug).toHaveBeenCalledWith(
        { fn: 'MarkQueueItemReviewedProbe.queueItemMarkedReviewed', uuid: row.uuid, id: row.id },
        'Marked review reviewed by UUID',
      );
    });

    it('handles null retrigger_comment_url', async () => {
      const row = generateReviewQueueHydrationData({ status: QueueStatus.retriggered, retrigger_comment_url: null });
      const completedRow = { ...row, status: QueueStatus.resolved, resolution: Resolution.ReviewCompleted, resolved_at: frozenNow };
      const { prisma } = createMockPrismaClient({
        reviewQueue: { update: createResolvedMock(completedRow) },
      });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);

      const result = await sut.markResolvedByUuid(row.uuid, Resolution.ReviewCompleted, prisma as unknown as Prisma.TransactionClient);

      expect(result).toStrictEqual(completedRow);
      expect(mapper.fromReviewQueue).toHaveBeenCalledWith(completedRow);
    });

    it('returns undefined when UUID is not found', async () => {
      const { prisma } = createMockPrismaClient({
        reviewQueue: {
          update: jest.fn<any>().mockRejectedValue(new Prisma.PrismaClientKnownRequestError('Record not found', { code: 'P2025', clientVersion: '7.8.0' })),
        },
      });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);

      const result = await sut.markResolvedByUuid('missing-uuid', Resolution.ReviewCompleted, prisma as unknown as Prisma.TransactionClient);

      expect(result).toBeUndefined();
      expect(logger.warn).toHaveBeenCalledWith(
        { fn: 'MarkQueueItemReviewedProbe.queueItemNotFound', uuid: 'missing-uuid' },
        'Queue item not found for mark-reviewed',
      );
    });

    it('rethrows non-PrismaRecordNotFoundError errors from the update', async () => {
      const genericError = new Error('DB down');
      const { prisma } = createMockPrismaClient({
        reviewQueue: { update: jest.fn<any>().mockRejectedValue(genericError) },
      });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);

      await expect(sut.markResolvedByUuid('some-uuid', Resolution.ReviewCompleted, prisma as unknown as Prisma.TransactionClient)).rejects.toThrow('DB down');
    });

    it('wraps in a transaction when called without tx', async () => {
      const row = generateReviewQueueHydrationData({ status: QueueStatus.retriggered });
      const completedRow = { ...row, status: QueueStatus.resolved, resolution: Resolution.ReviewCompleted, resolved_at: frozenNow };
      const { prisma } = createMockPrismaClient({
        reviewQueue: { update: createResolvedMock(completedRow) },
      });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);

      const result = await sut.markResolvedByUuid(row.uuid, Resolution.ReviewCompleted);

      expect(prisma.$transaction).toHaveBeenCalled();
      expect(result).toStrictEqual(completedRow);
      expect(mapper.fromReviewQueue).toHaveBeenCalledWith(completedRow);
      expect(logger.debug).toHaveBeenCalledWith(
        { fn: 'MarkQueueItemReviewedProbe.queueItemMarkedReviewed', uuid: row.uuid, id: row.id },
        'Marked review reviewed by UUID',
      );
    });
  });

  describe('reschedule', () => {
    it('updates attempts and source comment, logs, and returns updated item', async () => {
      const row = generateReviewQueueHydrationData();
      const { prisma, reviewQueue } = createMockPrismaClient({
        reviewQueue: { update: createResolvedMock(row) },
      });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);
      const commentId = getUniqueInt();
      const commentUrl = getUniqueString({ prefix: 'https://gh/c/' });

      const result = await sut.reschedule(row.id, { commentId, commentUrl }, undefined, prisma as unknown as Prisma.TransactionClient);

      expect(reviewQueue.update).toHaveBeenCalledWith({
        where: { id: row.id },
        data: {
          attempts: { increment: 1 },
          source_comment_id: commentId,
          source_comment_url: commentUrl,
          source_comment_run_id: null,
          retriggered_at: frozenNow,
        },
      });
      expect(result.id).toBe(row.id);
      expect(logger.debug).toHaveBeenCalledWith({ fn: 'QueueRepository.reschedule', id: row.id }, 'Rescheduled review');
    });

    it('passes a concrete original source comment URL through to the update data', async () => {
      const row = generateReviewQueueHydrationData();
      const { prisma, reviewQueue } = createMockPrismaClient({
        reviewQueue: { update: createResolvedMock(row) },
      });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);
      const commentId = getUniqueInt();
      const commentUrl = getUniqueString({ prefix: 'https://gh/c/' });
      const originalSourceCommentUrl = getUniqueString({ prefix: 'https://github.com/' });

      const result = await sut.reschedule(row.id, { commentId, commentUrl }, originalSourceCommentUrl, prisma as unknown as Prisma.TransactionClient);

      expect(reviewQueue.update).toHaveBeenCalledWith({
        where: { id: row.id },
        data: {
          attempts: { increment: 1 },
          source_comment_id: commentId,
          source_comment_url: commentUrl,
          source_comment_run_id: null,
          original_source_comment_url: originalSourceCommentUrl,
          retriggered_at: frozenNow,
        },
      });
      expect(result.id).toBe(row.id);
      expect(logger.debug).toHaveBeenCalledWith({ fn: 'QueueRepository.reschedule', id: row.id }, 'Rescheduled review');
    });

    it('stores the run ID from the replacement comment in the update data', async () => {
      const row = generateReviewQueueHydrationData();
      const { prisma, reviewQueue } = createMockPrismaClient({
        reviewQueue: { update: createResolvedMock(row) },
      });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);
      const commentId = getUniqueInt();
      const commentUrl = getUniqueString({ prefix: 'https://gh/c/' });
      const runId = getUniqueString({ prefix: 'run-' });

      const result = await sut.reschedule(row.id, { commentId, commentUrl, coderabbitRunId: runId }, undefined, prisma as unknown as Prisma.TransactionClient);

      expect(reviewQueue.update).toHaveBeenCalledWith({
        where: { id: row.id },
        data: {
          attempts: { increment: 1 },
          source_comment_id: commentId,
          source_comment_url: commentUrl,
          source_comment_run_id: runId,
          retriggered_at: frozenNow,
        },
      });
      expect(result.id).toBe(row.id);
      expect(logger.debug).toHaveBeenCalledWith({ fn: 'QueueRepository.reschedule', id: row.id }, 'Rescheduled review');
    });

    it('wraps P2025 errors in PrismaRecordNotFoundError', async () => {
      const p2025 = new Prisma.PrismaClientKnownRequestError('Record not found', { code: 'P2025', clientVersion: '7.8.0' });
      const { prisma, reviewQueue: _reviewQueue } = createMockPrismaClient({
        reviewQueue: { update: jest.fn<any>().mockRejectedValue(p2025) },
      });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);

      await expect(
        sut.reschedule(
          getUniqueInt(),
          { commentId: getUniqueInt(), commentUrl: getUniqueString({ prefix: 'https://gh/c/' }) },
          undefined,
          prisma as unknown as Prisma.TransactionClient,
        ),
      ).rejects.toBeDetailedError('PRISMA_RECORD_NOT_FOUND_P2025', {
        message: "Record not found in table 'ReviewQueue'",
        functionName: 'QueueRepository.reschedule',
        details: { tableName: 'ReviewQueue' },
        cause: p2025,
      });
      expect(logger.debug).toHaveBeenCalledWith(
        { fn: 'QueueRepository.reschedule', modelName: 'ReviewQueue', prismaCode: 'P2025' },
        'Prisma record not found, throwing typed error',
      );
    });

    it('marks current item as resolved when source_comment_id collides with an existing resolved row', async () => {
      const row = generateReviewQueueHydrationData();
      const commentId = getUniqueInt();
      const commentUrl = getUniqueString({ prefix: 'https://gh/c/' });
      const existingResolved = generateReviewQueueHydrationData({ status: QueueStatus.resolved, source_comment_id: commentId });
      const p2002 = new Prisma.PrismaClientKnownRequestError('Unique constraint', { code: 'P2002', clientVersion: '7.8.0' });

      const { prisma, reviewQueue } = createMockPrismaClient({
        reviewQueue: {
          update: jest.fn<any>().mockRejectedValueOnce(p2002).mockResolvedValueOnce({}),
          findFirst: createResolvedMock(existingResolved),
        },
      });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);

      const result = await sut.reschedule(row.id, { commentId, commentUrl }, undefined, prisma as unknown as Prisma.TransactionClient);

      expect(reviewQueue.update).toHaveBeenCalledTimes(2);
      expect(reviewQueue.update).toHaveBeenNthCalledWith(2, {
        where: { id: row.id },
        data: { status: 'resolved', resolution: 'review_completed', resolved_at: frozenNow },
      });
      expect(result).toStrictEqual(existingResolved);
      expect(mapper.fromReviewQueue).toHaveBeenCalledWith(existingResolved);
      expect(logger.info).toHaveBeenCalledWith(
        { fn: 'QueueRepository.reschedule', id: row.id, existingId: existingResolved.id, sourceCommentId: commentId },
        'Reschedule collision: source_comment_id already exists on a resolved row; marking current item as resolved',
      );
    });

    it('rethrows PrismaUniqueConstraintViolationError when findFirst returns a non-resolved row', async () => {
      const row = generateReviewQueueHydrationData();
      const commentId = getUniqueInt();
      const commentUrl = getUniqueString({ prefix: 'https://gh/c/' });
      const p2002 = new Prisma.PrismaClientKnownRequestError('Unique constraint', { code: 'P2002', clientVersion: '7.8.0' });
      const nonResolvedRow = generateReviewQueueHydrationData({ status: QueueStatus.pending, source_comment_id: commentId });

      const { prisma } = createMockPrismaClient({
        reviewQueue: {
          update: jest.fn<any>().mockRejectedValueOnce(p2002),
          findFirst: createResolvedMock(nonResolvedRow),
        },
      });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);

      await expect(sut.reschedule(row.id, { commentId, commentUrl }, undefined, prisma as unknown as Prisma.TransactionClient)).rejects.toBeDetailedError(
        'PRISMA_UNIQUE_CONSTRAINT_VIOLATION_P2002',
        {
          message: "Unique constraint violation in table 'ReviewQueue'",
          functionName: 'QueueRepository.reschedule',
          details: { tableName: 'ReviewQueue' },
          cause: p2002,
        },
      );
      expect(logger.error).toHaveBeenCalledWith(
        {
          fn: 'QueueRepository.reschedule',
          id: row.id,
          sourceCommentId: commentId,
          error: expect.any(PrismaUniqueConstraintViolationError) as PrismaUniqueConstraintViolationError,
        },
        'Reschedule failed with no existing row to recover; rethrowing',
      );
    });

    it('rethrows PrismaUniqueConstraintViolationError when no existing row has the conflicting source_comment_id', async () => {
      const row = generateReviewQueueHydrationData();
      const commentId = getUniqueInt();
      const commentUrl = getUniqueString({ prefix: 'https://gh/c/' });
      const p2002 = new Prisma.PrismaClientKnownRequestError('Unique constraint', { code: 'P2002', clientVersion: '7.8.0' });

      const { prisma } = createMockPrismaClient({
        reviewQueue: {
          update: jest.fn<any>().mockRejectedValueOnce(p2002),
          findFirst: createResolvedMock(null),
        },
      });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);

      await expect(sut.reschedule(row.id, { commentId, commentUrl }, undefined, prisma as unknown as Prisma.TransactionClient)).rejects.toBeDetailedError(
        'PRISMA_UNIQUE_CONSTRAINT_VIOLATION_P2002',
        {
          message: "Unique constraint violation in table 'ReviewQueue'",
          functionName: 'QueueRepository.reschedule',
          details: { tableName: 'ReviewQueue' },
          cause: p2002,
        },
      );
      expect(logger.error).toHaveBeenCalledWith(
        {
          fn: 'QueueRepository.reschedule',
          id: row.id,
          sourceCommentId: commentId,
          error: expect.any(PrismaUniqueConstraintViolationError) as PrismaUniqueConstraintViolationError,
        },
        'Reschedule failed with no existing row to recover; rethrowing',
      );
    });
  });

  describe('backoff', () => {
    it('increments attempts, logs, and returns updated item', async () => {
      const row = generateReviewQueueHydrationData();
      const { prisma, reviewQueue } = createMockPrismaClient({
        reviewQueue: { update: createResolvedMock(row) },
      });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);

      const result = await sut.backoff(row.id, prisma as unknown as Prisma.TransactionClient);

      expect(reviewQueue.update).toHaveBeenCalledWith({
        where: { id: row.id },
        data: { attempts: { increment: 1 }, status: 'retriggered', retriggered_at: frozenNow },
      });
      expect(result.id).toBe(row.id);
      expect(logger.debug).toHaveBeenCalledWith({ fn: 'QueueRepository.backoff', id: row.id }, 'Backoff applied');
    });

    it('wraps P2025 errors in PrismaRecordNotFoundError', async () => {
      const p2025 = new Prisma.PrismaClientKnownRequestError('Record not found', { code: 'P2025', clientVersion: '7.8.0' });
      const { prisma, reviewQueue: _reviewQueue } = createMockPrismaClient({
        reviewQueue: { update: jest.fn<any>().mockRejectedValue(p2025) },
      });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);

      await expect(sut.backoff(getUniqueInt(), prisma as unknown as Prisma.TransactionClient)).rejects.toBeDetailedError('PRISMA_RECORD_NOT_FOUND_P2025', {
        message: "Record not found in table 'ReviewQueue'",
        functionName: 'QueueRepository.backoff',
        details: { tableName: 'ReviewQueue' },
        cause: p2025,
      });
      expect(logger.debug).toHaveBeenCalledWith(
        { fn: 'QueueRepository.backoff', modelName: 'ReviewQueue', prismaCode: 'P2025' },
        'Prisma record not found, throwing typed error',
      );
    });
  });

  describe('getRetriggeredQueue', () => {
    it('returns all retriggered items sorted by retriggered_at', async () => {
      const rows = [
        generateReviewQueueHydrationData({ status: QueueStatus.retriggered }),
        generateReviewQueueHydrationData({ status: QueueStatus.retriggered }),
      ];
      const { prisma, reviewQueue } = createMockPrismaClient({ reviewQueue: { findMany: createResolvedMock(rows) } });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);
      const result = await sut.getRetriggeredQueue();
      expect(reviewQueue.findMany).toHaveBeenCalledWith({
        where: { status: 'retriggered' },
        orderBy: { retriggered_at: 'asc' },
      });
      expect(result).toStrictEqual(rows);
      expect(mapper.fromReviewQueue).toHaveBeenCalledTimes(rows.length);
      expect(logger.debug).toHaveBeenCalledWith({ fn: 'QueueRepository.getRetriggeredQueue', count: 2 }, 'Fetched retriggered queue');
    });
  });

  describe('resolveStaleRetriggered', () => {
    it('resolves retriggered items older than maxAgeMs', async () => {
      const { prisma, reviewQueue } = createMockPrismaClient({
        reviewQueue: { updateMany: createResolvedMock({ count: 2 }) },
      });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);
      const maxAgeMs = 1000;

      const result = await sut.resolveStaleRetriggered(maxAgeMs, prisma as unknown as Prisma.TransactionClient);

      expect(reviewQueue.updateMany).toHaveBeenCalledWith({
        where: { status: 'retriggered', retriggered_at: { lt: new Date(frozenNow.getTime() - maxAgeMs) } },
        data: { status: 'resolved', resolution: 'failed', resolved_at: frozenNow },
      });
      expect(result).toBe(2);
    });

    it('returns 0 when no stale items exist', async () => {
      const { prisma, reviewQueue } = createMockPrismaClient({
        reviewQueue: { updateMany: createResolvedMock({ count: 0 }) },
      });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);

      const result = await sut.resolveStaleRetriggered(1000, prisma as unknown as Prisma.TransactionClient);

      expect(reviewQueue.updateMany).toHaveBeenCalled();
      expect(result).toBe(0);
    });
  });

  describe('getOldestPending', () => {
    it('returns the oldest pending item', async () => {
      const row = generateReviewQueueHydrationData({ status: QueueStatus.pending });
      const { prisma, reviewQueue } = createMockPrismaClient({ reviewQueue: { findFirst: createResolvedMock(row) } });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);
      const result = await sut.getOldestPending();
      expect(reviewQueue.findFirst).toHaveBeenCalledWith({
        where: { status: 'pending' },
        orderBy: { id: 'asc' },
      });
      expect(result).toStrictEqual(row);
      expect(mapper.fromReviewQueue).toHaveBeenCalledWith(row);
      expect(logger.debug).toHaveBeenCalledWith({ fn: 'QueueRepository.getOldestPending', found: true }, 'Fetched oldest pending item');
    });

    it('returns undefined when no pending items exist', async () => {
      const { prisma } = createMockPrismaClient({ reviewQueue: { findFirst: createResolvedMock(null) } });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);
      const result = await sut.getOldestPending();
      expect(result).toBeUndefined();
      expect(logger.debug).toHaveBeenCalledWith({ fn: 'QueueRepository.getOldestPending', found: false }, 'Fetched oldest pending item');
    });
  });

  describe('enqueue error paths', () => {
    it('logs warning and rethrows when a non-P2002 error occurs', async () => {
      const ref = generateReviewRef();
      const networkError = new Error('Connection lost');
      const { prisma, reviewQueue: _reviewQueue } = createMockPrismaClient({
        reviewQueue: { findFirst: createResolvedMock(null), create: jest.fn<any>().mockRejectedValue(networkError) },
      });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);

      await expect(() =>
        sut.enqueue(
          {
            repo: ref.repoFullName,
            pr: ref.prNumber,
            prTitle,
            sourceCommentUrl: ref.commentUrl,
            sourceCommentId: ref.commentId,
            coderabbitRunId: undefined,
            pullRequestId: getUniqueInt(),
            sourceCommentType: undefined,
          },
          prisma as unknown as Prisma.TransactionClient,
        ),
      ).rejects.toThrow('Connection lost');

      expect(logger.warn).toHaveBeenCalledWith(
        { fn: 'QueueRepository.enqueue', repo: ref.repoFullName, pr: ref.prNumber, error: networkError },
        'Enqueue failed; rethrowing',
      );
    });

    it('logs warning and rethrows when P2002 fires but no pending row exists', async () => {
      const ref = generateReviewRef();
      const p2002 = new Prisma.PrismaClientKnownRequestError('Unique constraint', { code: 'P2002', clientVersion: '7.8.0' });
      const { prisma, reviewQueue: _reviewQueue } = createMockPrismaClient({
        reviewQueue: { create: jest.fn<any>().mockRejectedValue(p2002), findFirst: createResolvedMock(null) },
      });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);

      await expect(() =>
        sut.enqueue(
          {
            repo: ref.repoFullName,
            pr: ref.prNumber,
            prTitle,
            sourceCommentUrl: ref.commentUrl,
            sourceCommentId: ref.commentId,
            coderabbitRunId: undefined,
            pullRequestId: getUniqueInt(),
            sourceCommentType: undefined,
          },
          prisma as unknown as Prisma.TransactionClient,
        ),
      ).rejects.toThrow('Unique constraint');

      expect(logger.warn).toHaveBeenCalledWith(
        { fn: 'QueueRepository.enqueue', repo: ref.repoFullName, pr: ref.prNumber, error: expect.any(PrismaUniqueConstraintViolationError) },
        'Enqueue failed; rethrowing',
      );
    });
  });

  describe('getActiveQueue', () => {
    it('returns pending and retriggered items ordered by id', async () => {
      const rows = [generateReviewQueueHydrationData({ status: QueueStatus.pending }), generateReviewQueueHydrationData({ status: QueueStatus.retriggered })];
      const { prisma, reviewQueue } = createMockPrismaClient({ reviewQueue: { findMany: createResolvedMock(rows) } });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);

      const result = await sut.getActiveQueue();

      expect(reviewQueue.findMany).toHaveBeenCalledWith({ where: { status: { in: ['pending', 'retriggered'] } }, orderBy: { id: 'asc' } });
      expect(result).toHaveLength(2);
      expect(logger.debug).toHaveBeenCalledWith({ fn: 'QueueRepository.getActiveQueue', count: 2 }, 'Fetched active queue');
    });
  });

  describe('getResolvedStaleCommentQueue', () => {
    it('returns resolved stale_comment items ordered by id', async () => {
      const rows = [
        generateReviewQueueHydrationData({ status: QueueStatus.resolved, resolution: Resolution.StaleComment }),
        generateReviewQueueHydrationData({ status: QueueStatus.resolved, resolution: Resolution.StaleComment }),
      ];
      const { prisma, reviewQueue } = createMockPrismaClient({ reviewQueue: { findMany: createResolvedMock(rows) } });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);

      const result = await sut.getResolvedStaleCommentQueue();

      expect(reviewQueue.findMany).toHaveBeenCalledWith({ where: { status: 'resolved', resolution: 'stale_comment' }, orderBy: { id: 'asc' } });
      expect(result).toHaveLength(2);
      expect(logger.debug).toHaveBeenCalledWith({ fn: 'QueueRepository.getResolvedStaleCommentQueue', count: 2 }, 'Fetched resolved stale-comment items');
    });
  });

  describe('getPendingQueue', () => {
    it('returns pending items ordered by id', async () => {
      const rows = [generateReviewQueueHydrationData({ status: QueueStatus.pending }), generateReviewQueueHydrationData({ status: QueueStatus.pending })];
      const { prisma, reviewQueue } = createMockPrismaClient({ reviewQueue: { findMany: createResolvedMock(rows) } });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);

      const result = await sut.getPendingQueue();

      expect(reviewQueue.findMany).toHaveBeenCalledWith({ where: { status: 'pending' }, orderBy: { id: 'asc' } });
      expect(result).toHaveLength(2);
      expect(logger.debug).toHaveBeenCalledWith({ fn: 'QueueRepository.getPendingQueue', count: 2 }, 'Fetched pending queue');
    });
  });

  describe('getAll', () => {
    it('returns paginated items with total count', async () => {
      const rows = [generateReviewQueueHydrationData(), generateReviewQueueHydrationData()];
      const { prisma, reviewQueue } = createMockPrismaClient({
        reviewQueue: { findMany: createResolvedMock(rows), count: jest.fn<any>().mockResolvedValue(5) },
      });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);

      const result = await sut.getAll(0, 10);

      expect(reviewQueue.findMany).toHaveBeenCalledWith({ orderBy: { id: 'asc' }, skip: 0, take: 10 });
      expect(result.items).toHaveLength(2);
      expect(result.total).toBe(5);
      expect(logger.debug).toHaveBeenCalledWith({ fn: 'QueueRepository.getAll', count: 2, total: 5 }, 'Fetched all queue items');
    });
  });

  describe('getCountsByStatus', () => {
    it('returns counts keyed by QueueStatus, initializing missing statuses to 0', async () => {
      const { pendingCnt, retriggeredCnt, resolvedCnt } = getUniqueIntsNamed(['pendingCnt', 'retriggeredCnt', 'resolvedCnt']);
      const rows = [
        { status: QueueStatus.pending, _count: { status: pendingCnt } },
        { status: QueueStatus.retriggered, _count: { status: retriggeredCnt } },
        { status: QueueStatus.resolved, _count: { status: resolvedCnt } },
      ];

      const { prisma, reviewQueue } = createMockPrismaClient({
        reviewQueue: { groupBy: createResolvedMock(rows) },
      });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);

      const result = await sut.getCountsByStatus();

      expect(reviewQueue.groupBy).toHaveBeenCalledWith({
        by: ['status'],
        _count: { status: true },
      });
      expect(result).toStrictEqual({
        pending: pendingCnt,
        retriggered: retriggeredCnt,
        resolved: resolvedCnt,
      });
      expect(logger.debug).toHaveBeenCalledWith(
        {
          fn: 'QueueRepository.getCountsByStatus',
          counts: {
            pending: pendingCnt,
            retriggered: retriggeredCnt,
            resolved: resolvedCnt,
          },
        },
        'Fetched queue counts by status',
      );
    });
  });

  describe('getSkippedItems', () => {
    it('returns resolved skipped items ordered by created_at desc, limited to 50', async () => {
      const rows = [
        generateReviewQueueHydrationData({ status: QueueStatus.resolved, resolution: Resolution.Skipped }),
        generateReviewQueueHydrationData({ status: QueueStatus.resolved, resolution: Resolution.Skipped }),
      ];
      const { prisma, reviewQueue } = createMockPrismaClient({ reviewQueue: { findMany: createResolvedMock(rows) } });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);

      const result = await sut.getSkippedItems();

      expect(reviewQueue.findMany).toHaveBeenCalledWith({
        where: { status: 'resolved', resolution: 'skipped' },
        orderBy: { created_at: 'desc' },
        take: 50,
      });
      expect(result).toStrictEqual(rows);
      expect(mapper.fromReviewQueue).toHaveBeenCalledTimes(rows.length);
      expect(logger.debug).toHaveBeenCalledWith({ fn: 'QueueRepository.getSkippedItems', count: 2 }, 'Fetched skipped items');
    });

    it('returns empty array when no skipped items exist', async () => {
      const { prisma, reviewQueue } = createMockPrismaClient({ reviewQueue: { findMany: createResolvedMock([]) } });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);

      const result = await sut.getSkippedItems();

      expect(reviewQueue.findMany).toHaveBeenCalledWith({
        where: { status: 'resolved', resolution: 'skipped' },
        orderBy: { created_at: 'desc' },
        take: 50,
      });
      expect(result).toHaveLength(0);
      expect(logger.debug).toHaveBeenCalledWith({ fn: 'QueueRepository.getSkippedItems', count: 0 }, 'Fetched skipped items');
    });
  });

  describe('incrementAttempts', () => {
    it('updates the attempts column via the transaction client', async () => {
      const id = getUniqueInt();
      const attempts = getUniqueInt();
      const { prisma, reviewQueue } = createMockPrismaClient({
        reviewQueue: {
          update: createResolvedMock({}),
        },
      });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);

      await sut.incrementAttempts(id, attempts, prisma as unknown as Prisma.TransactionClient);

      expect(reviewQueue.update).toHaveBeenCalledWith({
        where: { id },
        data: { attempts },
      });
    });
  });

  describe('getActivityList', () => {
    it('returns items ordered by the event-only activity timestamp with id desc tie-break', async () => {
      const since = getUniqueDate();
      const row1 = generateReviewQueueHydrationData({ status: QueueStatus.retriggered });
      const row2 = generateReviewQueueHydrationData({ status: QueueStatus.retriggered });
      const queryRawUnsafe = jest
        .fn<any>()
        .mockResolvedValueOnce([{ count: 2 }])
        .mockResolvedValueOnce([{ id: row2.id }, { id: row1.id }]);
      const { prisma, reviewQueue } = createMockPrismaClient({
        $queryRawUnsafe: queryRawUnsafe,
        reviewQueue: { findMany: createResolvedMock([row1, row2]) },
      });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);

      const result = await sut.getActivityList(since, 0, 50);

      expect(result.total).toBe(2);
      expect(result.items.map((item) => item.id)).toStrictEqual([row2.id, row1.id]);
      expect(mapper.fromReviewQueue).toHaveBeenNthCalledWith(1, row2);
      expect(mapper.fromReviewQueue).toHaveBeenNthCalledWith(2, row1);
      expect(queryRawUnsafe).toHaveBeenNthCalledWith(1, expect.toEqualIgnoringWhitespace(ACTIVITY_LIST_COUNT_SQL), toSqlDateTime(since));
      expect(queryRawUnsafe).toHaveBeenNthCalledWith(2, expect.toEqualIgnoringWhitespace(ACTIVITY_LIST_IDS_SQL), toSqlDateTime(since), 50, 0);
      expect(reviewQueue.findMany).toHaveBeenCalledWith({ where: { id: { in: [row2.id, row1.id] } } });
      expect(logger.debug).toHaveBeenCalledWith(
        { fn: 'QueueRepository.getActivityList', since, skip: 0, take: 50, count: 2, total: 2 },
        'Fetched activity list',
      );
    });

    it('respects skip and take for pagination', async () => {
      const since = getUniqueDate();
      const row1 = generateReviewQueueHydrationData({ status: QueueStatus.retriggered });
      const row2 = generateReviewQueueHydrationData({ status: QueueStatus.retriggered });
      const queryRawUnsafe = jest
        .fn<any>()
        .mockResolvedValueOnce([{ count: 4 }])
        .mockResolvedValueOnce([{ id: row1.id }, { id: row2.id }]);
      const { prisma, reviewQueue } = createMockPrismaClient({
        $queryRawUnsafe: queryRawUnsafe,
        reviewQueue: { findMany: createResolvedMock([row2, row1]) },
      });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);

      const result = await sut.getActivityList(since, 1, 2);

      expect(result.total).toBe(4);
      expect(result.items.map((item) => item.id)).toStrictEqual([row1.id, row2.id]);
      expect(queryRawUnsafe).toHaveBeenNthCalledWith(1, expect.toEqualIgnoringWhitespace(ACTIVITY_LIST_COUNT_SQL), toSqlDateTime(since));
      expect(queryRawUnsafe).toHaveBeenNthCalledWith(2, expect.toEqualIgnoringWhitespace(ACTIVITY_LIST_IDS_SQL), toSqlDateTime(since), 2, 1);
      expect(reviewQueue.findMany).toHaveBeenCalledWith({ where: { id: { in: [row1.id, row2.id] } } });
      expect(logger.debug).toHaveBeenCalledWith(
        { fn: 'QueueRepository.getActivityList', since, skip: 1, take: 2, count: 2, total: 4 },
        'Fetched activity list',
      );
    });

    it('returns an empty page without reading rows when no id matches since', async () => {
      const since = getUniqueDate();
      const queryRawUnsafe = jest
        .fn<any>()
        .mockResolvedValueOnce([{ count: 0 }])
        .mockResolvedValueOnce([]);
      const { prisma, reviewQueue } = createMockPrismaClient({
        $queryRawUnsafe: queryRawUnsafe,
        reviewQueue: { findMany: jest.fn<any>() },
      });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);

      const result = await sut.getActivityList(since, 0, 50);

      expect(result).toStrictEqual({ items: [], total: 0 });
      expect(reviewQueue.findMany).not.toHaveBeenCalled();
      expect(queryRawUnsafe).toHaveBeenNthCalledWith(2, expect.toEqualIgnoringWhitespace(ACTIVITY_LIST_IDS_SQL), toSqlDateTime(since), 50, 0);
      expect(logger.debug).toHaveBeenCalledWith(
        { fn: 'QueueRepository.getActivityList', since, skip: 0, take: 50, count: 0, total: 0 },
        'Fetched activity list',
      );
    });
  });

  describe('findBySourceCommentId', () => {
    it('returns the QueueItem when a matching row exists', async () => {
      const row = generateReviewQueueHydrationData();
      const { prisma, reviewQueue } = createMockPrismaClient({ reviewQueue: { findFirst: createResolvedMock(row) } });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);

      const result = await sut.findBySourceCommentId(row.source_comment_id);

      expect(reviewQueue.findFirst).toHaveBeenCalledWith({ where: { source_comment_id: row.source_comment_id } });
      expect(result).toStrictEqual(row);
      expect(mapper.fromReviewQueue).toHaveBeenCalledWith(row);
    });

    it('returns undefined when no matching row exists', async () => {
      const { prisma, reviewQueue } = createMockPrismaClient({ reviewQueue: { findFirst: createResolvedMock(null) } });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);
      const commentId = getUniqueInt();

      const result = await sut.findBySourceCommentId(commentId);

      expect(result).toBeUndefined();
      expect(reviewQueue.findFirst).toHaveBeenCalledWith({ where: { source_comment_id: commentId } });
    });

    it('maps null timestamps to undefined', async () => {
      const row = generateReviewQueueHydrationData({ retriggered_at: null, failed_at: null, reviewed_at: null });
      const { prisma } = createMockPrismaClient({ reviewQueue: { findFirst: createResolvedMock(row) } });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);

      const result = await sut.findBySourceCommentId(row.source_comment_id);

      expect(result).toStrictEqual(row);
      expect(mapper.fromReviewQueue).toHaveBeenCalledWith(row);
    });
  });

  describe('existsByPullRequestId', () => {
    it('returns false when no queue items exist for the pull request', async () => {
      const pullRequestId = getUniqueInt();
      const { prisma, reviewQueue } = createMockPrismaClient({
        reviewQueue: { count: createResolvedMock(0) },
      });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);

      const result = await sut.existsByPullRequestId(pullRequestId);

      expect(reviewQueue.count).toHaveBeenCalledWith({ where: { pull_request_id: pullRequestId } });
      expect(result).toBe(false);
      expect(logger.debug).toHaveBeenCalledWith(
        { fn: 'QueueRepository.existsByPullRequestId', pullRequestId, exists: false },
        'Checked queue existence by pull request',
      );
    });

    it('returns true when a queue item exists for the pull request', async () => {
      const pullRequestId = getUniqueInt();
      const { prisma } = createMockPrismaClient({
        reviewQueue: { count: createResolvedMock(1) },
      });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);

      const result = await sut.existsByPullRequestId(pullRequestId);

      expect(result).toBe(true);
      expect(logger.debug).toHaveBeenCalledWith(
        { fn: 'QueueRepository.existsByPullRequestId', pullRequestId, exists: true },
        'Checked queue existence by pull request',
      );
    });
  });

  describe('markResolvedByPullRequestId', () => {
    it('resolves every active item of the pull request and returns the changed count', async () => {
      const pullRequestId = getUniqueInt();
      const { prisma, reviewQueue } = createMockPrismaClient({
        reviewQueue: { updateMany: createResolvedMock({ count: 2 }) },
      });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);

      const result = await sut.markResolvedByPullRequestId(pullRequestId, Resolution.PermanentlyRefused, prisma as unknown as Prisma.TransactionClient);

      expect(reviewQueue.updateMany).toHaveBeenCalledWith({
        where: { pull_request_id: pullRequestId, status: { in: ['pending', 'retriggered'] } },
        data: { status: 'resolved', resolution: 'permanently_refused', resolved_at: frozenNow },
      });
      expect(result).toBe(2);
      expect(logger.debug).toHaveBeenCalledWith(
        { fn: 'QueueRepository.markResolvedByPullRequestId', pullRequestId, resolution: 'permanently_refused', changed: 2 },
        'Resolved active queue items of a pull request',
      );
    });

    it('returns 0 when the pull request has no active items', async () => {
      const pullRequestId = getUniqueInt();
      const { prisma, reviewQueue } = createMockPrismaClient({
        reviewQueue: { updateMany: createResolvedMock({ count: 0 }) },
      });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);

      const result = await sut.markResolvedByPullRequestId(pullRequestId, Resolution.PermanentlyRefused, prisma as unknown as Prisma.TransactionClient);

      expect(reviewQueue.updateMany).toHaveBeenCalledWith({
        where: { pull_request_id: pullRequestId, status: { in: ['pending', 'retriggered'] } },
        data: { status: 'resolved', resolution: 'permanently_refused', resolved_at: frozenNow },
      });
      expect(result).toBe(0);
      expect(logger.debug).toHaveBeenCalledWith(
        { fn: 'QueueRepository.markResolvedByPullRequestId', pullRequestId, resolution: 'permanently_refused', changed: 0 },
        'Resolved active queue items of a pull request',
      );
    });
  });

  describe('createResolved', () => {
    it('creates a resolved row from the comment data and logs', async () => {
      const row = generateReviewQueueHydrationData({ status: QueueStatus.resolved, resolution: Resolution.PermanentlyRefused });
      const ref = generateReviewRef();
      const pullRequestId = getUniqueInt();
      const sourceCommentId = getUniqueInt();
      const prTitle = getUniqueString({ prefix: 'pr-title-' });
      const sourceCommentUrl = getUniqueString({ prefix: 'https://gh/' });
      const coderabbitRunId = getUniqueString({ prefix: 'coderabbit-run-' });
      const { prisma, reviewQueue } = createMockPrismaClient({ reviewQueue: { create: createResolvedMock(row) } });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);

      const result = await sut.createResolved(
        {
          repo: ref.repoFullName,
          pr: ref.prNumber,
          prTitle,
          sourceCommentUrl,
          sourceCommentId,
          pullRequestId,
          coderabbitRunId,
          resolution: Resolution.PermanentlyRefused,
        },
        prisma as unknown as Prisma.TransactionClient,
      );

      expect(reviewQueue.create).toHaveBeenCalledWith({
        data: {
          pull_request_id: pullRequestId,
          repo_full_name: ref.repoFullName,
          pr_number: ref.prNumber,
          pr_title: prTitle,
          source_comment_url: sourceCommentUrl,
          source_comment_id: sourceCommentId,
          source_comment_run_id: coderabbitRunId,
          trigger_source: 'scheduler',
          status: 'resolved',
          resolution: 'permanently_refused',
          resolved_at: frozenNow,
        },
      });
      expect(result).toStrictEqual(row);
      expect(mapper.fromReviewQueue).toHaveBeenCalledWith(row);
      expect(logger.debug).toHaveBeenCalledWith(
        { fn: 'QueueRepository.createResolved', id: row.id, resolution: 'permanently_refused' },
        'Created resolved queue item',
      );
    });

    it('stores a null run id when the comment carries none', async () => {
      const row = generateReviewQueueHydrationData({ status: QueueStatus.resolved, resolution: Resolution.Excluded });
      const ref = generateReviewRef();
      const pullRequestId = getUniqueInt();
      const sourceCommentId = getUniqueInt();
      const prTitle = getUniqueString({ prefix: 'pr-title-' });
      const sourceCommentUrl = getUniqueString({ prefix: 'https://gh/' });
      const { prisma, reviewQueue } = createMockPrismaClient({ reviewQueue: { create: createResolvedMock(row) } });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);

      await sut.createResolved(
        {
          repo: ref.repoFullName,
          pr: ref.prNumber,
          prTitle,
          sourceCommentUrl,
          sourceCommentId,
          pullRequestId,
          coderabbitRunId: undefined,
          resolution: Resolution.Excluded,
        },
        prisma as unknown as Prisma.TransactionClient,
      );

      expect(reviewQueue.create).toHaveBeenCalledWith({
        data: {
          pull_request_id: pullRequestId,
          repo_full_name: ref.repoFullName,
          pr_number: ref.prNumber,
          pr_title: prTitle,
          source_comment_url: sourceCommentUrl,
          source_comment_id: sourceCommentId,
          source_comment_run_id: null,
          trigger_source: 'scheduler',
          status: 'resolved',
          resolution: 'excluded',
          resolved_at: frozenNow,
        },
      });
    });

    it('reuses the existing row for the same source comment instead of colliding on the unique index', async () => {
      const ref = generateReviewRef();
      const pullRequestId = getUniqueInt();
      const sourceCommentId = getUniqueInt();
      const existing = generateReviewQueueHydrationData({
        source_comment_id: sourceCommentId,
        status: QueueStatus.resolved,
        resolution: Resolution.StaleComment,
      });
      const reused = { ...existing, resolution: Resolution.PermanentlyRefused };
      const { prisma, reviewQueue } = createMockPrismaClient({
        reviewQueue: { findFirst: createResolvedMock(existing), update: createResolvedMock(reused) },
      });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);

      const result = await sut.createResolved(
        {
          repo: ref.repoFullName,
          pr: ref.prNumber,
          prTitle: getUniqueString({ prefix: 'pr-title-' }),
          sourceCommentUrl: getUniqueString({ prefix: 'https://gh/' }),
          sourceCommentId,
          pullRequestId,
          coderabbitRunId: undefined,
          resolution: Resolution.PermanentlyRefused,
        },
        prisma as unknown as Prisma.TransactionClient,
      );

      expect(reviewQueue.findFirst).toHaveBeenCalledWith({ where: { source_comment_id: sourceCommentId } });
      expect(reviewQueue.create).not.toHaveBeenCalled();
      expect(reviewQueue.update).toHaveBeenCalledWith({
        where: { id: existing.id },
        data: {
          status: 'resolved',
          resolution: 'permanently_refused',
          resolved_at: frozenNow,
        },
      });
      expect(result).toStrictEqual(reused);
      expect(mapper.fromReviewQueue).toHaveBeenCalledWith(reused);
      expect(logger.debug).toHaveBeenCalledWith(
        { fn: 'QueueRepository.createResolved', id: reused.id, resolution: 'permanently_refused', reusedExisting: true },
        'Reused existing queue item as resolved',
      );
    });
  });

  describe('getStatusById', () => {
    it('returns the stored status', async () => {
      const id = getUniqueInt();
      const { prisma, reviewQueue } = createMockPrismaClient({
        reviewQueue: { findUnique: createResolvedMock({ status: QueueStatus.pending }) },
      });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);

      const result = await sut.getStatusById(id, prisma as unknown as Prisma.TransactionClient);

      expect(reviewQueue.findUnique).toHaveBeenCalledWith({ where: { id }, select: { status: true } });
      expect(result).toBe('pending');
      expect(logger.debug).toHaveBeenCalledWith({ fn: 'QueueRepository.getStatusById', id, status: 'pending' }, 'Fetched queue item status');
    });

    it('returns undefined when the row does not exist', async () => {
      const id = getUniqueInt();
      const { prisma } = createMockPrismaClient({ reviewQueue: { findUnique: createResolvedMock(null) } });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);

      const result = await sut.getStatusById(id, prisma as unknown as Prisma.TransactionClient);

      expect(result).toBeUndefined();
    });
  });

  describe('requeueByUuid', () => {
    it('returns the refused item to pending with a fresh attempt budget and logs', async () => {
      const row = generateReviewQueueHydrationData({ status: QueueStatus.resolved, resolution: Resolution.PermanentlyRefused });
      const updatedRow = { ...row, status: QueueStatus.pending, resolution: null, resolved_at: null, attempts: 0 };
      const { prisma, reviewQueue, queueOrder } = createMockPrismaClient({
        reviewQueue: { findUnique: createResolvedMock(row), update: createResolvedMock(updatedRow) },
        queueOrder: { findUnique: createResolvedMock({ queue_item_id: row.id }) },
      });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);

      const result = await sut.requeueByUuid(row.uuid, prisma as unknown as Prisma.TransactionClient);

      expect(reviewQueue.findUnique).toHaveBeenCalledWith({ where: { uuid: row.uuid } });
      expect(reviewQueue.update).toHaveBeenCalledWith({
        where: { id: row.id },
        data: {
          status: 'pending',
          resolution: null,
          resolved_at: null,
          attempts: 0,
          cooldown_until: null,
          last_skipped_at: null,
          last_skip_reason: null,
          retrigger_skip_count: 0,
        },
      });
      expect(queueOrder.findUnique).toHaveBeenCalledWith({ where: { queue_item_id: row.id } });
      expect(queueOrder.create).not.toHaveBeenCalled();
      expect(result).toStrictEqual(mapper.fromReviewQueue(updatedRow));
      expect(logger.info).toHaveBeenCalledWith(
        { fn: 'QueueRepository.requeueByUuid', uuid: row.uuid, id: row.id },
        'Re-queued a permanently-refused or excluded item as pending',
      );
    });

    it('returns an excluded item to pending with a fresh attempt budget', async () => {
      const row = generateReviewQueueHydrationData({ status: QueueStatus.resolved, resolution: Resolution.Excluded });
      const updatedRow = { ...row, status: QueueStatus.pending, resolution: null, resolved_at: null, attempts: 0 };
      const { prisma, reviewQueue } = createMockPrismaClient({
        reviewQueue: { findUnique: createResolvedMock(row), update: createResolvedMock(updatedRow) },
        queueOrder: { findUnique: createResolvedMock({ queue_item_id: row.id }) },
      });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);

      const result = await sut.requeueByUuid(row.uuid, prisma as unknown as Prisma.TransactionClient);

      expect(reviewQueue.update).toHaveBeenCalledWith({
        where: { id: row.id },
        data: {
          status: 'pending',
          resolution: null,
          resolved_at: null,
          attempts: 0,
          cooldown_until: null,
          last_skipped_at: null,
          last_skip_reason: null,
          retrigger_skip_count: 0,
        },
      });
      expect(result).toStrictEqual(mapper.fromReviewQueue(updatedRow));
      expect(logger.info).toHaveBeenCalledWith(
        { fn: 'QueueRepository.requeueByUuid', uuid: row.uuid, id: row.id },
        'Re-queued a permanently-refused or excluded item as pending',
      );
    });

    it('creates the missing queue_order row when re-queueing', async () => {
      const row = generateReviewQueueHydrationData({ status: QueueStatus.resolved, resolution: Resolution.PermanentlyRefused });
      const updatedRow = { ...row, status: QueueStatus.pending, resolution: null, resolved_at: null, attempts: 0 };
      const { prisma, queueOrder } = createMockPrismaClient({
        reviewQueue: { findUnique: createResolvedMock(row), update: createResolvedMock(updatedRow) },
        queueOrder: { findUnique: createResolvedMock(null) },
      });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);

      const result = await sut.requeueByUuid(row.uuid, prisma as unknown as Prisma.TransactionClient);

      expect(queueOrder.findUnique).toHaveBeenCalledWith({ where: { queue_item_id: row.id } });
      expect(queueOrder.create).toHaveBeenCalledWith({ data: { queue_item_id: row.id } });
      expect(result).toStrictEqual(mapper.fromReviewQueue(updatedRow));
      expect(logger.info).toHaveBeenCalledWith(
        { fn: 'QueueRepository.requeueByUuid', uuid: row.uuid, id: row.id },
        'Re-queued a permanently-refused or excluded item as pending',
      );
    });

    it('throws PrismaRecordNotFoundError when the uuid does not exist', async () => {
      const uuid = getUuid();
      const { prisma } = createMockPrismaClient({ reviewQueue: { findUnique: createResolvedMock(null) } });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);

      await expect(sut.requeueByUuid(uuid, prisma as unknown as Prisma.TransactionClient)).rejects.toBeDetailedError('PRISMA_RECORD_NOT_FOUND_P2025', {
        message: "Record not found in table 'reviewQueue'",
        functionName: 'QueueRepository.requeueByUuid',
        details: { tableName: 'reviewQueue', uuid },
      });
    });

    it('throws RabbitMaximizerError when the resolved item holds no resolution', async () => {
      const uuid = getUuid();
      const row = generateReviewQueueHydrationData({ uuid, status: QueueStatus.resolved, resolution: null });
      const { prisma } = createMockPrismaClient({ reviewQueue: { findUnique: createResolvedMock(row) } });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);

      await expect(sut.requeueByUuid(uuid, prisma as unknown as Prisma.TransactionClient)).rejects.toBeDetailedError('QUEUE_ITEM_NOT_REQUEUEABLE', {
        message: `Queue item ${uuid} is not resolved as a permanently-refused or excluded review`,
        functionName: 'QueueRepository.requeueByUuid',
        details: { uuid, status: 'resolved', resolution: null },
      });
    });

    it('throws RabbitMaximizerError when the item is not resolved as a requeueable resolution', async () => {
      const uuid = getUuid();
      const row = generateReviewQueueHydrationData({ uuid, status: QueueStatus.resolved, resolution: Resolution.ReviewCompleted });
      const { prisma } = createMockPrismaClient({ reviewQueue: { findUnique: createResolvedMock(row) } });
      const sut = new QueueRepository(prisma, probeFactory, mapper, config, logger);

      await expect(sut.requeueByUuid(uuid, prisma as unknown as Prisma.TransactionClient)).rejects.toBeDetailedError('QUEUE_ITEM_NOT_REQUEUEABLE', {
        message: `Queue item ${uuid} is not resolved as a permanently-refused or excluded review`,
        functionName: 'QueueRepository.requeueByUuid',
        details: { uuid, status: 'resolved', resolution: 'review_completed' },
      });
    });
  });

  describe('container binding', () => {
    it('resolves QueueRepository from the container', () => {
      const { prisma } = createMockPrismaClient();
      const container = new Container();
      container.bind<PrismaClient>(TYPES.PrismaClient).toConstantValue(prisma);
      container.bind<Config>(TYPES.Config).toConstantValue(config);
      container.bind(TYPES.EventRepository).toConstantValue({ record: jest.fn(), listForPr: jest.fn() });
      container.bind<Logger>(TYPES.Logger).toConstantValue(logger);
      container.bind(TYPES.ProbeFactory).toConstantValue(probeFactory);
      container.bind(TYPES.ReviewQueueToQueueItemMapper).to(ReviewQueueToQueueItemMapper);
      container.bind<QueueRepository>(TYPES.QueueRepository).to(QueueRepository);
      expect(container.get<QueueRepository>(TYPES.QueueRepository)).toBeInstanceOf(QueueRepository);
    });
  });
});
