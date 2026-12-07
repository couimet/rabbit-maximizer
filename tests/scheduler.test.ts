import type { Config } from '../src/config.js';
import type { QueueOrderRepository, QueueRepository } from '../src/db/index.js';
import { CodeRabbitCommentType, QueueStatus, RabbitResult } from '../src/domain.js';
import { RabbitMaximizerError, RabbitMaximizerErrorCodes, StaleCommentRescheduledError } from '../src/errors/index.js';
import type { ProbeFactory } from '../src/probes/index.js';
import { type Pruner, ReviewTrigger, Scheduler } from '../src/services.js';
import type { PRState, QueueItem } from '../src/types/index.js';
import { MS_PER_SECOND } from '../src/utils/index.js';

import {
  createMockGitHubRateLimitGate,
  createMockProbeFactory,
  createMockPRStateFetcher,
  createMockPruner,
  createMockPullRequestRepo,
  createMockQueueOrderRepo,
  createMockQueueRepo,
  createMockSchedulerProbe,
  createMockSystemStateRepository,
  drainMicrotasks,
  generateConfigData,
  generateQueueItemHydrationData,
  generateReviewRef,
} from './helpers/index.js';

import { getUniqueDate, getUniqueInt, getUniqueString } from '@couimet/dynamic-testing';
import type { Logger } from '@couimet/logger-contract';
import { createMockLogger } from '@couimet/logger-contract-testing';
import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { type Prisma, type PrismaClient } from '@prisma/client';

const pendingItem = (overrides?: Parameters<typeof generateQueueItemHydrationData>[0]) =>
  generateQueueItemHydrationData({
    status: QueueStatus.pending,
    created_at: new Date(Date.now() - SETTLING_WINDOW_MS * SETTLING_AGE_MULTIPLIER),
    ...overrides,
  });

const SETTLING_WINDOW_MS = 180_000;
const TICK_INTERVAL_MS = 10_000;
const SHORT_DRAIN = 5;
const BASE_BACKOFF_MS = 60_000;
const SETTLING_AGE_MULTIPLIER = 2;
const OLDER_THAN_SETTLING_MULTIPLIER = 3;
const FUTURE_COOLDOWN_MS = 60_000;
const ONE_SECOND_MS = 1_000;
const SCAN_FETCH_BUDGET = 3;

interface MockSchedulerDeps {
  config: Config;
  queueOrder: jest.Mocked<QueueOrderRepository>;
  queue: jest.Mocked<QueueRepository>;
  prisma: PrismaClient;
  tx: Prisma.TransactionClient;
  logger: Logger;
  pruner: jest.Mocked<Pruner>;
  probeFactory: jest.Mocked<ProbeFactory>;
  mockProbe: ReturnType<typeof createMockSchedulerProbe>;
  reviewTrigger: jest.Mocked<ReviewTrigger>;
  systemState: ReturnType<typeof createMockSystemStateRepository>;
  pullRequests: ReturnType<typeof createMockPullRequestRepo>;
  prStateFetcher: ReturnType<typeof createMockPRStateFetcher>;
  rateLimitGate: ReturnType<typeof createMockGitHubRateLimitGate>;
}

const setup = (): MockSchedulerDeps => {
  const queueOrder = createMockQueueOrderRepo();
  const queue = createMockQueueRepo();
  const reviewTrigger = { trigger: jest.fn() } as unknown as jest.Mocked<ReviewTrigger>;

  const tx = { reviewQueue: { update: jest.fn() } } as unknown as Prisma.TransactionClient;

  const prisma = {
    $transaction: jest.fn<any>().mockImplementation((fn: any) => fn(tx)),
  } as unknown as PrismaClient;

  const logger = createMockLogger();

  const pruner = createMockPruner();

  const mockProbe = createMockSchedulerProbe();
  const probeFactory = createMockProbeFactory({ createSchedulerProbe: jest.fn<any>().mockReturnValue(mockProbe) });

  const systemState = createMockSystemStateRepository();

  const pullRequests = createMockPullRequestRepo();

  const prStateFetcher = createMockPRStateFetcher();

  const rateLimitGate = createMockGitHubRateLimitGate();

  const config = generateConfigData({ SCHEDULER_TICK_INTERVAL_SEC: TICK_INTERVAL_MS / MS_PER_SECOND });

  return {
    config,
    queueOrder,
    queue,
    prisma,
    tx,
    logger,
    pruner,
    reviewTrigger,
    probeFactory,
    mockProbe,
    systemState,
    pullRequests,
    prStateFetcher,
    rateLimitGate,
  };
};

