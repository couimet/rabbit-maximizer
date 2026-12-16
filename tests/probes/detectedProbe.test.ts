import type { EventRepository } from '../../src/db/index.js';
import { CodeRabbitCommentType, CommentDetectionMethod, IgnoreRuleField } from '../../src/domain.js';
import { DetectedProbe } from '../../src/probes/index.js';
import type { EventLogEntry } from '../../src/types/index.js';
import { withTestExecutionContext } from '../external-deps/couimet/execution-context-testing/index.js';
import { createMockTx } from '../external-deps/couimet/prisma-testing/index.js';
import { generateEventTraceContext, generateReviewRef } from '../helpers/index.js';

import { getUniqueDate, getUniqueInt, getUniqueString, getUuid } from '@couimet/dynamic-testing';
import { createMockLogger } from '@couimet/logger-contract-testing';
import { describe, expect, it, jest } from '@jest/globals';

const makeEventRepository = (entry: EventLogEntry): { eventRepository: EventRepository; record: jest.Mock<any> } => {
  const record = jest.fn<any>().mockResolvedValue(entry);
  const eventRepository = { record, listForPr: jest.fn<any>() } as unknown as EventRepository;
  return { eventRepository, record };
};

describe('DetectedProbe', () => {
  let eventTrace: { correlationId: string; requestId: string; version: string };

  const runInContext = <T>(fn: () => Promise<T>): Promise<T> =>
    withTestExecutionContext({ correlationId: eventTrace.correlationId, requestId: eventTrace.requestId, attributes: { version: eventTrace.version } }, fn);

  beforeEach(() => {
    eventTrace = generateEventTraceContext();
  });
  it('logs intent and records a detected event', async () => {
    const ref = generateReviewRef();
    const sourceTs = getUniqueDate();
    const sourceCommentUrl = getUniqueString({ prefix: 'https://gh/c/' });
    const entryUuid = getUuid();
    const tx = createMockTx();

    const entry = { uuid: entryUuid } as unknown as EventLogEntry;
    const { eventRepository, record } = makeEventRepository(entry);
    const logger = createMockLogger();

    const probe = new DetectedProbe(
      {
        repo_full_name: ref.repoFullName,
        pr_number: ref.prNumber,
        source_ts: sourceTs,
        source_comment_url: sourceCommentUrl,
        coderabbit_run_id: undefined,
        detectedVia: CommentDetectionMethod.Search,
      },
      eventRepository,
      logger,
    );

    await probe.detected();
    expect(logger.debug).toHaveBeenCalledWith({ fn: 'DetectedProbe', repo: ref.repoFullName, pr: ref.prNumber }, 'Review-limit comment detected');

    const result = await runInContext(() => probe.enqueued(tx));

    expect(record).toHaveBeenCalledWith(
      {
        type: 'detected',
        repo_full_name: ref.repoFullName,
        pr_number: ref.prNumber,
        correlation_id: eventTrace.correlationId,
        request_id: eventTrace.requestId,
        version: eventTrace.version,
        payload: { source_ts: sourceTs, source_comment_url: sourceCommentUrl, detected_via: 'search' },
      },
      tx,
    );
    expect(result).toBe(entry);
    expect(logger.info).toHaveBeenCalledWith(
      { fn: 'DetectedProbe', repo: ref.repoFullName, pr: ref.prNumber, eventUuid: entryUuid, detectedVia: 'search' },
      'Review-limit comment detected and enqueued',
    );
  });

  it('forwards the transaction client to the repository', async () => {
    const ref = generateReviewRef();
    const entryUuid = getUuid();
    const entry = { uuid: entryUuid } as unknown as EventLogEntry;
    const { eventRepository, record } = makeEventRepository(entry);
    const logger = createMockLogger();
    const tx = createMockTx();

    const sourceTs = getUniqueDate();
    const sourceCommentUrl = getUniqueString({ prefix: 'https://gh/c/' });

    const probe = new DetectedProbe(
      {
        repo_full_name: ref.repoFullName,
        pr_number: ref.prNumber,
        source_ts: sourceTs,
        source_comment_url: sourceCommentUrl,
        coderabbit_run_id: undefined,
        detectedVia: CommentDetectionMethod.Search,
      },
      eventRepository,
      logger,
    );
    await runInContext(() => probe.enqueued(tx));

    expect(record).toHaveBeenCalledWith(
      {
        type: 'detected',
        repo_full_name: ref.repoFullName,
        pr_number: ref.prNumber,
        correlation_id: eventTrace.correlationId,
        request_id: eventTrace.requestId,
        version: eventTrace.version,
        payload: { source_ts: sourceTs, source_comment_url: sourceCommentUrl, detected_via: 'search' },
      },
      tx,
    );
    expect(logger.info).toHaveBeenCalledWith(
      { fn: 'DetectedProbe', repo: ref.repoFullName, pr: ref.prNumber, eventUuid: entryUuid, detectedVia: 'search' },
      'Review-limit comment detected and enqueued',
    );
  });

  it('records a dismissed event for merged PRs', async () => {
    const ref = generateReviewRef();
    const entryUuid = getUuid();
    const tx = createMockTx();

    const entry = { uuid: entryUuid } as unknown as EventLogEntry;
    const { eventRepository, record } = makeEventRepository(entry);
    const logger = createMockLogger();

    const probe = new DetectedProbe(
      {
        repo_full_name: ref.repoFullName,
        pr_number: ref.prNumber,
        source_ts: getUniqueDate(),
        source_comment_url: getUniqueString({ prefix: 'https://gh/c/' }),
        coderabbit_run_id: undefined,
        detectedVia: CommentDetectionMethod.Search,
      },
      eventRepository,
      logger,
    );

    const result = await runInContext(() => probe.prMerged(tx));

    expect(record).toHaveBeenCalledWith(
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
    expect(result).toBe(entry);
    expect(logger.info).toHaveBeenCalledWith(
      { fn: 'DetectedProbe', repo: ref.repoFullName, pr: ref.prNumber, eventUuid: entryUuid },
      'Review-limit comment dismissed: PR already merged',
    );
  });

  it('records a dismissed event for closed-without-merge PRs', async () => {
    const ref = generateReviewRef();
    const entryUuid = getUuid();
    const tx = createMockTx();

    const entry = { uuid: entryUuid } as unknown as EventLogEntry;
    const { eventRepository, record } = makeEventRepository(entry);
    const logger = createMockLogger();

    const probe = new DetectedProbe(
      {
        repo_full_name: ref.repoFullName,
        pr_number: ref.prNumber,
        source_ts: getUniqueDate(),
        source_comment_url: getUniqueString({ prefix: 'https://gh/c/' }),
        coderabbit_run_id: undefined,
        detectedVia: CommentDetectionMethod.Search,
      },
      eventRepository,
      logger,
    );

    const result = await runInContext(() => probe.prClosedWithoutMerge(tx));

    expect(record).toHaveBeenCalledWith(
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
    expect(result).toBe(entry);
    expect(logger.info).toHaveBeenCalledWith(
      { fn: 'DetectedProbe', repo: ref.repoFullName, pr: ref.prNumber, eventUuid: entryUuid },
      'Review-limit comment dismissed: PR closed without merge',
    );
  });

  it('records a dismissed event for unregistered PRs', async () => {
    const ref = generateReviewRef();
    const entryUuid = getUuid();
    const tx = createMockTx();

    const entry = { uuid: entryUuid } as unknown as EventLogEntry;
    const { eventRepository, record } = makeEventRepository(entry);
    const logger = createMockLogger();

    const probe = new DetectedProbe(
      {
        repo_full_name: ref.repoFullName,
        pr_number: ref.prNumber,
        source_ts: getUniqueDate(),
        source_comment_url: getUniqueString({ prefix: 'https://gh/c/' }),
        coderabbit_run_id: undefined,
        detectedVia: CommentDetectionMethod.Search,
      },
      eventRepository,
      logger,
    );

    const result = await runInContext(() => probe.prNotRegistered(tx));

    expect(record).toHaveBeenCalledWith(
      {
        type: 'dismissed',
        repo_full_name: ref.repoFullName,
        pr_number: ref.prNumber,
        correlation_id: eventTrace.correlationId,
        request_id: eventTrace.requestId,
        version: eventTrace.version,
        payload: { reason: 'prNotRegistered' },
      },
      tx,
    );
    expect(result).toBe(entry);
    expect(logger.info).toHaveBeenCalledWith(
      { fn: 'DetectedProbe', repo: ref.repoFullName, pr: ref.prNumber, eventUuid: entryUuid },
      'Review-limit comment dismissed: PR not yet registered by scanner',
    );
  });

  it('logs when the queue item already exists', () => {
    const ref = generateReviewRef();
    const logger = createMockLogger();

    const probe = new DetectedProbe(
      {
        repo_full_name: ref.repoFullName,
        pr_number: ref.prNumber,
        source_ts: getUniqueDate(),
        source_comment_url: getUniqueString({ prefix: 'https://gh/c/' }),
        coderabbit_run_id: undefined,
        detectedVia: CommentDetectionMethod.Search,
      },
      {} as EventRepository,
      logger,
    );

    probe.alreadyQueued();

    expect(logger.info).toHaveBeenCalledWith(
      { fn: 'DetectedProbe', repo: ref.repoFullName, pr: ref.prNumber },
      'Review-limit comment already queued; skipping',
    );
  });

  it('records a coderabbit_review_skipped event with the matched phrase, its offset, and coderabbit_run_id', async () => {
    const ref = generateReviewRef();
    const sourceTs = getUniqueDate();
    const sourceCommentUrl = getUniqueString({ prefix: 'https://gh/c/' });
    const coderabbitRunId = getUuid();
    const matchedPhrase = getUniqueString({ prefix: 'phrase-' });
    const matchedOffset = getUniqueInt();
    const entryUuid = getUuid();
    const tx = createMockTx();

    const entry = { uuid: entryUuid } as unknown as EventLogEntry;
    const { eventRepository, record } = makeEventRepository(entry);
    const logger = createMockLogger();

    const probe = new DetectedProbe(
      {
        repo_full_name: ref.repoFullName,
        pr_number: ref.prNumber,
        source_ts: sourceTs,
        source_comment_url: sourceCommentUrl,
        coderabbit_run_id: coderabbitRunId,
        detectedVia: CommentDetectionMethod.Search,
      },
      eventRepository,
      logger,
    );

    const result = await runInContext(() => probe.skipped(tx, matchedPhrase, matchedOffset));

    expect(record).toHaveBeenCalledWith(
      {
        type: 'coderabbit_review_skipped',
        repo_full_name: ref.repoFullName,
        pr_number: ref.prNumber,
        correlation_id: eventTrace.correlationId,
        request_id: eventTrace.requestId,
        version: eventTrace.version,
        payload: {
          source_ts: sourceTs,
          comment_url: sourceCommentUrl,
          matched_phrase: matchedPhrase,
          matched_offset: matchedOffset,
          coderabbit_run_id: coderabbitRunId,
        },
      },
      tx,
    );
    expect(result).toBe(entry);
    expect(logger.info).toHaveBeenCalledWith(
      { fn: 'DetectedProbe', repo: ref.repoFullName, pr: ref.prNumber, eventUuid: entryUuid, coderabbit_run_id: coderabbitRunId, matchedPhrase, matchedOffset },
      'CodeRabbit skip comment encountered',
    );
  });

  it('records a coderabbit_review_skipped event without the matched pair when the classifier found no phrase', async () => {
    const ref = generateReviewRef();
    const sourceTs = getUniqueDate();
    const sourceCommentUrl = getUniqueString({ prefix: 'https://gh/c/' });
    const coderabbitRunId = getUuid();
    const entryUuid = getUuid();
    const tx = createMockTx();

    const entry = { uuid: entryUuid } as unknown as EventLogEntry;
    const { eventRepository, record } = makeEventRepository(entry);
    const logger = createMockLogger();

    const probe = new DetectedProbe(
      {
        repo_full_name: ref.repoFullName,
        pr_number: ref.prNumber,
        source_ts: sourceTs,
        source_comment_url: sourceCommentUrl,
        coderabbit_run_id: coderabbitRunId,
        detectedVia: CommentDetectionMethod.Search,
      },
      eventRepository,
      logger,
    );

    await runInContext(() => probe.skipped(tx, undefined, undefined));

    expect(record).toHaveBeenCalledWith(
      {
        type: 'coderabbit_review_skipped',
        repo_full_name: ref.repoFullName,
        pr_number: ref.prNumber,
        correlation_id: eventTrace.correlationId,
        request_id: eventTrace.requestId,
        version: eventTrace.version,
        payload: {
          source_ts: sourceTs,
          comment_url: sourceCommentUrl,
          coderabbit_run_id: coderabbitRunId,
        },
      },
      tx,
    );
    expect(logger.info).toHaveBeenCalledWith(
      {
        fn: 'DetectedProbe',
        repo: ref.repoFullName,
        pr: ref.prNumber,
        eventUuid: entryUuid,
        coderabbit_run_id: coderabbitRunId,
        matchedPhrase: undefined,
        matchedOffset: undefined,
      },
      'CodeRabbit skip comment encountered',
    );
  });

  it('records a coderabbit_review_refused event with comment_url, matched_phrase, and coderabbit_run_id', async () => {
    const ref = generateReviewRef();
    const sourceTs = getUniqueDate();
    const sourceCommentUrl = getUniqueString({ prefix: 'https://gh/c/' });
    const coderabbitRunId = getUuid();
    const matchedPhrase = getUniqueString({ prefix: 'phrase-' });
    const matchedOffset = getUniqueInt();
    const entryUuid = getUuid();
    const tx = createMockTx();

    const entry = { uuid: entryUuid } as unknown as EventLogEntry;
    const { eventRepository, record } = makeEventRepository(entry);
    const logger = createMockLogger();

    const probe = new DetectedProbe(
      {
        repo_full_name: ref.repoFullName,
        pr_number: ref.prNumber,
        source_ts: sourceTs,
        source_comment_url: sourceCommentUrl,
        coderabbit_run_id: coderabbitRunId,
        detectedVia: CommentDetectionMethod.Search,
      },
      eventRepository,
      logger,
    );

    const result = await runInContext(() => probe.refused(tx, matchedPhrase, matchedOffset));

    expect(record).toHaveBeenCalledWith(
      {
        type: 'coderabbit_review_refused',
        repo_full_name: ref.repoFullName,
        pr_number: ref.prNumber,
        correlation_id: eventTrace.correlationId,
        request_id: eventTrace.requestId,
        version: eventTrace.version,
        payload: {
          source_ts: sourceTs,
          comment_url: sourceCommentUrl,
          matched_phrase: matchedPhrase,
          matched_offset: matchedOffset,
          coderabbit_run_id: coderabbitRunId,
        },
      },
      tx,
    );
    expect(result).toBe(entry);
    expect(logger.info).toHaveBeenCalledWith(
      {
        fn: 'DetectedProbe',
        repo: ref.repoFullName,
        pr: ref.prNumber,
        eventUuid: entryUuid,
        coderabbit_run_id: coderabbitRunId,
        matchedPhrase,
        matchedOffset,
      },
      'CodeRabbit permanently refused the review; resolved the queue item',
    );
  });

  it('records an excluded event with comment_url, the matched rule, and coderabbit_run_id', async () => {
    const ref = generateReviewRef();
    const sourceTs = getUniqueDate();
    const sourceCommentUrl = getUniqueString({ prefix: 'https://gh/c/' });
    const coderabbitRunId = getUuid();
    const matchedPattern = getUniqueString({ prefix: 'rule-' });
    const entryUuid = getUuid();
    const tx = createMockTx();

    const entry = { uuid: entryUuid } as unknown as EventLogEntry;
    const { eventRepository, record } = makeEventRepository(entry);
    const logger = createMockLogger();

    const probe = new DetectedProbe(
      {
        repo_full_name: ref.repoFullName,
        pr_number: ref.prNumber,
        source_ts: sourceTs,
        source_comment_url: sourceCommentUrl,
        coderabbit_run_id: coderabbitRunId,
        detectedVia: CommentDetectionMethod.Search,
      },
      eventRepository,
      logger,
    );

    const result = await runInContext(() => probe.excluded(tx, { field: IgnoreRuleField.author, pattern: matchedPattern }));

    expect(record).toHaveBeenCalledWith(
      {
        type: 'excluded',
        repo_full_name: ref.repoFullName,
        pr_number: ref.prNumber,
        correlation_id: eventTrace.correlationId,
        request_id: eventTrace.requestId,
        version: eventTrace.version,
        payload: {
          source_ts: sourceTs,
          comment_url: sourceCommentUrl,
          matched_field: 'author',
          matched_pattern: matchedPattern,
          coderabbit_run_id: coderabbitRunId,
        },
      },
      tx,
    );
    expect(result).toBe(entry);
    expect(logger.info).toHaveBeenCalledWith(
      {
        fn: 'DetectedProbe',
        repo: ref.repoFullName,
        pr: ref.prNumber,
        eventUuid: entryUuid,
        coderabbit_run_id: coderabbitRunId,
        matchedField: 'author',
        matchedPattern,
      },
      'Pull request matched an ignore rule; resolved the queue item',
    );
  });

  it('logs when an excluded pull request holds no active queue item', () => {
    const ref = generateReviewRef();
    const matchedPattern = getUniqueString({ prefix: 'rule-' });
    const logger = createMockLogger();

    const probe = new DetectedProbe(
      {
        repo_full_name: ref.repoFullName,
        pr_number: ref.prNumber,
        source_ts: getUniqueDate(),
        source_comment_url: getUniqueString({ prefix: 'https://gh/c/' }),
        coderabbit_run_id: undefined,
        detectedVia: CommentDetectionMethod.Search,
      },
      {} as EventRepository,
      logger,
    );

    probe.alreadyExcluded({ field: IgnoreRuleField.title, pattern: matchedPattern });

    expect(logger.info).toHaveBeenCalledWith(
      { fn: 'DetectedProbe', repo: ref.repoFullName, pr: ref.prNumber, matchedField: 'title', matchedPattern },
      'Pull request matched an ignore rule and holds no active queue item; skipping',
    );
  });

  it('logs when a permanently-refused pull request holds the comment out of the queue', () => {
    const ref = generateReviewRef();
    const logger = createMockLogger();

    const probe = new DetectedProbe(
      {
        repo_full_name: ref.repoFullName,
        pr_number: ref.prNumber,
        source_ts: getUniqueDate(),
        source_comment_url: getUniqueString({ prefix: 'https://gh/c/' }),
        coderabbit_run_id: undefined,
        detectedVia: CommentDetectionMethod.Search,
      },
      {} as EventRepository,
      logger,
    );

    probe.refusalHeld();

    expect(logger.info).toHaveBeenCalledWith(
      { fn: 'DetectedProbe', repo: ref.repoFullName, pr: ref.prNumber },
      'Pull request is permanently refused; skipping enqueue until the operator re-queues it',
    );
  });

  it('records a detected event with coderabbit_run_id as evidence', async () => {
    const ref = generateReviewRef();
    const sourceTs = getUniqueDate();
    const sourceCommentUrl = getUniqueString({ prefix: 'https://gh/c/' });
    const coderabbitRunId = getUuid();
    const entryUuid = getUuid();
    const tx = createMockTx();

    const entry = { uuid: entryUuid } as unknown as EventLogEntry;
    const { eventRepository, record } = makeEventRepository(entry);
    const logger = createMockLogger();

    const probe = new DetectedProbe(
      {
        repo_full_name: ref.repoFullName,
        pr_number: ref.prNumber,
        source_ts: sourceTs,
        source_comment_url: sourceCommentUrl,
        coderabbit_run_id: coderabbitRunId,
        detectedVia: CommentDetectionMethod.Search,
      },
      eventRepository,
      logger,
    );

    await runInContext(() => probe.enqueued(tx));

    expect(record).toHaveBeenCalledWith(
      {
        type: 'detected',
        repo_full_name: ref.repoFullName,
        pr_number: ref.prNumber,
        correlation_id: eventTrace.correlationId,
        request_id: eventTrace.requestId,
        version: eventTrace.version,
        payload: { source_ts: sourceTs, source_comment_url: sourceCommentUrl, coderabbit_run_id: coderabbitRunId, detected_via: 'search' },
      },
      tx,
    );
    expect(logger.info).toHaveBeenCalledWith(
      { fn: 'DetectedProbe', repo: ref.repoFullName, pr: ref.prNumber, eventUuid: entryUuid, coderabbit_run_id: coderabbitRunId, detectedVia: 'search' },
      'Review-limit comment detected and enqueued',
    );
  });

  it('records a coderabbit_review_approved event with coderabbit_run_id and the matched pair as evidence', async () => {
    const ref = generateReviewRef();
    const sourceTs = getUniqueDate();
    const sourceCommentUrl = getUniqueString({ prefix: 'https://gh/c/' });
    const coderabbitRunId = getUuid();
    const matchedPhrase = getUniqueString({ prefix: 'phrase-' });
    const matchedOffset = getUniqueInt();
    const entryUuid = getUuid();
    const tx = createMockTx();

    const entry = { uuid: entryUuid } as unknown as EventLogEntry;
    const { eventRepository, record } = makeEventRepository(entry);
    const logger = createMockLogger();

    const probe = new DetectedProbe(
      {
        repo_full_name: ref.repoFullName,
        pr_number: ref.prNumber,
        source_ts: sourceTs,
        source_comment_url: sourceCommentUrl,
        coderabbit_run_id: coderabbitRunId,
        detectedVia: CommentDetectionMethod.Search,
      },
      eventRepository,
      logger,
    );

    await runInContext(() => probe.verdictResolved(tx, CodeRabbitCommentType.review_approved, matchedPhrase, matchedOffset));

    expect(record).toHaveBeenCalledWith(
      {
        type: 'coderabbit_review_approved',
        repo_full_name: ref.repoFullName,
        pr_number: ref.prNumber,
        correlation_id: eventTrace.correlationId,
        request_id: eventTrace.requestId,
        version: eventTrace.version,
        payload: {
          coderabbit_comment_url: sourceCommentUrl,
          source_ts: sourceTs,
          verdict_state: 'review_approved',
          matched_phrase: matchedPhrase,
          matched_offset: matchedOffset,
          coderabbit_run_id: coderabbitRunId,
        },
      },
      tx,
    );
    expect(logger.info).toHaveBeenCalledWith(
      {
        fn: 'DetectedProbe',
        repo: ref.repoFullName,
        pr: ref.prNumber,
        eventUuid: entryUuid,
        coderabbit_run_id: coderabbitRunId,
        matchedPhrase,
        matchedOffset,
      },
      'CodeRabbit review verdict detected; skipping enqueue',
    );
  });

  it('logs when a skipped comment was already recorded', () => {
    const ref = generateReviewRef();
    const logger = createMockLogger();

    const probe = new DetectedProbe(
      {
        repo_full_name: ref.repoFullName,
        pr_number: ref.prNumber,
        source_ts: getUniqueDate(),
        source_comment_url: getUniqueString({ prefix: 'https://gh/c/' }),
        coderabbit_run_id: undefined,
        detectedVia: CommentDetectionMethod.Search,
      },
      {} as EventRepository,
      logger,
    );

    probe.alreadySkipped('coderabbit_skipped');

    expect(logger.warn).toHaveBeenCalledWith(
      { fn: 'DetectedProbe', repo: ref.repoFullName, pr: ref.prNumber, existingStatus: 'coderabbit_skipped' },
      'Skipped comment already recorded; skipping',
    );
  });

  it('logs when a reviewed comment was already recorded', () => {
    const ref = generateReviewRef();
    const logger = createMockLogger();

    const probe = new DetectedProbe(
      {
        repo_full_name: ref.repoFullName,
        pr_number: ref.prNumber,
        source_ts: getUniqueDate(),
        source_comment_url: getUniqueString({ prefix: 'https://gh/c/' }),
        coderabbit_run_id: undefined,
        detectedVia: CommentDetectionMethod.Search,
      },
      {} as EventRepository,
      logger,
    );

    const commentId = getUniqueInt();
    const commentUrl = getUniqueString({ prefix: 'https://gh/c/' });
    const comment = { comment_id: commentId, url: commentUrl };
    probe.alreadyReviewed(comment);

    expect(logger.info).toHaveBeenCalledWith(
      { fn: 'DetectedProbe', repo: ref.repoFullName, pr: ref.prNumber, commentId, commentUrl },
      'PR already reviewed by CodeRabbit; skipping enqueue',
    );
  });

  it('logs when a recorded review covers the head', () => {
    const ref = generateReviewRef();
    const logger = createMockLogger();
    const probe = new DetectedProbe(
      {
        repo_full_name: ref.repoFullName,
        pr_number: ref.prNumber,
        source_ts: getUniqueDate(),
        source_comment_url: getUniqueString({ prefix: 'https://gh/c/' }),
        coderabbit_run_id: undefined,
        detectedVia: CommentDetectionMethod.Search,
      },
      {} as EventRepository,
      logger,
    );

    const reviewedHeadSha = getUniqueString({ prefix: 'sha-' });
    probe.headAlreadyReviewed(reviewedHeadSha);

    expect(logger.info).toHaveBeenCalledWith(
      { fn: 'DetectedProbe', repo: ref.repoFullName, pr: ref.prNumber, reviewedHeadSha },
      'A recorded review covers the PR head; skipping enqueue',
    );
  });

  it('records a coderabbit_review_approved event and logs when verdict is approved', async () => {
    const ref = generateReviewRef();
    const sourceTs = getUniqueDate();
    const sourceCommentUrl = getUniqueString({ prefix: 'https://gh/c/' });
    const entryUuid = getUuid();
    const tx = createMockTx();

    const entry = { uuid: entryUuid } as unknown as EventLogEntry;
    const { eventRepository, record } = makeEventRepository(entry);
    const logger = createMockLogger();

    const probe = new DetectedProbe(
      {
        repo_full_name: ref.repoFullName,
        pr_number: ref.prNumber,
        source_ts: sourceTs,
        source_comment_url: sourceCommentUrl,
        coderabbit_run_id: undefined,
        detectedVia: CommentDetectionMethod.Search,
      },
      eventRepository,
      logger,
    );

    const result = await runInContext(() => probe.verdictResolved(tx, CodeRabbitCommentType.review_approved, undefined, undefined));

    expect(record).toHaveBeenCalledWith(
      {
        type: 'coderabbit_review_approved',
        repo_full_name: ref.repoFullName,
        pr_number: ref.prNumber,
        correlation_id: eventTrace.correlationId,
        request_id: eventTrace.requestId,
        version: eventTrace.version,
        payload: { coderabbit_comment_url: sourceCommentUrl, source_ts: sourceTs, verdict_state: 'review_approved' },
      },
      tx,
    );
    expect(result).toBe(entry);
    expect(logger.info).toHaveBeenCalledWith(
      { fn: 'DetectedProbe', repo: ref.repoFullName, pr: ref.prNumber, eventUuid: entryUuid },
      'CodeRabbit review verdict detected; skipping enqueue',
    );
  });

  it('records a coderabbit_review_changes_suggested event when verdict is changes requested', async () => {
    const ref = generateReviewRef();
    const sourceTs = getUniqueDate();
    const sourceCommentUrl = getUniqueString({ prefix: 'https://gh/c/' });
    const entryUuid = getUuid();
    const tx = createMockTx();

    const entry = { uuid: entryUuid } as unknown as EventLogEntry;
    const { eventRepository, record } = makeEventRepository(entry);
    const logger = createMockLogger();

    const probe = new DetectedProbe(
      {
        repo_full_name: ref.repoFullName,
        pr_number: ref.prNumber,
        source_ts: sourceTs,
        source_comment_url: sourceCommentUrl,
        coderabbit_run_id: undefined,
        detectedVia: CommentDetectionMethod.Search,
      },
      eventRepository,
      logger,
    );

    const result = await runInContext(() => probe.verdictResolved(tx, CodeRabbitCommentType.review_changes_suggested, undefined, undefined));

    expect(record).toHaveBeenCalledWith(
      {
        type: 'coderabbit_review_changes_suggested',
        repo_full_name: ref.repoFullName,
        pr_number: ref.prNumber,
        correlation_id: eventTrace.correlationId,
        request_id: eventTrace.requestId,
        version: eventTrace.version,
        payload: { coderabbit_comment_url: sourceCommentUrl, source_ts: sourceTs, verdict_state: 'review_changes_suggested' },
      },
      tx,
    );
    expect(result).toBe(entry);
    expect(logger.info).toHaveBeenCalledWith(
      { fn: 'DetectedProbe', repo: ref.repoFullName, pr: ref.prNumber, eventUuid: entryUuid },
      'CodeRabbit review verdict detected; skipping enqueue',
    );
  });
});
