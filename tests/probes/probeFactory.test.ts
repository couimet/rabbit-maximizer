import { EventRepository, type PullRequestRepository, type QueueRepository } from '../../src/db/index.js';
import { CommentDetectionMethod, IgnoreRuleField } from '../../src/domain.js';
import {
  DetectedProbe,
  DirectCommentCheckProbe,
  EnqueueProbe,
  ExclusionSweeperProbe,
  HeadDriftProbe,
  MarkQueueItemReviewedProbe,
  ProbeFactory,
  PrScannerProbe,
  PrunerProbe,
  RefusalSweeperProbe,
  ReviewDetectorProbe,
  ReviewRetriggerProbe,
  SchedulerProbe,
  StaleCommentSweeperProbe,
} from '../../src/probes/index.js';
import { TYPES } from '../../src/server-domain.js';
import type { QueueItem, UnreviewedHeadPR } from '../../src/types/index.js';
import { createMockEventRepo, createMockPrismaClient, generateReviewRef } from '../helpers/index.js';

import { getUniqueDate, getUniqueInt, getUniqueString, getUuid } from '@couimet/dynamic-testing';
import type { Logger } from '@couimet/logger-contract';
import { createMockLogger } from '@couimet/logger-contract-testing';
import { describe, expect, it } from '@jest/globals';
import type { Prisma, PrismaClient } from '@prisma/client';
import { Container } from 'inversify';

const BASE_BACKOFF_MS = 60_000;
const MAX_BACKOFF_MS = 3_600_000;
const MAX_RETRIGGER_ATTEMPTS = 10;
const MATCHED_PATTERN = '^\\[WIP\\]';

