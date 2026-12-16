import { PrState, SkipReason } from '../../src/domain.js';
import { RabbitMaximizerError } from '../../src/errors/index.js';
import { SchedulerProbe } from '../../src/probes/index.js';
import { withTestExecutionContext } from '../external-deps/couimet/execution-context-testing/index.js';
import { createMockTx } from '../external-deps/couimet/prisma-testing/index.js';
import { createMockEventRepo, generateEventTraceContext, generateQueueItemHydrationData, generateReviewRef } from '../helpers/index.js';

import { getUniqueDate, getUniqueInt, getUniqueString } from '@couimet/dynamic-testing';
import { createMockLogger } from '@couimet/logger-contract-testing';
import { beforeEach, describe, expect, it, jest } from '@jest/globals';

const BASE_BACKOFF_MS = 60_000;
const MAX_BACKOFF_MS = 3_600_000;
const MAX_RETRIGGER_ATTEMPTS = 10;

describe('SchedulerProbe', () => {
  let events: ReturnType<typeof createMockEventRepo>;
  let eventTrace: { correlationId: string; requestId: string; version: string };
  let logger: ReturnType<typeof createMockLogger>;

  const runInContext = <T>(fn: () => Promise<T>): Promise<T> =>
    withTestExecutionContext({ correlationId: eventTrace.correlationId, requestId: eventTrace.requestId, attributes: { version: eventTrace.version } }, fn);

  beforeEach(() => {
    eventTrace = generateEventTraceContext();
    events = createMockEventRepo();
    logger = createMockLogger();
  });

  const createProbe = () => new SchedulerProbe(BASE_BACKOFF_MS, MAX_BACKOFF_MS, MAX_RETRIGGER_ATTEMPTS, events, logger);

  describe('pruningCompleted', () => {
    it('logs debug', () => {
      const probe = createProbe();
      probe.pruningCompleted();
      expect(logger.debug).toHaveBeenCalledWith({ fn: 'SchedulerProbe.pruningCompleted' }, 'Pruning completed');
    });
  });

  describe('tickSkippedRateLimit', () => {
    it('logs debug when the GitHub rate-limit window holds', () => {
      const probe = createProbe();
      probe.tickSkippedRateLimit();
      expect(logger.debug).toHaveBeenCalledWith({ fn: 'SchedulerProbe.tickSkippedRateLimit' }, 'Tick skipped: GitHub rate limit window active');
    });
  });

  describe('tickSkippedScanInFlight', () => {
    it('logs debug with the scan age and the retry wait', () => {
      const scanAgeMs = getUniqueInt();
      const retryAfterMs = getUniqueInt();
      const probe = createProbe();

      probe.tickSkippedScanInFlight(scanAgeMs, retryAfterMs);

      expect(logger.debug).toHaveBeenCalledWith(
        { fn: 'SchedulerProbe.tickSkippedScanInFlight', scanAgeMs, retryAfterMs },
        'Tick deferred: a detection poll is in flight',
      );
    });
  });

  describe('tickProceedingPastStaleScan', () => {
    it('logs info with the scan age', () => {
      const scanAgeMs = getUniqueInt();
      const probe = createProbe();

      probe.tickProceedingPastStaleScan(scanAgeMs);

      expect(logger.info).toHaveBeenCalledWith(
        { fn: 'SchedulerProbe.tickProceedingPastStaleScan', scanAgeMs },
        'Detection poll marker is stale; proceeding with selection',
      );
    });
  });

  describe('staleRetriggeredResolved', () => {
    it('logs info with count', () => {
      const probe = createProbe();
      const count = 3;
      probe.staleRetriggeredResolved(count);
      expect(logger.info).toHaveBeenCalledWith({ fn: 'SchedulerProbe.staleRetriggeredResolved', count }, 'Resolved stale retriggered items');
    });
  });

  describe('schedulerPaused', () => {
    it('logs debug', () => {
      const probe = createProbe();
      probe.schedulerPaused();
      expect(logger.debug).toHaveBeenCalledWith({ fn: 'SchedulerProbe.schedulerPaused' }, 'Scheduler is paused; skipping tick');
    });
  });

  describe('tickSkippedAwaitingAcknowledgement', () => {
    it('logs info', () => {
      const probe = createProbe();
      probe.tickSkippedAwaitingAcknowledgement();
      expect(logger.info).toHaveBeenCalledWith(
        { fn: 'SchedulerProbe.tickSkippedAwaitingAcknowledgement' },
        'Awaiting CodeRabbit acknowledgement; skipping tick',
      );
    });
  });

  describe('tickSkippedCooldown', () => {
    it('logs debug', () => {
      const probe = createProbe();
      probe.tickSkippedCooldown();
      expect(logger.debug).toHaveBeenCalledWith({ fn: 'SchedulerProbe.tickSkippedCooldown' }, 'Tick skipped: review cooldown active');
    });
  });

  describe('retriggerSkipped', () => {
    it('logs debug with item and reason', () => {
      const ref = generateReviewRef();
      const item = generateQueueItemHydrationData({ repo_full_name: ref.repoFullName, pr_number: ref.prNumber });
      const probe = createProbe();
      probe.retriggerSkipped(item, SkipReason.cooldown);
      expect(logger.debug).toHaveBeenCalledWith(
        { fn: 'SchedulerProbe.retriggerSkipped', repo: ref.repoFullName, pr: ref.prNumber, queueId: item.id, reason: 'cooldown' },
        'Retrigger skipped for this candidate',
      );
    });
  });

  describe('headAlreadyReviewed', () => {
    it('logs info with the item context and the reviewed head sha', () => {
      const ref = generateReviewRef();
      const item = generateQueueItemHydrationData({ repo_full_name: ref.repoFullName, pr_number: ref.prNumber });
      const reviewedHeadSha = getUniqueString({ prefix: 'sha-' });
      const probe = createProbe();
      probe.withItem(item);

      probe.headAlreadyReviewed(reviewedHeadSha);

      expect(logger.info).toHaveBeenCalledWith(
        { fn: 'SchedulerProbe.headAlreadyReviewed', repo: ref.repoFullName, pr: ref.prNumber, queueId: item.id, reviewedHeadSha },
        'A recorded review covers the PR head; resolved the queue item',
      );
    });
  });

  describe('noItemsDue', () => {
    it('logs debug', () => {
      const probe = createProbe();
      probe.noItemsDue();
      expect(logger.debug).toHaveBeenCalledWith({ fn: 'SchedulerProbe.noItemsDue' }, 'No items due for retrigger');
    });
  });

  describe('scanBudgetExhausted', () => {
    it('logs debug', () => {
      const probe = createProbe();
      probe.scanBudgetExhausted();
      expect(logger.debug).toHaveBeenCalledWith(
        { fn: 'SchedulerProbe.scanBudgetExhausted' },
        'PR-state scan budget exhausted; deferring remaining candidates to a later tick',
      );
    });
  });

  describe('withItem', () => {
    it('switches item context for subsequent probe calls', async () => {
      const firstRef = generateReviewRef();
      const firstItem = generateQueueItemHydrationData({ repo_full_name: firstRef.repoFullName, pr_number: firstRef.prNumber });
      const firstRescheduleEarliest = getUniqueDate();
      const secondRef = generateReviewRef();
      const secondItem = generateQueueItemHydrationData({ repo_full_name: secondRef.repoFullName, pr_number: secondRef.prNumber });
      const secondRescheduleEarliest = getUniqueDate();
      const probe = createProbe();

      probe.withItem(firstItem);
      const firstError = new RabbitMaximizerError({
        code: 'RETRIGGER_STALE_COMMENT_RESCHEDULE' as any,
        message: 'test',
        functionName: 'test',
        details: { rescheduleEarliest: firstRescheduleEarliest.toISOString(), sourceComment: { commentId: 1, commentUrl: 'https://gh/c/1' } },
      });
      await probe.triggerFailed(firstError, createMockTx());
      expect(logger.info).toHaveBeenCalledWith(
        {
          fn: 'SchedulerProbe.rescheduled',
          repo: firstRef.repoFullName,
          pr: firstRef.prNumber,
          queueId: firstItem.id,
          rescheduleEarliest: firstRescheduleEarliest,
          error: firstError,
        },
        'Stale source comment replaced; rescheduled with updated time',
      );

      probe.withItem(secondItem);
      const secondError = new RabbitMaximizerError({
        code: 'RETRIGGER_STALE_COMMENT_RESCHEDULE' as any,
        message: 'test',
        functionName: 'test',
        details: { rescheduleEarliest: secondRescheduleEarliest.toISOString(), sourceComment: { commentId: 2, commentUrl: 'https://gh/c/2' } },
      });
      await probe.triggerFailed(secondError, createMockTx());
      expect(logger.info).toHaveBeenCalledWith(
        {
          fn: 'SchedulerProbe.rescheduled',
          repo: secondRef.repoFullName,
          pr: secondRef.prNumber,
          queueId: secondItem.id,
          rescheduleEarliest: secondRescheduleEarliest,
          error: secondError,
        },
        'Stale source comment replaced; rescheduled with updated time',
      );
    });
  });

  describe('retriggered', () => {
    it('records event and logs info', async () => {
      const ref = generateReviewRef();
      const item = generateQueueItemHydrationData({ repo_full_name: ref.repoFullName, pr_number: ref.prNumber });
      const retriggeredCommentUrl = getUniqueString({ prefix: 'https://gh/c/posted-' });
      const tx = createMockTx();
      const probe = createProbe();
      probe.withItem(item);
      await runInContext(() => probe.retriggered(retriggeredCommentUrl, tx));
      expect(events.record as jest.Mock<any>).toHaveBeenCalledWith(
        {
          type: 'retriggered',
          repo_full_name: ref.repoFullName,
          pr_number: ref.prNumber,
          correlation_id: eventTrace.correlationId,
          request_id: eventTrace.requestId,
          version: eventTrace.version,
          payload: { source_comment_url: item.source_comment_url, retriggered_comment_url: retriggeredCommentUrl },
        },
        tx,
      );
      expect(logger.info).toHaveBeenCalledWith(
        { fn: 'SchedulerProbe.retriggered', repo: ref.repoFullName, pr: ref.prNumber, queueId: item.id },
        'Review retriggered',
      );
    });
  });

  describe('prClosedDuringScan', () => {
    it('records a dismissed event with prMerged reason for merged PRs', async () => {
      const ref = generateReviewRef();
      const tx = createMockTx();
      const probe = createProbe();
      await runInContext(() => probe.prClosedDuringScan(ref.repoFullName, ref.prNumber, PrState.merged, tx));
      expect(events.record as jest.Mock<any>).toHaveBeenCalledWith(
        {
          type: 'dismissed',
          repo_full_name: ref.repoFullName,
          pr_number: ref.prNumber,
          correlation_id: eventTrace.correlationId,
          request_id: eventTrace.requestId,
          version: eventTrace.version,
          payload: { reason: 'prMerged' },
        },
        tx,
      );
      expect(logger.info).toHaveBeenCalledWith(
        { fn: 'SchedulerProbe.prClosedDuringScan', repo: ref.repoFullName, pr: ref.prNumber, prState: 'merged', reason: 'prMerged' },
        'PR closed or merged during scheduler scan; dismissed',
      );
    });

    it('records a dismissed event with prClosedWithoutMerge reason for closed PRs', async () => {
      const ref = generateReviewRef();
      const tx = createMockTx();
      const probe = createProbe();
      await runInContext(() => probe.prClosedDuringScan(ref.repoFullName, ref.prNumber, PrState.closed, tx));
      expect(events.record as jest.Mock<any>).toHaveBeenCalledWith(
        {
          type: 'dismissed',
          repo_full_name: ref.repoFullName,
          pr_number: ref.prNumber,
          correlation_id: eventTrace.correlationId,
          request_id: eventTrace.requestId,
          version: eventTrace.version,
          payload: { reason: 'prClosedWithoutMerge' },
        },
        tx,
      );
      expect(logger.info).toHaveBeenCalledWith(
        { fn: 'SchedulerProbe.prClosedDuringScan', repo: ref.repoFullName, pr: ref.prNumber, prState: 'closed', reason: 'prClosedWithoutMerge' },
        'PR closed or merged during scheduler scan; dismissed',
      );
    });
  });

  describe('prDeleted', () => {
    it('records a dismissed event and logs info', async () => {
      const ref = generateReviewRef();
      const item = generateQueueItemHydrationData({ repo_full_name: ref.repoFullName, pr_number: ref.prNumber });
      const status = getUniqueInt();
      const tx = createMockTx();
      const probe = createProbe();
      probe.withItem(item);
      await runInContext(() => probe.prDeleted(status, tx));
      expect(events.record as jest.Mock<any>).toHaveBeenCalledWith(
        {
          type: 'dismissed',
          repo_full_name: ref.repoFullName,
          pr_number: ref.prNumber,
          correlation_id: eventTrace.correlationId,
          request_id: eventTrace.requestId,
          version: eventTrace.version,
          payload: { reason: 'prDeleted' },
        },
        tx,
      );
      expect(logger.info).toHaveBeenCalledWith(
        { fn: 'SchedulerProbe.prDeleted', repo: ref.repoFullName, pr: ref.prNumber, queueId: item.id, status },
        'PR not found (deleted); dismissed',
      );
    });
  });

  describe('maxRetriggersExceeded', () => {
    it('records a failed event and logs warn', async () => {
      const ref = generateReviewRef();
      const item = generateQueueItemHydrationData({ repo_full_name: ref.repoFullName, pr_number: ref.prNumber });
      const retriggerCount = getUniqueInt();
      const tx = createMockTx();
      const probe = createProbe();
      probe.withItem(item);
      await runInContext(() => probe.maxRetriggersExceeded(retriggerCount, tx));
      expect(events.record as jest.Mock<any>).toHaveBeenCalledWith(
        {
          type: 'failed',
          repo_full_name: ref.repoFullName,
          pr_number: ref.prNumber,
          correlation_id: eventTrace.correlationId,
          request_id: eventTrace.requestId,
          version: eventTrace.version,
          payload: { reason: 'max_retrigger_attempts_exceeded', retrigger_count: retriggerCount, max: MAX_RETRIGGER_ATTEMPTS },
        },
        tx,
      );
      expect(logger.warn).toHaveBeenCalledWith(
        { fn: 'SchedulerProbe.maxRetriggersExceeded', repo: ref.repoFullName, pr: ref.prNumber, queueId: item.id, retriggerCount, max: MAX_RETRIGGER_ATTEMPTS },
        'Max retrigger attempts exceeded; marking failed',
      );
    });
  });

  describe('backedOff', () => {
    it('logs warn without recording event', async () => {
      const ref = generateReviewRef();
      const item = generateQueueItemHydrationData({ repo_full_name: ref.repoFullName, pr_number: ref.prNumber });
      const backoffMs = getUniqueInt();
      const attempts = getUniqueInt();
      const error = getUniqueString({ prefix: 'err-' });
      const tx = createMockTx();
      const probe = createProbe();
      probe.withItem(item);
      await probe.backedOff(backoffMs, attempts, error, tx);
      expect(events.record as jest.Mock<any>).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledWith(
        { fn: 'SchedulerProbe.backedOff', repo: ref.repoFullName, pr: ref.prNumber, queueId: item.id, backoffMs, attempts, error },
        'Post retrigger failed; rescheduled with backoff',
      );
    });
  });

  describe('triggerFailed', () => {
    it('calls rescheduled on RETRIGGER_STALE_COMMENT_RESCHEDULE', async () => {
      const ref = generateReviewRef();
      const item = generateQueueItemHydrationData({ repo_full_name: ref.repoFullName, pr_number: ref.prNumber });
      const rescheduleEarliest = getUniqueDate();
      const newComment = { commentId: getUniqueInt(), commentUrl: getUniqueString({ prefix: 'https://gh/c/' }) };
      const tx = createMockTx();
      const error = new RabbitMaximizerError({
        code: 'RETRIGGER_STALE_COMMENT_RESCHEDULE' as any,
        message: 'test',
        functionName: 'test',
        details: { rescheduleEarliest: rescheduleEarliest.toISOString(), sourceComment: newComment },
      });
      const probe = createProbe();
      probe.withItem(item);
      await probe.triggerFailed(error, tx);
      expect(logger.info).toHaveBeenCalledWith(
        { fn: 'SchedulerProbe.rescheduled', repo: ref.repoFullName, pr: ref.prNumber, queueId: item.id, rescheduleEarliest, error },
        'Stale source comment replaced; rescheduled with updated time',
      );
    });

    it('backs off on non-RESCHEDULE error code', async () => {
      const ref = generateReviewRef();
      const item = generateQueueItemHydrationData({ repo_full_name: ref.repoFullName, pr_number: ref.prNumber });
      const tx = createMockTx();
      const error = new RabbitMaximizerError({
        code: 'RETRIGGER_STALE_COMMENT_SKIP' as any,
        message: 'test',
        functionName: 'test',
      });
      const probe = createProbe();
      probe.withItem(item);
      await probe.triggerFailed(error, tx);
      expect(logger.warn).toHaveBeenCalledWith(
        { fn: 'SchedulerProbe.skipped', repo: ref.repoFullName, pr: ref.prNumber, queueId: item.id, backoffMs: BASE_BACKOFF_MS, error },
        `Stale source comment with no replacement; rescheduled with backoff (code: RETRIGGER_STALE_COMMENT_SKIP)`,
      );
    });
  });

  describe('tickFailed', () => {
    it('logs warn with error', () => {
      const error = getUniqueString({ prefix: 'err-' });
      const probe = createProbe();
      probe.tickFailed(error);
      expect(logger.warn).toHaveBeenCalledWith({ fn: 'SchedulerProbe.tickFailed', error }, 'executeTick failed before item was fetched');
    });
  });
});