describe('Scheduler', () => {
  let deps: MockSchedulerDeps;
  let frozenNow: Date;

  beforeEach(() => {
    frozenNow = getUniqueDate();
    deps = setup();
    jest.useFakeTimers();
    jest.setSystemTime(frozenNow);
  });

  const createScheduler = () =>
    new Scheduler(
      deps.queueOrder,
      deps.prisma,
      deps.config,
      deps.pruner,
      deps.reviewTrigger,
      deps.queue,
      deps.probeFactory,
      deps.pullRequests,
      deps.systemState,
      deps.prStateFetcher,
      deps.rateLimitGate,
      deps.logger,
    );

  const awaitTick = (scheduler: Scheduler) => scheduler['tickPromise'];

  describe('tick', () => {
    const makeTriggerOk = () => RabbitResult.ok({ retriggeredCommentUrl: getUniqueString() });

    const makeStaleRescheduleError = (item: QueueItem, rescheduleEarliest: Date) => {
      const newComment = { commentId: getUniqueInt(), commentUrl: getUniqueString() };
      const err = new StaleCommentRescheduledError(
        newComment,
        {
          url: item.source_comment_url,
          createdAt: getUniqueDate().toISOString(),
          updatedAt: getUniqueDate().toISOString(),
          classification: CodeRabbitCommentType.unknown,
          matchedPhrase: undefined,
          matchedOffset: undefined,
        },
        rescheduleEarliest,
        'test',
      );
      return { err, newComment };
    };

    it('delegates to ReviewTrigger on success and increments attempts', async () => {
      const item = pendingItem();
      deps.queueOrder.getEffectiveOrder.mockResolvedValue([item]);
      deps.reviewTrigger.trigger.mockResolvedValue(makeTriggerOk());

      const scheduler = createScheduler();
      const { stop } = await scheduler.start();

      await awaitTick(scheduler);

      expect(deps.reviewTrigger.trigger).toHaveBeenCalledWith(item, 'scheduler' as any);
      expect(deps.queue.incrementAttempts).toHaveBeenCalledWith(item.id, 1, deps.tx);
      expect(deps.systemState.setLastSchedulerTickAt).toHaveBeenCalledWith(frozenNow, undefined);

      await stop();
    });

    it('resolves item when successful retriggers reach MAX_RETRIGGER_ATTEMPTS', async () => {
      const item = pendingItem({ attempts: 9 });
      deps.queueOrder.getEffectiveOrder.mockResolvedValue([item]);
      deps.reviewTrigger.trigger.mockResolvedValue(makeTriggerOk());

      const scheduler = createScheduler();
      const { stop } = await scheduler.start();

      await awaitTick(scheduler);

      expect(deps.queue.markResolved).toHaveBeenCalledWith(item.id, 'failed', expect.any(Object));
      expect(deps.mockProbe.maxRetriggersExceeded).toHaveBeenCalledWith(10, expect.any(Object));
      expect(deps.tx.reviewQueue.update).not.toHaveBeenCalled();

      await stop();
    });

    it('reschedules when ReviewTrigger returns stale reschedule and sets the global cooldown', async () => {
      const item = pendingItem();
      const rescheduleEarliest = new Date(frozenNow.getTime() + 60_000);
      const { err: staleErr, newComment } = makeStaleRescheduleError(item, rescheduleEarliest);
      const triggerResult = RabbitResult.err(staleErr);
      deps.queueOrder.getEffectiveOrder.mockResolvedValue([item]);
      deps.reviewTrigger.trigger.mockResolvedValue(triggerResult);

      const scheduler = createScheduler();
      const { stop } = await scheduler.start();

      await awaitTick(scheduler);

      expect(deps.mockProbe.triggerFailed).toHaveBeenCalledWith(triggerResult.error, deps.tx);
      expect(deps.queue.reschedule).toHaveBeenCalledWith(item.id, newComment, item.source_comment_url, deps.tx);
      expect(deps.systemState.getNextReviewAvailableAt).toHaveBeenCalledWith(deps.tx);
      expect(deps.systemState.setNextReviewAvailableAt).toHaveBeenCalledWith(rescheduleEarliest, deps.tx);

      await stop();
    });

    it('preserves an existing later cooldown when rescheduling a stale comment', async () => {
      const item = pendingItem();
      const rescheduleEarliest = new Date(frozenNow.getTime() + 60_000);
      const existingCooldown = new Date(frozenNow.getTime() + 120_000);
      const { err: staleErr, newComment } = makeStaleRescheduleError(item, rescheduleEarliest);
      deps.systemState.getNextReviewAvailableAt.mockResolvedValueOnce(undefined).mockResolvedValueOnce(existingCooldown);
      deps.queueOrder.getEffectiveOrder.mockResolvedValue([item]);
      deps.reviewTrigger.trigger.mockResolvedValue(RabbitResult.err(staleErr));

      const scheduler = createScheduler();
      const { stop } = await scheduler.start();

      await awaitTick(scheduler);

      expect(deps.queue.reschedule).toHaveBeenCalledWith(item.id, newComment, item.source_comment_url, deps.tx);
      expect(deps.systemState.setNextReviewAvailableAt).toHaveBeenCalledWith(existingCooldown, deps.tx);

      await stop();
    });

    it('resolves as stale comment when ReviewTrigger returns stale skip', async () => {
      const item = pendingItem();
      const staleErr = new RabbitMaximizerError({
        code: RabbitMaximizerErrorCodes.RETRIGGER_STALE_COMMENT_SKIP,
        message: 'gone',
        functionName: 'test',
      });
      const triggerResult = RabbitResult.err(staleErr);
      deps.queueOrder.getEffectiveOrder.mockResolvedValue([item]);
      deps.reviewTrigger.trigger.mockResolvedValue(triggerResult);

      const scheduler = createScheduler();
      const { stop } = await scheduler.start();

      await awaitTick(scheduler);

      expect(deps.mockProbe.triggerFailed).toHaveBeenCalledWith(triggerResult.error, deps.tx);
      expect(deps.queue.markResolved).toHaveBeenCalledWith(item.id, 'stale_comment', deps.tx);
      expect(deps.queue.backoff).not.toHaveBeenCalled();

      await stop();
    });

    it('resolves as review completed when ReviewTrigger reports the head already reviewed', async () => {
      const item = pendingItem();
      const headSha = getUniqueString({ prefix: 'sha-' });
      const reviewedErr = new RabbitMaximizerError({
        code: RabbitMaximizerErrorCodes.RETRIGGER_HEAD_ALREADY_REVIEWED,
        message: 'A recorded review already covers the pull request head',
        functionName: 'ReviewTrigger.trigger',
        details: { headSha },
      });
      deps.queueOrder.getEffectiveOrder.mockResolvedValue([item]);
      deps.reviewTrigger.trigger.mockResolvedValue(RabbitResult.err(reviewedErr));

      const scheduler = createScheduler();
      const { stop } = await scheduler.start();

      await awaitTick(scheduler);

      expect(deps.queue.markResolved).toHaveBeenCalledWith(item.id, 'review_completed', deps.tx);
      expect(deps.mockProbe.headAlreadyReviewed).toHaveBeenCalledWith(headSha);
      expect(deps.queue.backoff).not.toHaveBeenCalled();

      await stop();
    });

    it('backs off when ReviewTrigger returns stale replacement deleted', async () => {
      const item = pendingItem();
      const staleErr = new RabbitMaximizerError({
        code: RabbitMaximizerErrorCodes.RETRIGGER_STALE_COMMENT_REPLACEMENT_DELETED,
        message: 'gone',
        functionName: 'test',
      });
      const triggerResult = RabbitResult.err(staleErr);
      deps.queueOrder.getEffectiveOrder.mockResolvedValue([item]);
      deps.reviewTrigger.trigger.mockResolvedValue(triggerResult);

      const scheduler = createScheduler();
      const { stop } = await scheduler.start();

      await awaitTick(scheduler);

      expect(deps.mockProbe.triggerFailed).toHaveBeenCalledWith(triggerResult.error, deps.tx);
      expect(deps.queue.backoff).toHaveBeenCalledWith(item.id, deps.tx);

      await stop();
    });

    it('logs warning and skips when ReviewTrigger returns RETRIGGER_ITEM_NOT_PENDING', async () => {
      const item = pendingItem();
      const notPendingErr = new RabbitMaximizerError({
        code: RabbitMaximizerErrorCodes.RETRIGGER_ITEM_NOT_PENDING,
        message: 'Item is not in pending status',
        functionName: 'ReviewTrigger.trigger',
        details: { status: 'retriggered' },
      });
      const triggerResult = RabbitResult.err(notPendingErr);
      deps.queueOrder.getEffectiveOrder.mockResolvedValue([item]);
      deps.reviewTrigger.trigger.mockResolvedValue(triggerResult);

      const scheduler = createScheduler();
      const { stop } = await scheduler.start();

      await awaitTick(scheduler);

      expect(deps.logger.warn).toHaveBeenCalledWith(
        { fn: 'Scheduler.executeTick', queueId: item.id, error: notPendingErr },
        'Item not pending at trigger time; skipping',
      );
      expect(deps.queue.markResolved).not.toHaveBeenCalled();
      expect(deps.queue.backoff).not.toHaveBeenCalled();
      expect(deps.mockProbe.triggerFailed).not.toHaveBeenCalled();

      await stop();
    });

    it('backs off on unexpected error code from ReviewTrigger', async () => {
      const item = pendingItem();
      const unexpectedErr = new RabbitMaximizerError({
        code: 'UNKNOWN_CODE' as any,
        message: 'unexpected',
        functionName: 'test',
      });
      const triggerResult = RabbitResult.err(unexpectedErr);
      deps.queueOrder.getEffectiveOrder.mockResolvedValue([item]);
      deps.reviewTrigger.trigger.mockResolvedValue(triggerResult);

      const scheduler = createScheduler();
      const { stop } = await scheduler.start();

      await awaitTick(scheduler);

      expect(deps.mockProbe.triggerFailed).toHaveBeenCalledWith(triggerResult.error, deps.tx);
      expect(deps.queue.backoff).toHaveBeenCalledWith(item.id, deps.tx);

      await stop();
    });

    it('marks failed and records failed event on HTTP 404 from trigger', async () => {
      const item = pendingItem();
      const notFoundError = { status: 404 };
      deps.queueOrder.getEffectiveOrder.mockResolvedValue([item]);
      deps.reviewTrigger.trigger.mockRejectedValue(notFoundError);

      const scheduler = createScheduler();
      const { stop } = await scheduler.start();

      await awaitTick(scheduler);

      expect(deps.mockProbe.prDeleted).toHaveBeenCalledWith(404, deps.tx);
      expect(deps.queue.markResolved).toHaveBeenCalledWith(item.id, 'failed', deps.tx);

      await stop();
    });

    it('marks failed on HTTP 410 from trigger', async () => {
      const item = pendingItem();
      const goneError = { status: 410 };
      deps.queueOrder.getEffectiveOrder.mockResolvedValue([item]);
      deps.reviewTrigger.trigger.mockRejectedValue(goneError);

      const scheduler = createScheduler();
      const { stop } = await scheduler.start();

      await awaitTick(scheduler);

      expect(deps.mockProbe.prDeleted).toHaveBeenCalledWith(410, deps.tx);
      expect(deps.queue.markResolved).toHaveBeenCalledWith(item.id, 'failed', deps.tx);

      await stop();
    });

    it('backs off on unknown error from trigger', async () => {
      const item = pendingItem();
      const networkError = new Error('Network timeout');
      deps.queueOrder.getEffectiveOrder.mockResolvedValue([item]);
      deps.reviewTrigger.trigger.mockRejectedValue(networkError);

      const scheduler = createScheduler();
      const { stop } = await scheduler.start();

      await awaitTick(scheduler);

      expect(deps.mockProbe.prDeleted).not.toHaveBeenCalled();
      expect(deps.mockProbe.backedOff).toHaveBeenCalledWith(BASE_BACKOFF_MS, 0, networkError, deps.tx);

      await stop();
    });

    it('returns early when no items are due', async () => {
      deps.queueOrder.getEffectiveOrder.mockResolvedValue([]);

      const scheduler = createScheduler();
      const { stop } = await scheduler.start();

      await drainMicrotasks(SHORT_DRAIN);

      expect(deps.reviewTrigger.trigger).not.toHaveBeenCalled();

      await stop();
    });

    it('skips processing when scheduler is paused', async () => {
      const item = generateQueueItemHydrationData();
      deps.queueOrder.getEffectiveOrder.mockResolvedValue([item]);
      deps.systemState.isSchedulerPaused.mockResolvedValue(true);

      const scheduler = createScheduler();
      const { stop } = await scheduler.start();

      await awaitTick(scheduler);

      expect(deps.mockProbe.schedulerPaused).toHaveBeenCalled();
      expect(deps.queueOrder.getEffectiveOrder).not.toHaveBeenCalled();
      expect(deps.systemState.setLastSchedulerTickAt).toHaveBeenCalledWith(frozenNow, undefined);

      await stop();
    });

    it('skips processing when next_review_available_at is in the future', async () => {
      const item = generateQueueItemHydrationData();
      deps.queueOrder.getEffectiveOrder.mockResolvedValue([item]);
      deps.systemState.getNextReviewAvailableAt.mockResolvedValue(new Date(Date.now() + TICK_INTERVAL_MS));

      const scheduler = createScheduler();
      const { stop } = await scheduler.start();

      await awaitTick(scheduler);

      expect(deps.mockProbe.tickSkippedCooldown).toHaveBeenCalled();
      expect(deps.queueOrder.getEffectiveOrder).not.toHaveBeenCalled();
      expect(deps.systemState.setLastSchedulerTickAt).toHaveBeenCalledWith(frozenNow, undefined);

      await stop();
    });

    it('prunes before checking pause state', async () => {
      deps.systemState.isSchedulerPaused.mockResolvedValue(true);

      const scheduler = createScheduler();
      const { stop } = await scheduler.start();

      await awaitTick(scheduler);

      expect(deps.pruner.prune).toHaveBeenCalled();
      expect(deps.systemState.isSchedulerPaused).toHaveBeenCalledWith(undefined);

      await stop();
    });

    it('resolves stale retriggered items and notifies probe', async () => {
      deps.systemState.isSchedulerPaused.mockResolvedValue(true);
      deps.queue.resolveStaleRetriggered.mockResolvedValue(3);

      const scheduler = createScheduler();
      const { stop } = await scheduler.start();

      await awaitTick(scheduler);

      expect(deps.queue.resolveStaleRetriggered).toHaveBeenCalledWith(deps.config.SCHEDULER_MAX_RETRIGGER_AGE_SEC * 1000, deps.tx);
      expect(deps.mockProbe.staleRetriggeredResolved).toHaveBeenCalledWith(3);

      await stop();
    });

    it('skips the tick when a PR is awaiting acknowledgement within the spacing window', async () => {
      const ackRef = generateReviewRef();
      const ackId = getUniqueInt();
      const pendingAck = {
        id: ackId,
        repo_full_name: ackRef.repoFullName,
        pr_number: ackRef.prNumber,
        last_review_requested_at: new Date(frozenNow.getTime() - 30_000),
      };
      deps.pullRequests.findPendingAcknowledgements.mockResolvedValue([pendingAck]);
      const scheduler = createScheduler();
      const { stop } = await scheduler.start();
      await awaitTick(scheduler);
      expect(deps.mockProbe.tickSkippedAwaitingAcknowledgement).toHaveBeenCalled();
      expect(deps.queueOrder.getEffectiveOrder).not.toHaveBeenCalled();
      await stop();
    });

    it('proceeds normally when schedulerStatus is running', async () => {
      const item = pendingItem();
      deps.queueOrder.getEffectiveOrder.mockResolvedValue([item]);
      deps.systemState.isSchedulerPaused.mockResolvedValue(false);
      deps.reviewTrigger.trigger.mockResolvedValue(makeTriggerOk());

      const scheduler = createScheduler();
      const { stop } = await scheduler.start();

      await awaitTick(scheduler);

      expect(deps.reviewTrigger.trigger).toHaveBeenCalled();

      await stop();
    });

    it('skips the item selection while the GitHub rate-limit window holds', async () => {
      const item = pendingItem();
      deps.queueOrder.getEffectiveOrder.mockResolvedValue([item]);
      deps.rateLimitGate.isBlocked.mockReturnValue(true);

      const scheduler = createScheduler();
      const { stop } = await scheduler.start();

      await awaitTick(scheduler);

      expect(deps.mockProbe.tickSkippedRateLimit).toHaveBeenCalled();
      expect(deps.queueOrder.getEffectiveOrder).not.toHaveBeenCalled();
      expect(deps.reviewTrigger.trigger).not.toHaveBeenCalled();
      expect(deps.systemState.setLastSchedulerTickAt).toHaveBeenCalledWith(frozenNow, undefined);

      await stop();
    });

    it('defers selection while a detection poll is in flight', async () => {
      const pollStartedAt = new Date(frozenNow.getTime() - ONE_SECOND_MS);
      const pollCompletedAt = new Date(frozenNow.getTime() - 2 * ONE_SECOND_MS);
      deps.systemState.getLastPollStartedAt.mockResolvedValue(pollStartedAt);
      deps.systemState.getLastPollCompletedAt.mockResolvedValue(pollCompletedAt);

      const scheduler = createScheduler();
      const { stop } = await scheduler.start();

      await awaitTick(scheduler);

      expect(deps.mockProbe.tickSkippedScanInFlight).toHaveBeenCalledWith(ONE_SECOND_MS, TICK_INTERVAL_MS);
      expect(deps.mockProbe.tickProceedingPastStaleScan).not.toHaveBeenCalled();
      expect(deps.queueOrder.getEffectiveOrder).not.toHaveBeenCalled();
      expect(deps.reviewTrigger.trigger).not.toHaveBeenCalled();
      expect(deps.systemState.setLastSchedulerTickAt).toHaveBeenCalledWith(frozenNow, undefined);

      await stop();
    });

    it('defers selection while a detection poll has no completed marker', async () => {
      deps.systemState.getLastPollStartedAt.mockResolvedValue(new Date(frozenNow.getTime() - ONE_SECOND_MS));

      const scheduler = createScheduler();
      const { stop } = await scheduler.start();

      await awaitTick(scheduler);

      expect(deps.mockProbe.tickSkippedScanInFlight).toHaveBeenCalledWith(ONE_SECOND_MS, TICK_INTERVAL_MS);
      expect(deps.queueOrder.getEffectiveOrder).not.toHaveBeenCalled();
      expect(deps.reviewTrigger.trigger).not.toHaveBeenCalled();

      await stop();
    });

    it('selects when no detection poll markers exist', async () => {
      const item = pendingItem();
      deps.queueOrder.getEffectiveOrder.mockResolvedValue([item]);
      deps.reviewTrigger.trigger.mockResolvedValue(makeTriggerOk());

      const scheduler = createScheduler();
      const { stop } = await scheduler.start();

      await awaitTick(scheduler);

      expect(deps.mockProbe.tickSkippedScanInFlight).not.toHaveBeenCalled();
      expect(deps.mockProbe.tickProceedingPastStaleScan).not.toHaveBeenCalled();
      expect(deps.reviewTrigger.trigger).toHaveBeenCalledWith(item, 'scheduler' as any);

      await stop();
    });

    it('selects when the last detection poll completed after it started', async () => {
      const item = pendingItem();
      deps.queueOrder.getEffectiveOrder.mockResolvedValue([item]);
      deps.reviewTrigger.trigger.mockResolvedValue(makeTriggerOk());
      deps.systemState.getLastPollStartedAt.mockResolvedValue(new Date(frozenNow.getTime() - 2 * ONE_SECOND_MS));
      deps.systemState.getLastPollCompletedAt.mockResolvedValue(new Date(frozenNow.getTime() - ONE_SECOND_MS));

      const scheduler = createScheduler();
      const { stop } = await scheduler.start();

      await awaitTick(scheduler);

      expect(deps.mockProbe.tickSkippedScanInFlight).not.toHaveBeenCalled();
      expect(deps.mockProbe.tickProceedingPastStaleScan).not.toHaveBeenCalled();
      expect(deps.reviewTrigger.trigger).toHaveBeenCalledWith(item, 'scheduler' as any);

      await stop();
    });

    it('selects past a stale detection poll and logs the override', async () => {
      const item = pendingItem();
      const staleAfterMs = deps.config.POLL_INTERVAL_SEC * deps.config.SCHEDULER_STALE_SCAN_MULTIPLIER * MS_PER_SECOND;
      const scanAgeMs = staleAfterMs + ONE_SECOND_MS;
      deps.queueOrder.getEffectiveOrder.mockResolvedValue([item]);
      deps.reviewTrigger.trigger.mockResolvedValue(makeTriggerOk());
      deps.systemState.getLastPollStartedAt.mockResolvedValue(new Date(frozenNow.getTime() - scanAgeMs));

      const scheduler = createScheduler();
      const { stop } = await scheduler.start();

      await awaitTick(scheduler);

      expect(deps.mockProbe.tickProceedingPastStaleScan).toHaveBeenCalledWith(scanAgeMs);
      expect(deps.mockProbe.tickSkippedScanInFlight).not.toHaveBeenCalled();
      expect(deps.reviewTrigger.trigger).toHaveBeenCalledWith(item, 'scheduler' as any);

      await stop();
    });

    it('does not back off the item when a trigger reports a rate limit', async () => {
      const item = pendingItem();
      const rateLimitError = new Error('rate limit');
      deps.queueOrder.getEffectiveOrder.mockResolvedValue([item]);
      deps.reviewTrigger.trigger.mockRejectedValue(rateLimitError);
      deps.rateLimitGate.recordError.mockResolvedValue(true);

      const scheduler = createScheduler();
      const { stop } = await scheduler.start();

      await awaitTick(scheduler);

      expect(deps.rateLimitGate.recordError).toHaveBeenCalledWith(rateLimitError);
      expect(deps.queue.backoff).not.toHaveBeenCalled();
      expect(deps.queue.markResolved).not.toHaveBeenCalled();
      expect(deps.mockProbe.triggerFailed).not.toHaveBeenCalled();
      expect(deps.mockProbe.tickFailed).not.toHaveBeenCalled();

      await stop();
    });

    it('logs error when heartbeat persistence fails', async () => {
      const item = pendingItem();
      deps.queueOrder.getEffectiveOrder.mockResolvedValue([item]);
      deps.reviewTrigger.trigger.mockResolvedValue(makeTriggerOk());
      const heartbeatError = new Error('DB write failed');
      deps.systemState.setLastSchedulerTickAt.mockRejectedValue(heartbeatError);

      const scheduler = createScheduler();
      const { stop } = await scheduler.start();

      await awaitTick(scheduler);

      expect(deps.logger.error).toHaveBeenCalledWith({ fn: 'Scheduler.executeTick', error: heartbeatError }, 'Failed to persist scheduler heartbeat');

      await stop();
    });

    it('logs warning when getEffectiveOrder rejects', async () => {
      const dbError = new Error('DB connection lost');
      deps.queueOrder.getEffectiveOrder.mockRejectedValue(dbError);

      const scheduler = createScheduler();
      const { stop } = await scheduler.start();

      await awaitTick(scheduler);

      expect(deps.mockProbe.tickFailed).toHaveBeenCalledWith(dbError);

      await stop();
    });

    it('logs warning when getEffectiveOrder rejects a non-Error', async () => {
      deps.queueOrder.getEffectiveOrder.mockRejectedValue('raw string failure');

      const scheduler = createScheduler();
      const { stop } = await scheduler.start();

      await awaitTick(scheduler);

      expect(deps.mockProbe.tickFailed).toHaveBeenCalledWith('raw string failure');

      await stop();
    });

    it('logs start and stop messages', async () => {
      const scheduler = createScheduler();
      const { stop } = await scheduler.start();

      expect(deps.logger.info).toHaveBeenCalledWith({ fn: 'Scheduler.start', tickIntervalMs: TICK_INTERVAL_MS }, 'Starting scheduler');

      await stop();
      expect(deps.logger.info).toHaveBeenCalledWith({ fn: 'Scheduler.stop' }, 'Scheduler stopped');
    });

    it('does not throw when stop is called multiple times', async () => {
      const scheduler = createScheduler();
      const { stop } = await scheduler.start();

      await stop();
      await stop();

      expect(deps.logger.info).toHaveBeenCalledWith({ fn: 'Scheduler.stop' }, 'Scheduler stopped');
    });

    it('marks failed when attempts >= MAX_RETRIGGER_ATTEMPTS on trigger failure', async () => {
      const item = pendingItem({ attempts: 10 });
      const otherErr = new RabbitMaximizerError({
        code: 'SOME_OTHER_ERROR' as any,
        message: 'gone',
        functionName: 'test',
      });
      const triggerResult = RabbitResult.err(otherErr);
      deps.queueOrder.getEffectiveOrder.mockResolvedValue([item]);
      deps.reviewTrigger.trigger.mockResolvedValue(triggerResult);

      const scheduler = createScheduler();
      const { stop } = await scheduler.start();

      await awaitTick(scheduler);

      expect(deps.queue.markResolved).toHaveBeenCalledWith(item.id, 'failed', deps.tx);
      expect(deps.queue.backoff).not.toHaveBeenCalled();
      expect(deps.mockProbe.maxRetriggersExceeded).toHaveBeenCalledWith(item.attempts, deps.tx);
      expect(deps.mockProbe.triggerFailed).not.toHaveBeenCalled();

      await stop();
    });

    it('marks failed when attempts >= MAX_RETRIGGER_ATTEMPTS on unexpected exception', async () => {
      const item = pendingItem({ attempts: 10 });
      const networkError = new Error('Network timeout');
      deps.queueOrder.getEffectiveOrder.mockResolvedValue([item]);
      deps.reviewTrigger.trigger.mockRejectedValue(networkError);

      const scheduler = createScheduler();
      const { stop } = await scheduler.start();

      await awaitTick(scheduler);

      expect(deps.queue.markResolved).toHaveBeenCalledWith(item.id, 'failed', deps.tx);
      expect(deps.queue.backoff).not.toHaveBeenCalled();
      expect(deps.mockProbe.maxRetriggersExceeded).toHaveBeenCalledWith(item.attempts, deps.tx);
      expect(deps.mockProbe.backedOff).not.toHaveBeenCalled();

      await stop();
    });

    it('backs off normally when attempts is under the ceiling', async () => {
      const item = pendingItem({ attempts: 2 });
      const otherErr = new RabbitMaximizerError({
        code: 'SOME_OTHER_ERROR' as any,
        message: 'gone',
        functionName: 'test',
      });
      const triggerResult = RabbitResult.err(otherErr);
      deps.queueOrder.getEffectiveOrder.mockResolvedValue([item]);
      deps.reviewTrigger.trigger.mockResolvedValue(triggerResult);

      const scheduler = createScheduler();
      const { stop } = await scheduler.start();

      await awaitTick(scheduler);

      expect(deps.queue.backoff).toHaveBeenCalledWith(item.id, deps.tx);
      expect(deps.queue.markResolved).not.toHaveBeenCalled();
      expect(deps.mockProbe.maxRetriggersExceeded).not.toHaveBeenCalled();

      await stop();
    });

    describe('PR state scan loop', () => {
      it('selects the first open PR and skips merged PRs', async () => {
        const mergedItem = pendingItem();
        const openItem = pendingItem();
        deps.prStateFetcher.fetch.mockReset();
        deps.prStateFetcher.fetch
          .mockResolvedValueOnce({ state: 'closed', merged_at: '2024-01-01', closed_at: null } satisfies PRState)
          .mockResolvedValueOnce({ state: 'open', merged_at: null, closed_at: null } satisfies PRState);
        deps.queueOrder.getEffectiveOrder.mockResolvedValue([mergedItem, openItem]);
        deps.reviewTrigger.trigger.mockResolvedValue(makeTriggerOk());

        const scheduler = createScheduler();
        const { stop } = await scheduler.start();

        await awaitTick(scheduler);

        expect(deps.prStateFetcher.fetch).toHaveBeenCalledTimes(2);
        expect(deps.queue.markResolved).toHaveBeenCalledWith(mergedItem.id, 'pr_merged', deps.tx);
        expect(deps.mockProbe.prClosedDuringScan).toHaveBeenCalledWith(mergedItem.repo_full_name, mergedItem.pr_number, 'merged', deps.tx);
        expect(deps.reviewTrigger.trigger).toHaveBeenCalledWith(openItem, 'scheduler' as any);

        await stop();
      });

      it('skips items whose PR state fetch fails', async () => {
        const failedItem = pendingItem();
        const openItem = pendingItem();
        deps.prStateFetcher.fetch.mockReset();
        deps.prStateFetcher.fetch.mockResolvedValueOnce(undefined).mockResolvedValueOnce({ state: 'open', merged_at: null, closed_at: null } satisfies PRState);
        deps.queueOrder.getEffectiveOrder.mockResolvedValue([failedItem, openItem]);
        deps.reviewTrigger.trigger.mockResolvedValue(makeTriggerOk());

        const scheduler = createScheduler();
        const { stop } = await scheduler.start();

        await awaitTick(scheduler);

        expect(deps.prStateFetcher.fetch).toHaveBeenCalledTimes(2);
        expect(deps.queue.markResolved).not.toHaveBeenCalled();
        expect(deps.reviewTrigger.trigger).toHaveBeenCalledWith(openItem, 'scheduler' as any);

        await stop();
      });

      it('resolves closed-without-merge PR and continues to next item', async () => {
        const closedItem = pendingItem();
        const openItem = pendingItem();
        deps.prStateFetcher.fetch.mockReset();
        deps.prStateFetcher.fetch
          .mockResolvedValueOnce({ state: 'closed', merged_at: null, closed_at: null } satisfies PRState)
          .mockResolvedValueOnce({ state: 'open', merged_at: null, closed_at: null } satisfies PRState);
        deps.queueOrder.getEffectiveOrder.mockResolvedValue([closedItem, openItem]);
        deps.reviewTrigger.trigger.mockResolvedValue(makeTriggerOk());

        const scheduler = createScheduler();
        const { stop } = await scheduler.start();

        await awaitTick(scheduler);

        expect(deps.prStateFetcher.fetch).toHaveBeenCalledTimes(2);
        expect(deps.queue.markResolved).toHaveBeenCalledWith(closedItem.id, 'pr_closed_without_merge', deps.tx);
        expect(deps.mockProbe.prClosedDuringScan).toHaveBeenCalledWith(closedItem.repo_full_name, closedItem.pr_number, 'closed', deps.tx);
        expect(deps.reviewTrigger.trigger).toHaveBeenCalledWith(openItem, 'scheduler' as any);

        await stop();
      });

      it('calls noItemsDue when all candidates are merged or closed', async () => {
        const mergedItem = pendingItem();
        const closedItem = pendingItem();
        deps.prStateFetcher.fetch.mockReset();
        deps.prStateFetcher.fetch
          .mockResolvedValueOnce({ state: 'closed', merged_at: '2024-01-01', closed_at: null } satisfies PRState)
          .mockResolvedValueOnce({ state: 'closed', merged_at: null, closed_at: null } satisfies PRState);
        deps.queueOrder.getEffectiveOrder.mockResolvedValue([mergedItem, closedItem]);

        const scheduler = createScheduler();
        const { stop } = await scheduler.start();

        await awaitTick(scheduler);

        expect(deps.prStateFetcher.fetch).toHaveBeenCalledTimes(2);
        expect(deps.queue.markResolved).toHaveBeenCalledWith(mergedItem.id, 'pr_merged', deps.tx);
        expect(deps.queue.markResolved).toHaveBeenCalledWith(closedItem.id, 'pr_closed_without_merge', deps.tx);
        expect(deps.reviewTrigger.trigger).not.toHaveBeenCalled();
        expect(deps.mockProbe.noItemsDue).toHaveBeenCalled();

        await stop();
      });

      it('resolves without unnecessary transaction when single item is merged', async () => {
        const mergedItem = pendingItem();
        deps.prStateFetcher.fetch.mockReset();
        deps.prStateFetcher.fetch.mockResolvedValue({ state: 'closed', merged_at: '2024-01-01', closed_at: null } satisfies PRState);
        deps.queueOrder.getEffectiveOrder.mockResolvedValue([mergedItem]);

        const scheduler = createScheduler();
        const { stop } = await scheduler.start();

        await awaitTick(scheduler);

        expect(deps.prStateFetcher.fetch).toHaveBeenCalledTimes(1);
        expect(deps.queue.markResolved).toHaveBeenCalledWith(mergedItem.id, 'pr_merged', deps.tx);
        expect(deps.reviewTrigger.trigger).not.toHaveBeenCalled();

        await stop();
      });

      it('skips a candidate whose cooldown_until is still in the future', async () => {
        const item = pendingItem({ cooldown_until: new Date(frozenNow.getTime() + FUTURE_COOLDOWN_MS) });
        deps.queueOrder.getEffectiveOrder.mockResolvedValue([item]);
        deps.reviewTrigger.trigger.mockResolvedValue(makeTriggerOk());

        const scheduler = createScheduler();
        const { stop } = await scheduler.start();

        await awaitTick(scheduler);

        expect(deps.queue.markRetriggerSkipped).toHaveBeenCalledWith(item.id, 'cooldown', deps.tx);
        expect(deps.mockProbe.retriggerSkipped).toHaveBeenCalledWith(item, 'cooldown');
        expect(deps.prStateFetcher.fetch).not.toHaveBeenCalled();
        expect(deps.reviewTrigger.trigger).not.toHaveBeenCalled();
        expect(deps.mockProbe.noItemsDue).toHaveBeenCalled();

        await stop();
      });

      it('does not report a skip when the candidate status changed before recording', async () => {
        const item = pendingItem({ cooldown_until: new Date(frozenNow.getTime() + FUTURE_COOLDOWN_MS) });
        deps.queueOrder.getEffectiveOrder.mockResolvedValue([item]);
        deps.queue.markRetriggerSkipped.mockResolvedValue(false);
        deps.reviewTrigger.trigger.mockResolvedValue(makeTriggerOk());

        const scheduler = createScheduler();
        const { stop } = await scheduler.start();

        await awaitTick(scheduler);

        expect(deps.queue.markRetriggerSkipped).toHaveBeenCalledWith(item.id, 'cooldown', deps.tx);
        expect(deps.mockProbe.retriggerSkipped).not.toHaveBeenCalled();
        expect(deps.prStateFetcher.fetch).not.toHaveBeenCalled();
        expect(deps.reviewTrigger.trigger).not.toHaveBeenCalled();
        expect(deps.mockProbe.noItemsDue).toHaveBeenCalled();

        await stop();
      });

      it('triggers a candidate whose cooldown_until has expired', async () => {
        const item = pendingItem({ cooldown_until: new Date(frozenNow.getTime() - ONE_SECOND_MS) });
        deps.queueOrder.getEffectiveOrder.mockResolvedValue([item]);
        deps.reviewTrigger.trigger.mockResolvedValue(makeTriggerOk());

        const scheduler = createScheduler();
        const { stop } = await scheduler.start();

        await awaitTick(scheduler);

        expect(deps.queue.markRetriggerSkipped).not.toHaveBeenCalled();
        expect(deps.reviewTrigger.trigger).toHaveBeenCalledWith(item, 'scheduler' as any);

        await stop();
      });

      it('skips a candidate still within the settling window', async () => {
        const item = pendingItem({ created_at: new Date(frozenNow.getTime() - ONE_SECOND_MS) });
        deps.queueOrder.getEffectiveOrder.mockResolvedValue([item]);
        deps.reviewTrigger.trigger.mockResolvedValue(makeTriggerOk());

        const scheduler = createScheduler();
        const { stop } = await scheduler.start();

        await awaitTick(scheduler);

        expect(deps.queue.markRetriggerSkipped).toHaveBeenCalledWith(item.id, 'settling', deps.tx);
        expect(deps.mockProbe.retriggerSkipped).toHaveBeenCalledWith(item, 'settling');
        expect(deps.prStateFetcher.fetch).not.toHaveBeenCalled();
        expect(deps.reviewTrigger.trigger).not.toHaveBeenCalled();
        expect(deps.mockProbe.noItemsDue).toHaveBeenCalled();

        await stop();
      });

      it('triggers a candidate exactly at the settling boundary', async () => {
        const item = pendingItem({ created_at: new Date(frozenNow.getTime() - SETTLING_WINDOW_MS) });
        deps.queueOrder.getEffectiveOrder.mockResolvedValue([item]);
        deps.reviewTrigger.trigger.mockResolvedValue(makeTriggerOk());

        const scheduler = createScheduler();
        const { stop } = await scheduler.start();

        await awaitTick(scheduler);

        expect(deps.queue.markRetriggerSkipped).not.toHaveBeenCalled();
        expect(deps.reviewTrigger.trigger).toHaveBeenCalledWith(item, 'scheduler' as any);

        await stop();
      });

      it('triggers a candidate older than the settling boundary', async () => {
        const item = pendingItem({ created_at: new Date(frozenNow.getTime() - SETTLING_WINDOW_MS * OLDER_THAN_SETTLING_MULTIPLIER) });
        deps.queueOrder.getEffectiveOrder.mockResolvedValue([item]);
        deps.reviewTrigger.trigger.mockResolvedValue(makeTriggerOk());

        const scheduler = createScheduler();
        const { stop } = await scheduler.start();

        await awaitTick(scheduler);

        expect(deps.queue.markRetriggerSkipped).not.toHaveBeenCalled();
        expect(deps.reviewTrigger.trigger).toHaveBeenCalledWith(item, 'scheduler' as any);

        await stop();
      });

      it('defers remaining candidates when terminal resolutions exhaust the scan budget', async () => {
        const mergedItems = [pendingItem(), pendingItem(), pendingItem(), pendingItem(), pendingItem()];
        deps.config = generateConfigData({ SCHEDULER_MAX_PR_STATE_FETCHES_PER_TICK: SCAN_FETCH_BUDGET });
        deps.prStateFetcher.fetch.mockReset();
        deps.prStateFetcher.fetch.mockResolvedValue({ state: 'closed', merged_at: '2024-01-01', closed_at: null } satisfies PRState);
        deps.queueOrder.getEffectiveOrder.mockResolvedValue(mergedItems);

        const scheduler = createScheduler();
        const { stop } = await scheduler.start();

        await awaitTick(scheduler);

        expect(deps.prStateFetcher.fetch).toHaveBeenCalledTimes(SCAN_FETCH_BUDGET);
        expect(deps.queue.markResolved).toHaveBeenCalledWith(mergedItems[0].id, 'pr_merged', deps.tx);
        expect(deps.queue.markResolved).toHaveBeenCalledWith(mergedItems[1].id, 'pr_merged', deps.tx);
        expect(deps.queue.markResolved).toHaveBeenCalledWith(mergedItems[2].id, 'pr_merged', deps.tx);
        expect(deps.queue.markResolved).not.toHaveBeenCalledWith(mergedItems[3].id, 'pr_merged', deps.tx);
        expect(deps.queue.markResolved).not.toHaveBeenCalledWith(mergedItems[4].id, 'pr_merged', deps.tx);
        expect(deps.reviewTrigger.trigger).not.toHaveBeenCalled();
        expect(deps.mockProbe.scanBudgetExhausted).toHaveBeenCalled();
        expect(deps.mockProbe.noItemsDue).not.toHaveBeenCalled();

        await stop();
      });

      it('triggers an open PR found on the last fetch within the scan budget', async () => {
        const mergedItem = pendingItem();
        const closedItem = pendingItem();
        const openItem = pendingItem();
        deps.config = generateConfigData({ SCHEDULER_MAX_PR_STATE_FETCHES_PER_TICK: SCAN_FETCH_BUDGET });
        deps.prStateFetcher.fetch.mockReset();
        deps.prStateFetcher.fetch
          .mockResolvedValueOnce({ state: 'closed', merged_at: '2024-01-01', closed_at: null } satisfies PRState)
          .mockResolvedValueOnce({ state: 'closed', merged_at: null, closed_at: null } satisfies PRState)
          .mockResolvedValueOnce({ state: 'open', merged_at: null, closed_at: null } satisfies PRState);
        deps.queueOrder.getEffectiveOrder.mockResolvedValue([mergedItem, closedItem, openItem]);
        deps.reviewTrigger.trigger.mockResolvedValue(makeTriggerOk());

        const scheduler = createScheduler();
        const { stop } = await scheduler.start();

        await awaitTick(scheduler);

        expect(deps.prStateFetcher.fetch).toHaveBeenCalledTimes(SCAN_FETCH_BUDGET);
        expect(deps.queue.markResolved).toHaveBeenCalledWith(mergedItem.id, 'pr_merged', deps.tx);
        expect(deps.queue.markResolved).toHaveBeenCalledWith(closedItem.id, 'pr_closed_without_merge', deps.tx);
        expect(deps.reviewTrigger.trigger).toHaveBeenCalledWith(openItem, 'scheduler' as any);
        expect(deps.mockProbe.scanBudgetExhausted).not.toHaveBeenCalled();
        expect(deps.mockProbe.noItemsDue).not.toHaveBeenCalled();

        await stop();
      });

      it('does not count cooldown skips against the scan budget', async () => {
        const coolingItem = pendingItem({ cooldown_until: new Date(frozenNow.getTime() + FUTURE_COOLDOWN_MS) });
        const mergedItems = [pendingItem(), pendingItem(), pendingItem(), pendingItem()];
        deps.config = generateConfigData({ SCHEDULER_MAX_PR_STATE_FETCHES_PER_TICK: SCAN_FETCH_BUDGET });
        deps.prStateFetcher.fetch.mockReset();
        deps.prStateFetcher.fetch.mockResolvedValue({ state: 'closed', merged_at: '2024-01-01', closed_at: null } satisfies PRState);
        deps.queueOrder.getEffectiveOrder.mockResolvedValue([coolingItem, ...mergedItems]);

        const scheduler = createScheduler();
        const { stop } = await scheduler.start();

        await awaitTick(scheduler);

        expect(deps.queue.markRetriggerSkipped).toHaveBeenCalledWith(coolingItem.id, 'cooldown', deps.tx);
        expect(deps.prStateFetcher.fetch).toHaveBeenCalledTimes(SCAN_FETCH_BUDGET);
        expect(deps.queue.markResolved).toHaveBeenCalledWith(mergedItems[0].id, 'pr_merged', deps.tx);
        expect(deps.queue.markResolved).toHaveBeenCalledWith(mergedItems[1].id, 'pr_merged', deps.tx);
        expect(deps.queue.markResolved).toHaveBeenCalledWith(mergedItems[2].id, 'pr_merged', deps.tx);
        expect(deps.queue.markResolved).not.toHaveBeenCalledWith(mergedItems[3].id, 'pr_merged', deps.tx);
        expect(deps.reviewTrigger.trigger).not.toHaveBeenCalled();
        expect(deps.mockProbe.scanBudgetExhausted).toHaveBeenCalled();
        expect(deps.mockProbe.noItemsDue).not.toHaveBeenCalled();

        await stop();
      });

      it('counts failed state fetches against the scan budget', async () => {
        const openItem = pendingItem();
        const failedItems = [pendingItem(), pendingItem(), pendingItem()];
        deps.config = generateConfigData({ SCHEDULER_MAX_PR_STATE_FETCHES_PER_TICK: SCAN_FETCH_BUDGET });
        deps.prStateFetcher.fetch.mockReset();
        deps.prStateFetcher.fetch.mockResolvedValue(undefined);
        deps.queueOrder.getEffectiveOrder.mockResolvedValue([...failedItems, openItem]);

        const scheduler = createScheduler();
        const { stop } = await scheduler.start();

        await awaitTick(scheduler);

        expect(deps.prStateFetcher.fetch).toHaveBeenCalledTimes(SCAN_FETCH_BUDGET);
        expect(deps.queue.markResolved).not.toHaveBeenCalled();
        expect(deps.reviewTrigger.trigger).not.toHaveBeenCalled();
        expect(deps.mockProbe.scanBudgetExhausted).toHaveBeenCalled();
        expect(deps.mockProbe.noItemsDue).not.toHaveBeenCalled();

        await stop();
      });

      it('defers after resolving a closed-without-merge PR on the last fetch within the scan budget', async () => {
        const mergedItem = pendingItem();
        const closedItem = pendingItem();
        const finalClosedItem = pendingItem();
        const deferredItem = pendingItem();
        deps.config = generateConfigData({ SCHEDULER_MAX_PR_STATE_FETCHES_PER_TICK: SCAN_FETCH_BUDGET });
        deps.prStateFetcher.fetch.mockReset();
        deps.prStateFetcher.fetch
          .mockResolvedValueOnce({ state: 'closed', merged_at: '2024-01-01', closed_at: null } satisfies PRState)
          .mockResolvedValue({ state: 'closed', merged_at: null, closed_at: null } satisfies PRState);
        deps.queueOrder.getEffectiveOrder.mockResolvedValue([mergedItem, closedItem, finalClosedItem, deferredItem]);

        const scheduler = createScheduler();
        const { stop } = await scheduler.start();

        await awaitTick(scheduler);

        expect(deps.prStateFetcher.fetch).toHaveBeenCalledTimes(SCAN_FETCH_BUDGET);
        expect(deps.queue.markResolved).toHaveBeenCalledWith(mergedItem.id, 'pr_merged', deps.tx);
        expect(deps.queue.markResolved).toHaveBeenCalledWith(closedItem.id, 'pr_closed_without_merge', deps.tx);
        expect(deps.queue.markResolved).toHaveBeenCalledWith(finalClosedItem.id, 'pr_closed_without_merge', deps.tx);
        expect(deps.queue.markResolved).not.toHaveBeenCalledWith(deferredItem.id, 'pr_merged', deps.tx);
        expect(deps.queue.markResolved).not.toHaveBeenCalledWith(deferredItem.id, 'pr_closed_without_merge', deps.tx);
        expect(deps.reviewTrigger.trigger).not.toHaveBeenCalled();
        expect(deps.mockProbe.scanBudgetExhausted).toHaveBeenCalled();
        expect(deps.mockProbe.noItemsDue).not.toHaveBeenCalled();

        await stop();
      });
    });
  });
});