describe('ProbeFactory', () => {
  const makeMocks = () => {
    const eventRepository = createMockEventRepo();
    const logger = createMockLogger();
    return { eventRepository, logger };
  };

  it('creates a DetectedProbe with the provided observation context', () => {
    const { eventRepository, logger } = makeMocks();
    const factory = new ProbeFactory(eventRepository, logger);
    const ref = generateReviewRef();
    const probe = factory.createDetectedProbe({
      repo_full_name: ref.repoFullName,
      pr_number: ref.prNumber,
      source_ts: getUniqueDate(),
      source_comment_url: ref.commentUrl,
      coderabbit_run_id: getUuid(),
      detectedVia: CommentDetectionMethod.Search,
    });
    expect(probe).toBeInstanceOf(DetectedProbe);
  });

  it('creates a MarkQueueItemReviewedProbe with the current observation context', () => {
    const { eventRepository, logger } = makeMocks();
    const factory = new ProbeFactory(eventRepository, logger);
    const probe = factory.createMarkQueueItemReviewedProbe('test-uuid');
    expect(probe).toBeInstanceOf(MarkQueueItemReviewedProbe);
  });

  it('creates an EnqueueProbe', () => {
    const { eventRepository, logger } = makeMocks();
    const factory = new ProbeFactory(eventRepository, logger);
    const probe = factory.createEnqueueProbe({} as Prisma.TransactionClient);
    expect(probe).toBeInstanceOf(EnqueueProbe);
  });

  it('creates a SchedulerProbe', () => {
    const { eventRepository, logger } = makeMocks();
    const factory = new ProbeFactory(eventRepository, logger);
    const probe = factory.createSchedulerProbe({ baseBackoff: BASE_BACKOFF_MS, maxBackoff: MAX_BACKOFF_MS, maxRetriggerAttempts: MAX_RETRIGGER_ATTEMPTS });
    expect(probe).toBeInstanceOf(SchedulerProbe);
  });

  it('creates a PrunerProbe', () => {
    const { eventRepository, logger } = makeMocks();
    const factory = new ProbeFactory(eventRepository, logger);
    const probe = factory.createPrunerProbe();
    expect(probe).toBeInstanceOf(PrunerProbe);
  });

  it('creates a PrScannerProbe', () => {
    const { eventRepository, logger } = makeMocks();
    const factory = new ProbeFactory(eventRepository, logger);
    const probe = factory.createPrScannerProbe();
    expect(probe).toBeInstanceOf(PrScannerProbe);
    probe.scanStarted();
    expect(logger.info).toHaveBeenCalledWith({ fn: 'PrScannerProbe.scanStarted' }, 'PR scan started');
  });

  it('creates a ReviewDetectorProbe', () => {
    const { eventRepository, logger } = makeMocks();
    const factory = new ProbeFactory(eventRepository, logger);
    const probe = factory.createReviewDetectorProbe();
    expect(probe).toBeInstanceOf(ReviewDetectorProbe);
  });

  it('creates a DirectCommentCheckProbe', () => {
    const { eventRepository, logger } = makeMocks();
    const factory = new ProbeFactory(eventRepository, logger);
    const probe = factory.createDirectCommentCheckProbe();
    expect(probe).toBeInstanceOf(DirectCommentCheckProbe);
  });

  it('creates a ReviewRetriggerProbe', () => {
    const { eventRepository, logger } = makeMocks();
    const factory = new ProbeFactory(eventRepository, logger);
    const ref = generateReviewRef();
    const probe = factory.createReviewRetriggerProbe({
      id: getUniqueInt(),
      repo_full_name: ref.repoFullName,
      pr_number: ref.prNumber,
    } as QueueItem);
    expect(probe).toBeInstanceOf(ReviewRetriggerProbe);
  });

  it('creates a RefusalSweeperProbe wired to the factory logger', () => {
    const { eventRepository, logger } = makeMocks();
    const factory = new ProbeFactory(eventRepository, logger);
    const probe = factory.createRefusalSweeperProbe();
    expect(probe).toBeInstanceOf(RefusalSweeperProbe);

    const ref = generateReviewRef();
    const sweepCount = getUniqueInt();
    const checkedCount = getUniqueInt();
    const refusedCount = getUniqueInt();

    probe.sweepStarted(sweepCount);
    expect(logger.info).toHaveBeenCalledWith(
      { fn: 'RefusalSweeperProbe.sweepStarted', count: sweepCount },
      'Sweeping active queue items for permanent CodeRabbit refusals',
    );

    const sweepError = new Error('sweep failed');
    probe.itemFailed(ref.repoFullName, ref.prNumber, ref.commentId, sweepError);
    expect(logger.warn).toHaveBeenCalledWith(
      { fn: 'RefusalSweeperProbe.itemFailed', repo: ref.repoFullName, pr: ref.prNumber, sourceCommentId: ref.commentId, error: sweepError },
      'Failed to sweep one queue item; skipping it and continuing',
    );

    probe.completed(checkedCount, refusedCount);
    expect(logger.info).toHaveBeenCalledWith(
      { fn: 'RefusalSweeperProbe.completed', checked: checkedCount, refused: refusedCount },
      'Permanent refusal sweep completed',
    );
  });

  it('creates an ExclusionSweeperProbe wired to the factory logger', () => {
    const { eventRepository, logger } = makeMocks();
    const factory = new ProbeFactory(eventRepository, logger);
    const probe = factory.createExclusionSweeperProbe();
    expect(probe).toBeInstanceOf(ExclusionSweeperProbe);

    const ref = generateReviewRef();
    const pullRequestId = getUniqueInt();
    const sweepCount = getUniqueInt();
    const checkedCount = getUniqueInt();
    const excludedCount = getUniqueInt();

    probe.sweepStarted(sweepCount);
    expect(logger.info).toHaveBeenCalledWith(
      { fn: 'ExclusionSweeperProbe.sweepStarted', count: sweepCount },
      'Sweeping active queue items for ignore-rule matches',
    );
    probe.excluded(ref.repoFullName, ref.prNumber, pullRequestId, { field: IgnoreRuleField.title, pattern: MATCHED_PATTERN });
    expect(logger.info).toHaveBeenCalledWith(
      { fn: 'ExclusionSweeperProbe.excluded', repo: ref.repoFullName, pr: ref.prNumber, pullRequestId, matchedField: 'title', matchedPattern: MATCHED_PATTERN },
      'Excluded a queue item at boot because its pull request matched an ignore rule',
    );

    const sweepError = new Error('sweep failed');
    probe.itemFailed(ref.repoFullName, ref.prNumber, pullRequestId, sweepError);
    expect(logger.warn).toHaveBeenCalledWith(
      { fn: 'ExclusionSweeperProbe.itemFailed', repo: ref.repoFullName, pr: ref.prNumber, pullRequestId, error: sweepError },
      'Failed to sweep one queue item; skipping it and continuing',
    );

    probe.completed(checkedCount, excludedCount);
    expect(logger.info).toHaveBeenCalledWith(
      { fn: 'ExclusionSweeperProbe.completed', checked: checkedCount, excluded: excludedCount },
      'Ignore-rule sweep completed',
    );
  });

  it('creates a StaleCommentSweeperProbe wired to the factory logger', () => {
    const { eventRepository, logger } = makeMocks();
    const factory = new ProbeFactory(eventRepository, logger);
    const probe = factory.createStaleCommentSweeperProbe();
    expect(probe).toBeInstanceOf(StaleCommentSweeperProbe);

    const ref = generateReviewRef();
    const sweepCount = getUniqueInt();
    const checkedCount = getUniqueInt();
    const processedCount = getUniqueInt();

    probe.sweepStarted(sweepCount);
    expect(logger.info).toHaveBeenCalledWith(
      { fn: 'StaleCommentSweeperProbe.sweepStarted', count: sweepCount },
      'Sweeping resolved stale-comment items for swallowed edits',
    );

    const sweepError = new Error('sweep failed');
    probe.itemFailed(ref.repoFullName, ref.prNumber, ref.commentId, sweepError);
    expect(logger.warn).toHaveBeenCalledWith(
      { fn: 'StaleCommentSweeperProbe.itemFailed', repo: ref.repoFullName, pr: ref.prNumber, sourceCommentId: ref.commentId, error: sweepError },
      'Failed to sweep one stale-comment item; skipping it and continuing',
    );

    probe.completed(checkedCount, processedCount);
    expect(logger.info).toHaveBeenCalledWith(
      { fn: 'StaleCommentSweeperProbe.completed', checked: checkedCount, processed: processedCount },
      'Stale-comment recovery sweep completed',
    );
  });

  it('creates a HeadDriftProbe wired to the factory logger', () => {
    const { eventRepository, logger } = makeMocks();
    const factory = new ProbeFactory(eventRepository, logger);
    const probe = factory.createHeadDriftProbe();
    expect(probe).toBeInstanceOf(HeadDriftProbe);

    const candidate: UnreviewedHeadPR = {
      id: getUniqueInt(),
      repoFullName: 'org/repo',
      prNumber: 7,
      title: getUniqueString(),
      authorLogin: getUniqueString(),
      headSha: getUniqueString({ prefix: 'head-' }),
      headCommittedAt: getUniqueDate(),
      reviewedHeadSha: getUniqueString({ prefix: 'reviewed-' }),
    };
    probe.withCandidate(candidate);
    probe.headDriftFound();
    expect(logger.info).toHaveBeenCalledWith(
      {
        fn: 'HeadDriftProbe.headDriftFound',
        repo: 'org/repo',
        pr: 7,
        headSha: candidate.headSha,
        reviewedHeadSha: candidate.reviewedHeadSha,
      },
      'No completed review covers the head; enqueuing a pending item',
    );
  });

  describe('container binding', () => {
    it('resolves ProbeFactory from the container', () => {
      const { prisma } = createMockPrismaClient();
      const logger = createMockLogger();
      const container = new Container();
      container.bind<PrismaClient>(TYPES.PrismaClient).toConstantValue(prisma);
      container.bind<Logger>(TYPES.Logger).toConstantValue(logger);
      container.bind<EventRepository>(TYPES.EventRepository).to(EventRepository);
      container.bind<QueueRepository>(TYPES.QueueRepository).toConstantValue({} as unknown as QueueRepository);
      container.bind<PullRequestRepository>(TYPES.PullRequestRepository).toConstantValue({} as unknown as PullRequestRepository);
      container.bind<ProbeFactory>(TYPES.ProbeFactory).to(ProbeFactory);
      const factory = container.get<ProbeFactory>(TYPES.ProbeFactory);
      expect(factory).toBeInstanceOf(ProbeFactory);
    });
  });
});
