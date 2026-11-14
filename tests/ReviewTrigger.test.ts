import { config } from '../src/config.js';
import { QueueStatus, TriggerSource } from '../src/domain.js';
import { StaleCommentRescheduledError } from '../src/errors/index.js';
import type { CoderabbitCommentClassifier, CoderabbitGitHubClient, CoderabbitMarkers } from '../src/github/index.js';
import { ReviewTrigger } from '../src/services.js';

import { spyOnAttributeAdditions, withTestExecutionContext } from './external-deps/couimet/execution-context-testing/index.js';
import {
  createCoderabbitCommentClassifier,
  createCoderabbitMarkers,
  createMockGitHubRateLimitGate,
  createMockProbeFactory,
  createMockPullRequestRepo,
  createMockQueueRepo,
  createMockReviewRetriggerProbe,
  createMockRunIdGenerator,
  createMockSystemStateRepository,
  generateQueueItemHydrationData,
  generateReviewRef,
} from './helpers/index.js';

import { getUniqueDate, getUniqueInt, getUniqueString } from '@couimet/dynamic-testing';
import { ExecutionContext } from '@couimet/execution-context';
import { createMockLogger } from '@couimet/logger-contract-testing';
import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { Prisma, PrismaClient } from '@prisma/client';

const ACCOUNT_COOLDOWN_SEC = 3600;
const MS_PER_SECOND = 1000;
const ACCOUNT_COOLDOWN_MS = ACCOUNT_COOLDOWN_SEC * MS_PER_SECOND;
const RATE_LIMIT_RETRY_AFTER_MS = 90_000;
const SKIP_COMMENT_BODY =
  '## Review available on request\n\nThis repository has fewer than 10 stars. To request a review, comment "@coderabbitai full review".\n\n<details>\n<summary>skip review by coderabbit.ai</summary>\n</details>';
const RATE_LIMIT_PHRASE = 'rate limited by coderabbit.ai';
const RATE_LIMIT_PHRASE_OFFSET = 0;
const SKIP_PHRASE = 'skip review by coderabbit.ai';
const SKIP_PHRASE_OFFSET = SKIP_COMMENT_BODY.indexOf(SKIP_PHRASE);
const REFUSAL_PHRASE = config.CODERABBIT_PHRASES_REFUSAL[0];
const REFUSAL_COMMENT_BODY = `CodeRabbit cannot review this PR ${REFUSAL_PHRASE}.`;
const REFUSAL_PHRASE_OFFSET = REFUSAL_COMMENT_BODY.indexOf(REFUSAL_PHRASE);

let generatedRunId: string;

let postedCommentUrl: string | undefined;

let classifier: CoderabbitCommentClassifier;
let markers: CoderabbitMarkers;

const setup = () => {
  const github = {
    fetchComment: jest.fn(),
    fetchCommentByUrl: jest.fn(),
    findLatestReviewLimitComment: jest.fn(),
    postRetrigger: jest.fn(() => Promise.resolve({ htmlUrl: postedCommentUrl! })),
  } as unknown as jest.Mocked<CoderabbitGitHubClient>;
  const probeFactory = createMockProbeFactory({ createReviewRetriggerProbe: jest.fn() });
  const queue = createMockQueueRepo();
  const pullRequests = createMockPullRequestRepo();
  const systemState = createMockSystemStateRepository();
  const tx = {} as Prisma.TransactionClient;
  const prisma = { $transaction: jest.fn<any>().mockImplementation((fn: any) => fn(tx)) } as unknown as PrismaClient;
  const runIdGenerator = createMockRunIdGenerator();
  const rateLimitGate = createMockGitHubRateLimitGate();
  const logger = createMockLogger();
  const cfg = {
    CODERABBIT_ACCOUNT_COOLDOWN_SEC: ACCOUNT_COOLDOWN_SEC,
    CODERABBIT_PHRASES_REFUSAL: config.CODERABBIT_PHRASES_REFUSAL,
    REVIEW_LIMIT_FALLBACK_WAIT_SEC: 3600,
    REVIEW_LIMIT_BUFFER_SEC: 60,
  } as any;

  runIdGenerator.generate.mockReturnValue(generatedRunId);

  const reviewTrigger = new ReviewTrigger(
    github,
    probeFactory,
    queue,
    pullRequests,
    prisma,
    systemState,
    runIdGenerator,
    cfg,
    classifier,
    markers,
    rateLimitGate,
    logger,
  );

  return { github, probeFactory, prisma, tx, rateLimitGate, logger, reviewTrigger, queue, pullRequests, runIdGenerator, systemState };
};

const makeFetchResult = (body: string) => ({ body, createdAt: getUniqueDate().toISOString(), updatedAt: getUniqueDate().toISOString() });

// trigger always runs inside a primed context in production: IntervalService forks one per tick and
// the express middleware primes one per request. withAttributes fails loud rather than minting one.
const inExecutionContext = <T>(fn: () => T): T => withTestExecutionContext(undefined, fn);

describe('ReviewTrigger', () => {
  let addAttributes: ReturnType<typeof spyOnAttributeAdditions>;
  let commentUrl: string;
  let staleCommentId: number;
  let newCommentId: number;
  let newCommentUrl: string;
  let frozenNow: Date;

  beforeEach(() => {
    classifier = createCoderabbitCommentClassifier();
    markers = createCoderabbitMarkers();
    generatedRunId = getUniqueString({ prefix: 'run-' });
    addAttributes = spyOnAttributeAdditions();
    commentUrl = getUniqueString({ prefix: 'https://gh/c/retriggered-' });
    staleCommentId = getUniqueInt();
    newCommentId = getUniqueInt();
    newCommentUrl = getUniqueString({ prefix: 'https://gh/c/new-comment-' });
    postedCommentUrl = undefined;
    frozenNow = getUniqueDate();
    jest.useFakeTimers();
    jest.setSystemTime(frozenNow);
  });

  it('returns ok with retriggeredCommentUrl when source comment is valid (dashboard, no diagnosis)', async () => {
    const { github, probeFactory, logger, reviewTrigger, queue, pullRequests, tx, systemState } = setup();
    const item = generateQueueItemHydrationData({ source_comment_id: staleCommentId, status: QueueStatus.pending });
    github.fetchComment.mockResolvedValue(makeFetchResult('rate limited by coderabbit.ai'));
    postedCommentUrl = commentUrl;
    const probe = createMockReviewRetriggerProbe();
    probeFactory.createReviewRetriggerProbe.mockReturnValue(probe as any);

    const result = await inExecutionContext(() => reviewTrigger.trigger(item, TriggerSource.dashboard_retrigger_now));

    expect(result).toBeSuccess({ retriggeredCommentUrl: commentUrl });
    expect(queue.markRetriggered).toHaveBeenCalledWith(item.id, new Date(frozenNow.getTime() + ACCOUNT_COOLDOWN_MS), commentUrl, undefined, tx);
    expect(probe.reviewRetriggered).toHaveBeenCalledWith(commentUrl, tx);
    expect(pullRequests.incrementRetriggerCount).toHaveBeenCalledWith(item.pull_request_id, tx);
    expect(logger.info).toHaveBeenCalledWith(
      { fn: 'ReviewTrigger.trigger', repo: item.repo_full_name, pr: item.pr_number, queueId: item.id },
      'Posting retrigger',
    );
    expect(github.postRetrigger).toHaveBeenCalledWith(
      item.repo_full_name,
      item.pr_number,
      item.source_comment_url,
      generatedRunId,
      'dashboard_retrigger_now',
      undefined,
    );
    expect(systemState.setNextReviewAvailableAt).toHaveBeenCalledWith(new Date(frozenNow.getTime() + ACCOUNT_COOLDOWN_MS), tx);
  });

  it('snapshots the extracted run ID from the stored source comment on the retriggered item', async () => {
    const { github, probeFactory, logger, reviewTrigger, queue, pullRequests, tx, systemState } = setup();
    const item = generateQueueItemHydrationData({ source_comment_id: staleCommentId, status: QueueStatus.pending });
    const runId = getUniqueString({ prefix: 'run-' });
    github.fetchComment.mockResolvedValue(makeFetchResult(`**Run ID**: \`${runId}\`\n\nrate limited by coderabbit.ai`));
    postedCommentUrl = commentUrl;
    const probe = createMockReviewRetriggerProbe();
    probeFactory.createReviewRetriggerProbe.mockReturnValue(probe as any);

    const result = await inExecutionContext(() => reviewTrigger.trigger(item, TriggerSource.dashboard_retrigger_now));

    expect(result).toBeSuccess({ retriggeredCommentUrl: commentUrl });
    expect(queue.markRetriggered).toHaveBeenCalledWith(item.id, new Date(frozenNow.getTime() + ACCOUNT_COOLDOWN_MS), commentUrl, runId, tx);
    expect(pullRequests.incrementRetriggerCount).toHaveBeenCalledWith(item.pull_request_id, tx);
    expect(logger.info).toHaveBeenCalledWith(
      { fn: 'ReviewTrigger.trigger', repo: item.repo_full_name, pr: item.pr_number, queueId: item.id },
      'Posting retrigger',
    );
    expect(systemState.setNextReviewAvailableAt).toHaveBeenCalledWith(new Date(frozenNow.getTime() + ACCOUNT_COOLDOWN_MS), tx);
  });

  it('tags what is posted with the run id through the execution context', async () => {
    const { github, probeFactory, reviewTrigger } = setup();
    const item = generateQueueItemHydrationData({ source_comment_id: staleCommentId, status: QueueStatus.pending });
    github.fetchComment.mockResolvedValue(makeFetchResult('rate limited by coderabbit.ai'));
    postedCommentUrl = commentUrl;
    const probe = createMockReviewRetriggerProbe();
    probeFactory.createReviewRetriggerProbe.mockReturnValue(probe as any);

    await inExecutionContext(() => reviewTrigger.trigger(item, TriggerSource.scheduler));

    expect(addAttributes).toHaveBeenCalledWith({ run_id: generatedRunId });
  });

  it('scopes the run id to the retrigger instead of leaking it into the surrounding context', async () => {
    const { github, probeFactory, reviewTrigger } = setup();
    const item = generateQueueItemHydrationData({ source_comment_id: staleCommentId, status: QueueStatus.pending });
    const outerAttributes = { version: getUniqueString({ prefix: '1.0.0' }) };
    const outerCorrelationId = getUniqueString({ prefix: 'correlation-' });
    const outerRequestId = getUniqueString({ prefix: 'request-' });
    github.fetchComment.mockResolvedValue(makeFetchResult('rate limited by coderabbit.ai'));
    postedCommentUrl = commentUrl;
    const probe = createMockReviewRetriggerProbe();
    probeFactory.createReviewRetriggerProbe.mockReturnValue(probe as any);

    await withTestExecutionContext({ correlationId: outerCorrelationId, requestId: outerRequestId, attributes: outerAttributes }, async () => {
      await reviewTrigger.trigger(item, TriggerSource.scheduler);

      expect(addAttributes).toHaveBeenCalledWith({ run_id: generatedRunId });
      expect(ExecutionContext.getAttributes()).toStrictEqual(outerAttributes);
      expect(ExecutionContext.correlationId.toString()).toBe(outerCorrelationId);
      expect(ExecutionContext.requestId.toString()).toBe(outerRequestId);
    });
  });

  it('returns ok and passes diagnosis when source comment is valid (scheduler)', async () => {
    const { github, probeFactory, logger, reviewTrigger, queue, tx } = setup();
    const item = generateQueueItemHydrationData({ source_comment_id: staleCommentId, status: QueueStatus.pending });
    const createdAt = getUniqueDate().toISOString();
    const updatedAt = getUniqueDate().toISOString();
    github.fetchComment.mockResolvedValue({ body: 'rate limited by coderabbit.ai', createdAt, updatedAt });
    postedCommentUrl = commentUrl;
    const probe = createMockReviewRetriggerProbe();
    probeFactory.createReviewRetriggerProbe.mockReturnValue(probe as any);

    const result = await inExecutionContext(() => reviewTrigger.trigger(item, TriggerSource.scheduler));

    expect(result.success).toBe(true);
    expect(github.postRetrigger).toHaveBeenCalledWith(item.repo_full_name, item.pr_number, item.source_comment_url, generatedRunId, 'scheduler', {
      sourceComment: {
        url: item.source_comment_url,
        createdAt,
        updatedAt,
        classification: 'review_limited',
        matchedPhrase: RATE_LIMIT_PHRASE,
        matchedOffset: RATE_LIMIT_PHRASE_OFFSET,
      },
      waitSeconds: undefined,
      decision: 'source',
    });
    expect(queue.markRetriggered).toHaveBeenCalledWith(item.id, new Date(frozenNow.getTime() + ACCOUNT_COOLDOWN_MS), commentUrl, undefined, tx);
    expect(logger.info).toHaveBeenCalledWith(
      { fn: 'ReviewTrigger.trigger', repo: item.repo_full_name, pr: item.pr_number, queueId: item.id },
      'Posting retrigger',
    );
  });

  it('posts retrigger with skip comment as reply target and passes diagnosis (scheduler)', async () => {
    const { github, probeFactory, logger, reviewTrigger, queue, tx } = setup();
    const item = generateQueueItemHydrationData({ source_comment_id: staleCommentId, status: QueueStatus.pending });
    const createdAt = getUniqueDate().toISOString();
    const updatedAt = getUniqueDate().toISOString();
    const runId = getUniqueString({ prefix: 'run-' });
    github.fetchComment.mockResolvedValue({ body: `${SKIP_COMMENT_BODY}\n\n**Run ID**: \`${runId}\``, createdAt, updatedAt });
    postedCommentUrl = commentUrl;
    const probe = createMockReviewRetriggerProbe();
    probeFactory.createReviewRetriggerProbe.mockReturnValue(probe as any);

    const result = await inExecutionContext(() => reviewTrigger.trigger(item, TriggerSource.scheduler));

    expect(result.success).toBe(true);
    expect(github.findLatestReviewLimitComment).not.toHaveBeenCalled();
    expect(github.postRetrigger).toHaveBeenCalledWith(item.repo_full_name, item.pr_number, item.source_comment_url, generatedRunId, 'scheduler', {
      sourceComment: {
        url: item.source_comment_url,
        createdAt,
        updatedAt,
        classification: 'review_skipped',
        matchedPhrase: SKIP_PHRASE,
        matchedOffset: SKIP_PHRASE_OFFSET,
      },
      waitSeconds: undefined,
      decision: 'source',
    });
    expect(queue.markRetriggered).toHaveBeenCalledWith(item.id, new Date(frozenNow.getTime() + ACCOUNT_COOLDOWN_MS), commentUrl, runId, tx);
    expect(logger.info).toHaveBeenCalledWith(
      { fn: 'ReviewTrigger.trigger', repo: item.repo_full_name, pr: item.pr_number, queueId: item.id },
      'Posting retrigger',
    );
  });

  it('posts retrigger with skip comment as reply target and without diagnosis (dashboard)', async () => {
    const { github, probeFactory, logger, reviewTrigger, queue, tx } = setup();
    const item = generateQueueItemHydrationData({ source_comment_id: staleCommentId, status: QueueStatus.pending });
    github.fetchComment.mockResolvedValue(makeFetchResult(SKIP_COMMENT_BODY));
    postedCommentUrl = commentUrl;
    const probe = createMockReviewRetriggerProbe();
    probeFactory.createReviewRetriggerProbe.mockReturnValue(probe as any);

    const result = await inExecutionContext(() => reviewTrigger.trigger(item, TriggerSource.dashboard_retrigger_now));

    expect(result.success).toBe(true);
    expect(github.findLatestReviewLimitComment).not.toHaveBeenCalled();
    expect(github.postRetrigger).toHaveBeenCalledWith(
      item.repo_full_name,
      item.pr_number,
      item.source_comment_url,
      generatedRunId,
      'dashboard_retrigger_now',
      undefined,
    );
    expect(queue.markRetriggered).toHaveBeenCalledWith(item.id, new Date(frozenNow.getTime() + ACCOUNT_COOLDOWN_MS), commentUrl, undefined, tx);
    expect(logger.info).toHaveBeenCalledWith(
      { fn: 'ReviewTrigger.trigger', repo: item.repo_full_name, pr: item.pr_number, queueId: item.id },
      'Posting retrigger',
    );
  });

  it('posts retrigger with skip comment as reply target and passes diagnosis (scheduler)', async () => {
    const { github, probeFactory, logger, reviewTrigger, queue, tx } = setup();
    const item = generateQueueItemHydrationData({ source_comment_id: staleCommentId, status: QueueStatus.pending });
    const createdAt = getUniqueDate().toISOString();
    const updatedAt = getUniqueDate().toISOString();
    const runId = getUniqueString({ prefix: 'run-' });
    github.fetchComment.mockResolvedValue({ body: `${SKIP_COMMENT_BODY}\n\n**Run ID**: \`${runId}\``, createdAt, updatedAt });
    postedCommentUrl = commentUrl;
    const probe = createMockReviewRetriggerProbe();
    probeFactory.createReviewRetriggerProbe.mockReturnValue(probe as any);

    const result = await inExecutionContext(() => reviewTrigger.trigger(item, TriggerSource.scheduler));

    expect(result.success).toBe(true);
    expect(github.findLatestReviewLimitComment).not.toHaveBeenCalled();
    expect(github.postRetrigger).toHaveBeenCalledWith(item.repo_full_name, item.pr_number, item.source_comment_url, generatedRunId, 'scheduler', {
      sourceComment: {
        url: item.source_comment_url,
        createdAt,
        updatedAt,
        classification: 'review_skipped',
        matchedPhrase: SKIP_PHRASE,
        matchedOffset: SKIP_PHRASE_OFFSET,
      },
      waitSeconds: undefined,
      decision: 'source',
    });
    expect(queue.markRetriggered).toHaveBeenCalledWith(item.id, new Date(frozenNow.getTime() + ACCOUNT_COOLDOWN_MS), commentUrl, runId, tx);
    expect(logger.info).toHaveBeenCalledWith(
      { fn: 'ReviewTrigger.trigger', repo: item.repo_full_name, pr: item.pr_number, queueId: item.id },
      'Posting retrigger',
    );
  });

  it('posts retrigger with skip comment as reply target and without diagnosis (dashboard)', async () => {
    const { github, probeFactory, reviewTrigger, queue, tx } = setup();
    const item = generateQueueItemHydrationData({ source_comment_id: staleCommentId, status: QueueStatus.pending });
    github.fetchComment.mockResolvedValue(makeFetchResult(SKIP_COMMENT_BODY));
    postedCommentUrl = commentUrl;
    const probe = createMockReviewRetriggerProbe();
    probeFactory.createReviewRetriggerProbe.mockReturnValue(probe as any);

    const result = await inExecutionContext(() => reviewTrigger.trigger(item, TriggerSource.dashboard_retrigger_now));

    expect(result.success).toBe(true);
    expect(github.findLatestReviewLimitComment).not.toHaveBeenCalled();
    expect(github.postRetrigger).toHaveBeenCalledWith(
      item.repo_full_name,
      item.pr_number,
      item.source_comment_url,
      generatedRunId,
      'dashboard_retrigger_now',
      undefined,
    );
    expect(queue.markRetriggered).toHaveBeenCalledWith(item.id, new Date(frozenNow.getTime() + ACCOUNT_COOLDOWN_MS), commentUrl, undefined, tx);
  });

  it('posts retrigger with refused comment as reply target and passes diagnosis (scheduler)', async () => {
    const { github, probeFactory, logger, reviewTrigger, queue, tx } = setup();
    const item = generateQueueItemHydrationData({ source_comment_id: staleCommentId, status: QueueStatus.pending });
    const createdAt = getUniqueDate().toISOString();
    const updatedAt = getUniqueDate().toISOString();
    const runId = getUniqueString({ prefix: 'run-' });
    github.fetchComment.mockResolvedValue({ body: `${REFUSAL_COMMENT_BODY}\n\n**Run ID**: \`${runId}\``, createdAt, updatedAt });
    postedCommentUrl = commentUrl;
    const probe = createMockReviewRetriggerProbe();
    probeFactory.createReviewRetriggerProbe.mockReturnValue(probe as any);

    const result = await inExecutionContext(() => reviewTrigger.trigger(item, TriggerSource.scheduler));

    expect(result.success).toBe(true);
    expect(github.findLatestReviewLimitComment).not.toHaveBeenCalled();
    expect(github.postRetrigger).toHaveBeenCalledWith(item.repo_full_name, item.pr_number, item.source_comment_url, generatedRunId, 'scheduler', {
      sourceComment: {
        url: item.source_comment_url,
        createdAt,
        updatedAt,
        classification: 'review_refused',
        matchedPhrase: REFUSAL_PHRASE,
        matchedOffset: REFUSAL_PHRASE_OFFSET,
      },
      waitSeconds: undefined,
      decision: 'source',
    });
    expect(queue.markRetriggered).toHaveBeenCalledWith(item.id, new Date(frozenNow.getTime() + ACCOUNT_COOLDOWN_MS), commentUrl, runId, tx);
    expect(logger.info).toHaveBeenCalledWith(
      { fn: 'ReviewTrigger.trigger', repo: item.repo_full_name, pr: item.pr_number, queueId: item.id },
      'Posting retrigger',
    );
  });

  it('returns err with RETRIGGER_STALE_COMMENT_SKIP when no replacement found and source body is non-empty', async () => {
    const { github, probeFactory, reviewTrigger } = setup();
    const item = generateQueueItemHydrationData({ source_comment_id: staleCommentId, status: QueueStatus.pending });
    github.fetchComment.mockResolvedValue(makeFetchResult('stale body without rate-limit marker'));
    github.findLatestReviewLimitComment.mockResolvedValue(undefined);
    const probe = createMockReviewRetriggerProbe();
    probeFactory.createReviewRetriggerProbe.mockReturnValue(probe as any);

    const result = await inExecutionContext(() => reviewTrigger.trigger(item, TriggerSource.scheduler));

    expect(probe.staleCommentSkipped).toHaveBeenCalledWith();
    expect(result).toHaveDetailedError('RETRIGGER_STALE_COMMENT_SKIP', {
      message: 'No replacement rate-limit comment found',
      functionName: 'ReviewTrigger.trigger',
    });
  });

  it('returns err with RETRIGGER_STALE_COMMENT_SKIP when source comment carries both the skip and own-retrigger markers', async () => {
    const { github, probeFactory, reviewTrigger } = setup();
    const item = generateQueueItemHydrationData({ source_comment_id: staleCommentId, status: QueueStatus.pending });
    github.fetchComment.mockResolvedValue(makeFetchResult(`${SKIP_COMMENT_BODY}\n\n<!-- rabbit-maximizer already processed -->`));
    github.findLatestReviewLimitComment.mockResolvedValue(undefined);
    const probe = createMockReviewRetriggerProbe();
    probeFactory.createReviewRetriggerProbe.mockReturnValue(probe as any);

    const result = await inExecutionContext(() => reviewTrigger.trigger(item, TriggerSource.scheduler));

    expect(github.postRetrigger).not.toHaveBeenCalled();
    expect(probe.staleCommentSkipped).toHaveBeenCalledWith();
    expect(result).toHaveDetailedError('RETRIGGER_STALE_COMMENT_SKIP', {
      message: 'No replacement rate-limit comment found',
      functionName: 'ReviewTrigger.trigger',
    });
  });

  it('posts retrigger without reply target and passes direct diagnosis when source comment is deleted and no replacement exists', async () => {
    const { github, probeFactory, reviewTrigger, queue, tx, logger } = setup();
    const item = generateQueueItemHydrationData({ source_comment_id: staleCommentId, status: QueueStatus.pending });
    github.fetchComment.mockRejectedValue({ status: 404 });
    github.findLatestReviewLimitComment.mockResolvedValue(undefined);
    postedCommentUrl = commentUrl;
    const probe = createMockReviewRetriggerProbe();
    probeFactory.createReviewRetriggerProbe.mockReturnValue(probe as any);

    const result = await inExecutionContext(() => reviewTrigger.trigger(item, TriggerSource.scheduler));

    expect(result).toBeSuccess({ retriggeredCommentUrl: commentUrl });
    expect(queue.markRetriggered).toHaveBeenCalledWith(item.id, new Date(frozenNow.getTime() + ACCOUNT_COOLDOWN_MS), commentUrl, undefined, tx);
    expect(logger.info).toHaveBeenCalledWith(
      { fn: 'ReviewTrigger.trigger', repo: item.repo_full_name, pr: item.pr_number, queueId: item.id },
      'No review-limit comment found; posting retrigger without a reply target',
    );
    expect(github.postRetrigger).toHaveBeenCalledWith(item.repo_full_name, item.pr_number, undefined, generatedRunId, 'scheduler', {
      sourceComment: {
        url: item.source_comment_url,
        createdAt: '',
        updatedAt: '',
        classification: 'unknown',
        matchedPhrase: undefined,
        matchedOffset: undefined,
      },
      waitSeconds: undefined,
      decision: 'direct',
    });
  });

  it('posts retrigger without diagnosis when source comment is deleted and no replacement exists (dashboard)', async () => {
    const { github, probeFactory, reviewTrigger, queue, tx } = setup();
    const item = generateQueueItemHydrationData({ source_comment_id: staleCommentId, status: QueueStatus.pending });
    github.fetchComment.mockRejectedValue({ status: 404 });
    github.findLatestReviewLimitComment.mockResolvedValue(undefined);
    postedCommentUrl = commentUrl;
    const probe = createMockReviewRetriggerProbe();
    probeFactory.createReviewRetriggerProbe.mockReturnValue(probe as any);

    const result = await inExecutionContext(() => reviewTrigger.trigger(item, TriggerSource.dashboard_retrigger_now));

    expect(result.success).toBe(true);
    expect(github.postRetrigger).toHaveBeenCalledWith(item.repo_full_name, item.pr_number, undefined, generatedRunId, 'dashboard_retrigger_now', undefined);
    expect(queue.markRetriggered).toHaveBeenCalledWith(item.id, new Date(frozenNow.getTime() + ACCOUNT_COOLDOWN_MS), commentUrl, undefined, tx);
  });

  it('returns err with RETRIGGER_STALE_COMMENT_REPLACEMENT_DELETED when replacement is deleted', async () => {
    const { github, probeFactory, reviewTrigger } = setup();
    const item = generateQueueItemHydrationData({ source_comment_id: staleCommentId, status: QueueStatus.pending });
    const replacementRef = generateReviewRef();
    github.fetchComment.mockResolvedValueOnce(makeFetchResult('stale body'));
    github.findLatestReviewLimitComment.mockResolvedValue({
      commentId: newCommentId,
      url: newCommentUrl,
      repoFullName: replacementRef.repoFullName,
      prNumber: replacementRef.prNumber,
      createdAt: getUniqueDate().toISOString(),
      updatedAt: getUniqueDate().toISOString(),
    });
    github.fetchComment.mockRejectedValueOnce({ status: 404 });
    const probe = createMockReviewRetriggerProbe();
    probeFactory.createReviewRetriggerProbe.mockReturnValue(probe as any);

    const result = await inExecutionContext(() => reviewTrigger.trigger(item, TriggerSource.scheduler));

    expect(probe.staleCommentReplacementDeleted).toHaveBeenCalledWith(newCommentId);
    expect(result).toHaveDetailedError('RETRIGGER_STALE_COMMENT_REPLACEMENT_DELETED', {
      message: 'Replacement comment was deleted before fetch',
      functionName: 'ReviewTrigger.trigger',
    });
  });

  it('returns err with RETRIGGER_STALE_COMMENT_RESCHEDULE when source comment was replaced', async () => {
    const { github, probeFactory, reviewTrigger } = setup();
    const item = generateQueueItemHydrationData({ source_comment_id: staleCommentId, status: QueueStatus.pending });
    const replacementRef = generateReviewRef();
    const updatedAt = frozenNow;
    const waitSeconds = 3600;
    const bufferSeconds = 60;
    const rescheduleEarliest = new Date(updatedAt.getTime() + (waitSeconds + bufferSeconds) * MS_PER_SECOND);
    const sourceFetch = makeFetchResult('stale body');
    github.fetchComment.mockResolvedValueOnce(sourceFetch);
    github.findLatestReviewLimitComment.mockResolvedValue({
      commentId: newCommentId,
      url: newCommentUrl,
      repoFullName: replacementRef.repoFullName,
      prNumber: replacementRef.prNumber,
      createdAt: getUniqueDate().toISOString(),
      updatedAt: updatedAt.toISOString(),
    });
    const replacementRunId = getUniqueString({ prefix: 'run-' });
    github.fetchComment.mockResolvedValueOnce(makeFetchResult(`[rate limit](...) wait 3600 seconds\n\n**Run ID**: \`${replacementRunId}\``));
    const probe = createMockReviewRetriggerProbe();
    probeFactory.createReviewRetriggerProbe.mockReturnValue(probe as any);

    const result = await inExecutionContext(() => reviewTrigger.trigger(item, TriggerSource.scheduler));

    expect(probe.staleCommentRescheduled).toHaveBeenCalledWith(rescheduleEarliest);
    expect(result).toHaveDetailedError('RETRIGGER_STALE_COMMENT_RESCHEDULE', {
      message: 'Source comment was replaced; item must be rescheduled',
      functionName: 'ReviewTrigger.trigger',
    });
    expect(result.error).toBeInstanceOf(StaleCommentRescheduledError);
    const err = result.error as StaleCommentRescheduledError;
    expect(err.sourceComment).toStrictEqual({ commentId: newCommentId, commentUrl: newCommentUrl, coderabbitRunId: replacementRunId });
    expect(err.originalSource).toStrictEqual({
      url: item.source_comment_url,
      createdAt: sourceFetch.createdAt,
      updatedAt: sourceFetch.updatedAt,
      classification: 'unknown',
      matchedPhrase: undefined,
      matchedOffset: undefined,
    });
    expect(err.rescheduleEarliest).toStrictEqual(rescheduleEarliest);
  });

  it('preserves the first source comment url across repeated replacements in the reschedule error', async () => {
    const { github, probeFactory, reviewTrigger } = setup();
    const item = generateQueueItemHydrationData({
      source_comment_id: staleCommentId,
      status: QueueStatus.pending,
      original_source_comment_url: 'https://github.com/gh-owner-1/gh-repo-2/pull/3#issuecomment-99',
    });
    const replacementRef = generateReviewRef();
    const sourceFetch = makeFetchResult('stale body');
    github.fetchComment.mockResolvedValueOnce(sourceFetch);
    github.findLatestReviewLimitComment.mockResolvedValue({
      commentId: newCommentId,
      url: newCommentUrl,
      repoFullName: replacementRef.repoFullName,
      prNumber: replacementRef.prNumber,
      createdAt: getUniqueDate().toISOString(),
      updatedAt: getUniqueDate().toISOString(),
    });
    github.fetchComment.mockResolvedValueOnce(makeFetchResult('[rate limit](...) wait 3600 seconds'));
    const probe = createMockReviewRetriggerProbe();
    probeFactory.createReviewRetriggerProbe.mockReturnValue(probe as any);

    const result = await inExecutionContext(() => reviewTrigger.trigger(item, TriggerSource.scheduler));

    expect(result).toHaveDetailedError('RETRIGGER_STALE_COMMENT_RESCHEDULE', {
      message: 'Source comment was replaced; item must be rescheduled',
      functionName: 'ReviewTrigger.trigger',
    });
    const err = result.error as StaleCommentRescheduledError;
    expect(err.originalSource).toStrictEqual({
      url: item.original_source_comment_url,
      createdAt: sourceFetch.createdAt,
      updatedAt: sourceFetch.updatedAt,
      classification: 'unknown',
      matchedPhrase: undefined,
      matchedOffset: undefined,
    });
  });

  it('throws when fetchComment fails with non-terminal error', async () => {
    const { github, reviewTrigger } = setup();
    const item = generateQueueItemHydrationData({ source_comment_id: staleCommentId, status: QueueStatus.pending });
    github.fetchComment.mockRejectedValue({ status: 500 });

    await expect(inExecutionContext(() => reviewTrigger.trigger(item, TriggerSource.scheduler))).rejects.toStrictEqual({ status: 500 });
  });

  it('throws when replacement comment fetch fails with non-terminal error', async () => {
    const { github, reviewTrigger } = setup();
    const item = generateQueueItemHydrationData({ source_comment_id: staleCommentId, status: QueueStatus.pending });
    const replacementRef = generateReviewRef();
    github.fetchComment.mockResolvedValueOnce(makeFetchResult('stale body'));
    github.findLatestReviewLimitComment.mockResolvedValue({
      commentId: newCommentId,
      url: newCommentUrl,
      repoFullName: replacementRef.repoFullName,
      prNumber: replacementRef.prNumber,
      createdAt: getUniqueDate().toISOString(),
      updatedAt: getUniqueDate().toISOString(),
    });
    github.fetchComment.mockRejectedValueOnce({ status: 500 });

    await expect(inExecutionContext(() => reviewTrigger.trigger(item, TriggerSource.scheduler))).rejects.toStrictEqual({ status: 500 });
  });

  it('returns err with RETRIGGER_ITEM_NOT_PENDING when item is not pending', async () => {
    const { github, probeFactory, reviewTrigger, logger } = setup();
    const item = generateQueueItemHydrationData({ status: QueueStatus.retriggered });

    const result = await inExecutionContext(() => reviewTrigger.trigger(item, TriggerSource.scheduler));

    expect(result).toHaveDetailedError('RETRIGGER_ITEM_NOT_PENDING', {
      message: 'Item is not in pending status',
      functionName: 'ReviewTrigger.trigger',
      details: { status: 'retriggered' },
    });
    expect(logger.warn).toHaveBeenCalledWith({ fn: 'ReviewTrigger.trigger', queueId: item.id, status: 'retriggered' }, 'Item not pending; refusing to trigger');
    expect(github.fetchComment).not.toHaveBeenCalled();
    expect(github.postRetrigger).not.toHaveBeenCalled();
    expect(probeFactory.createReviewRetriggerProbe).not.toHaveBeenCalled();
  });

  it('returns err with RETRIGGER_ITEM_NOT_PENDING when the row left pending before the post', async () => {
    const { github, probeFactory, reviewTrigger, queue, logger } = setup();
    const item = generateQueueItemHydrationData({ source_comment_id: staleCommentId, status: QueueStatus.pending });
    github.fetchComment.mockResolvedValue(makeFetchResult('rate limited by coderabbit.ai'));
    queue.getStatusById.mockResolvedValue(QueueStatus.resolved);
    const probe = createMockReviewRetriggerProbe();
    probeFactory.createReviewRetriggerProbe.mockReturnValue(probe as any);

    const result = await inExecutionContext(() => reviewTrigger.trigger(item, TriggerSource.dashboard_retrigger_now));

    expect(result).toHaveDetailedError('RETRIGGER_ITEM_NOT_PENDING', {
      message: 'Item is not in pending status',
      functionName: 'ReviewTrigger.trigger',
      details: { status: 'resolved' },
    });
    expect(queue.getStatusById).toHaveBeenCalledWith(item.id);
    expect(github.postRetrigger).not.toHaveBeenCalled();
    expect(queue.markRetriggered).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(
      { fn: 'ReviewTrigger.trigger', repo: item.repo_full_name, pr: item.pr_number, queueId: item.id, status: 'resolved' },
      'Item not pending before post; refusing to trigger',
    );
  });

  it('keeps the resolution when the item resolves during the post', async () => {
    const { github, probeFactory, reviewTrigger, queue, pullRequests, systemState, tx, logger } = setup();
    const item = generateQueueItemHydrationData({ source_comment_id: staleCommentId, status: QueueStatus.pending });
    github.fetchComment.mockResolvedValue(makeFetchResult('rate limited by coderabbit.ai'));
    postedCommentUrl = commentUrl;
    queue.markRetriggered.mockResolvedValue(false);
    const probe = createMockReviewRetriggerProbe();
    probeFactory.createReviewRetriggerProbe.mockReturnValue(probe as any);

    const result = await inExecutionContext(() => reviewTrigger.trigger(item, TriggerSource.dashboard_retrigger_now));

    expect(result).toHaveDetailedError('RETRIGGER_ITEM_NOT_PENDING', {
      message: 'Item is not in pending status',
      functionName: 'ReviewTrigger.trigger',
    });
    expect(queue.markRetriggered).toHaveBeenCalledWith(item.id, new Date(frozenNow.getTime() + ACCOUNT_COOLDOWN_MS), commentUrl, undefined, tx);
    expect(pullRequests.incrementRetriggerCount).not.toHaveBeenCalled();
    expect(probe.reviewRetriggered).not.toHaveBeenCalled();
    expect(systemState.setNextReviewAvailableAt).toHaveBeenCalledWith(new Date(frozenNow.getTime() + ACCOUNT_COOLDOWN_MS), tx);
    expect(logger.warn).toHaveBeenCalledWith(
      { fn: 'ReviewTrigger.trigger', repo: item.repo_full_name, pr: item.pr_number, queueId: item.id },
      'Item resolved before the retrigger completed; kept its resolution',
    );
  });

  it('returns err with RETRIGGER_HEAD_ALREADY_REVIEWED and posts nothing when a recorded review covers the head', async () => {
    const { github, probeFactory, reviewTrigger, pullRequests } = setup();
    const item = generateQueueItemHydrationData({ source_comment_id: staleCommentId, status: QueueStatus.pending });
    const reviewedHeadSha = getUniqueString({ prefix: 'sha-' });
    pullRequests.findReviewedHeadSha.mockResolvedValue(reviewedHeadSha);
    const probe = createMockReviewRetriggerProbe();
    probeFactory.createReviewRetriggerProbe.mockReturnValue(probe as any);

    const result = await inExecutionContext(() => reviewTrigger.trigger(item, TriggerSource.scheduler));

    expect(result).toHaveDetailedError('RETRIGGER_HEAD_ALREADY_REVIEWED', {
      message: 'A recorded review already covers the pull request head',
      functionName: 'ReviewTrigger.trigger',
      details: { headSha: reviewedHeadSha },
    });
    expect(pullRequests.findReviewedHeadSha).toHaveBeenCalledWith(item.pull_request_id, undefined);
    expect(probe.headAlreadyReviewed).toHaveBeenCalledWith(reviewedHeadSha);
    expect(github.fetchComment).not.toHaveBeenCalled();
    expect(github.postRetrigger).not.toHaveBeenCalled();
  });

  it('leaves a recorded head review to the operator on a dashboard retrigger', async () => {
    const { github, probeFactory, reviewTrigger, pullRequests, queue, tx } = setup();
    const item = generateQueueItemHydrationData({ source_comment_id: staleCommentId, status: QueueStatus.pending });
    pullRequests.findReviewedHeadSha.mockResolvedValue(getUniqueString({ prefix: 'sha-' }));
    github.fetchComment.mockResolvedValue(makeFetchResult('rate limited by coderabbit.ai'));
    postedCommentUrl = commentUrl;
    const probe = createMockReviewRetriggerProbe();
    probeFactory.createReviewRetriggerProbe.mockReturnValue(probe as any);

    const result = await inExecutionContext(() => reviewTrigger.trigger(item, TriggerSource.dashboard_retrigger_now));

    expect(pullRequests.findReviewedHeadSha).not.toHaveBeenCalled();
    expect(result).toBeSuccess({ retriggeredCommentUrl: commentUrl });
    expect(queue.markRetriggered).toHaveBeenCalledWith(item.id, new Date(frozenNow.getTime() + ACCOUNT_COOLDOWN_MS), commentUrl, undefined, tx);
  });

  it('returns err with RETRIGGER_RATE_LIMIT_BLOCKED while the GitHub rate-limit window holds', async () => {
    const { github, probeFactory, reviewTrigger, rateLimitGate } = setup();
    const item = generateQueueItemHydrationData({ source_comment_id: staleCommentId, status: QueueStatus.pending });
    rateLimitGate.isBlocked.mockReturnValue(true);
    rateLimitGate.retryAfterMs.mockReturnValue(RATE_LIMIT_RETRY_AFTER_MS);
    const probe = createMockReviewRetriggerProbe();
    probeFactory.createReviewRetriggerProbe.mockReturnValue(probe as any);

    const result = await inExecutionContext(() => reviewTrigger.trigger(item, TriggerSource.scheduler));

    expect(result).toHaveDetailedError('RETRIGGER_RATE_LIMIT_BLOCKED', {
      message: 'GitHub rate limit window is active',
      functionName: 'ReviewTrigger.trigger',
      details: { blockedUntil: new Date(frozenNow.getTime() + RATE_LIMIT_RETRY_AFTER_MS).toISOString() },
    });
    expect(probe.rateLimitBlocked).toHaveBeenCalledWith();
    expect(github.fetchComment).not.toHaveBeenCalled();
    expect(github.postRetrigger).not.toHaveBeenCalled();
  });

  it('names the current instant when the gate reports no remaining wait', async () => {
    const { probeFactory, reviewTrigger, rateLimitGate } = setup();
    const item = generateQueueItemHydrationData({ source_comment_id: staleCommentId, status: QueueStatus.pending });
    rateLimitGate.isBlocked.mockReturnValue(true);
    rateLimitGate.retryAfterMs.mockReturnValue(undefined);
    const probe = createMockReviewRetriggerProbe();
    probeFactory.createReviewRetriggerProbe.mockReturnValue(probe as any);

    const result = await inExecutionContext(() => reviewTrigger.trigger(item, TriggerSource.scheduler));

    expect(result).toHaveDetailedError('RETRIGGER_RATE_LIMIT_BLOCKED', {
      message: 'GitHub rate limit window is active',
      functionName: 'ReviewTrigger.trigger',
      details: { blockedUntil: frozenNow.toISOString() },
    });
  });

  it('closes the shared window and rethrows when a GitHub call reports a rate limit', async () => {
    const { github, reviewTrigger, rateLimitGate } = setup();
    const item = generateQueueItemHydrationData({ source_comment_id: staleCommentId, status: QueueStatus.pending });
    const rateLimitError = { status: 403 };
    github.fetchComment.mockRejectedValue(rateLimitError);

    await expect(inExecutionContext(() => reviewTrigger.trigger(item, TriggerSource.scheduler))).rejects.toStrictEqual(rateLimitError);

    expect(rateLimitGate.recordError).toHaveBeenCalledWith(rateLimitError);
    expect(github.postRetrigger).not.toHaveBeenCalled();
  });

  it('builds replacement diagnosis when item has original_source_comment_url', async () => {
    const { github, probeFactory, logger, reviewTrigger, queue, tx } = setup();
    const item = generateQueueItemHydrationData({
      source_comment_id: staleCommentId,
      status: QueueStatus.pending,
      original_source_comment_url: 'https://github.com/gh-owner-1/gh-repo-2/pull/3#issuecomment-99',
    });
    const replacementCreatedAt = getUniqueDate().toISOString();
    const replacementUpdatedAt = getUniqueDate().toISOString();
    const originalCreatedAt = getUniqueDate().toISOString();
    const originalUpdatedAt = getUniqueDate().toISOString();
    github.fetchComment.mockResolvedValue({
      body: 'rate limited by coderabbit.ai Please wait 10 minutes before requesting another review.',
      createdAt: replacementCreatedAt,
      updatedAt: replacementUpdatedAt,
    });
    github.fetchCommentByUrl.mockResolvedValue({
      body: 'rate limited by coderabbit.ai',
      createdAt: originalCreatedAt,
      updatedAt: originalUpdatedAt,
    });
    postedCommentUrl = commentUrl;
    const probe = createMockReviewRetriggerProbe();
    probeFactory.createReviewRetriggerProbe.mockReturnValue(probe as any);

    const result = await inExecutionContext(() => reviewTrigger.trigger(item, TriggerSource.scheduler));

    expect(result.success).toBe(true);
    expect(github.postRetrigger).toHaveBeenCalledWith(item.repo_full_name, item.pr_number, item.source_comment_url, generatedRunId, 'scheduler', {
      sourceComment: {
        url: item.original_source_comment_url,
        createdAt: originalCreatedAt,
        updatedAt: originalUpdatedAt,
        classification: 'review_limited',
        matchedPhrase: RATE_LIMIT_PHRASE,
        matchedOffset: RATE_LIMIT_PHRASE_OFFSET,
      },
      replacementComment: {
        url: item.source_comment_url,
        createdAt: replacementCreatedAt,
        updatedAt: replacementUpdatedAt,
        classification: 'review_limited',
        matchedPhrase: RATE_LIMIT_PHRASE,
        matchedOffset: RATE_LIMIT_PHRASE_OFFSET,
      },
      waitSeconds: 600,
      decision: 'replacement',
    });
    expect(queue.markRetriggered).toHaveBeenCalledWith(item.id, new Date(frozenNow.getTime() + ACCOUNT_COOLDOWN_MS), commentUrl, undefined, tx);
    expect(logger.info).toHaveBeenCalledWith(
      { fn: 'ReviewTrigger.trigger', repo: item.repo_full_name, pr: item.pr_number, queueId: item.id },
      'Posting retrigger',
    );
  });

  it('falls back to empty diagnosis when original source comment returns 404', async () => {
    const { github, probeFactory, logger, reviewTrigger, queue, tx } = setup();
    const item = generateQueueItemHydrationData({
      source_comment_id: staleCommentId,
      status: QueueStatus.pending,
      original_source_comment_url: 'https://github.com/gh-owner-1/gh-repo-2/pull/3#issuecomment-99',
    });
    const replacementCreatedAt = getUniqueDate().toISOString();
    const replacementUpdatedAt = getUniqueDate().toISOString();
    github.fetchComment.mockResolvedValue({
      body: 'rate limited by coderabbit.ai',
      createdAt: replacementCreatedAt,
      updatedAt: replacementUpdatedAt,
    });
    github.fetchCommentByUrl.mockRejectedValue({ status: 404 });
    postedCommentUrl = commentUrl;
    const probe = createMockReviewRetriggerProbe();
    probeFactory.createReviewRetriggerProbe.mockReturnValue(probe as any);

    const result = await inExecutionContext(() => reviewTrigger.trigger(item, TriggerSource.scheduler));

    expect(result.success).toBe(true);
    expect(github.postRetrigger).toHaveBeenCalledWith(item.repo_full_name, item.pr_number, item.source_comment_url, generatedRunId, 'scheduler', {
      sourceComment: {
        url: item.original_source_comment_url,
        createdAt: '',
        updatedAt: '',
        classification: 'unknown',
        matchedPhrase: undefined,
        matchedOffset: undefined,
      },
      replacementComment: {
        url: item.source_comment_url,
        createdAt: replacementCreatedAt,
        updatedAt: replacementUpdatedAt,
        classification: 'review_limited',
        matchedPhrase: RATE_LIMIT_PHRASE,
        matchedOffset: RATE_LIMIT_PHRASE_OFFSET,
      },
      waitSeconds: undefined,
      decision: 'replacement',
    });
    expect(queue.markRetriggered).toHaveBeenCalledWith(item.id, new Date(frozenNow.getTime() + ACCOUNT_COOLDOWN_MS), commentUrl, undefined, tx);
    expect(logger.info).toHaveBeenCalledWith(
      { fn: 'ReviewTrigger.trigger', repo: item.repo_full_name, pr: item.pr_number, queueId: item.id },
      'Posting retrigger',
    );
  });

  it('falls back to empty diagnosis and logs warn when original source comment fetch fails with server error', async () => {
    const { github, probeFactory, logger, reviewTrigger, queue, tx } = setup();
    const item = generateQueueItemHydrationData({
      source_comment_id: staleCommentId,
      status: QueueStatus.pending,
      original_source_comment_url: 'https://github.com/gh-owner-1/gh-repo-2/pull/3#issuecomment-99',
    });
    const replacementCreatedAt = getUniqueDate().toISOString();
    const replacementUpdatedAt = getUniqueDate().toISOString();
    const fetchError = { status: 500 };
    github.fetchComment.mockResolvedValue({
      body: 'rate limited by coderabbit.ai',
      createdAt: replacementCreatedAt,
      updatedAt: replacementUpdatedAt,
    });
    github.fetchCommentByUrl.mockRejectedValue(fetchError);
    postedCommentUrl = commentUrl;
    const probe = createMockReviewRetriggerProbe();
    probeFactory.createReviewRetriggerProbe.mockReturnValue(probe as any);

    const result = await inExecutionContext(() => reviewTrigger.trigger(item, TriggerSource.scheduler));

    expect(result.success).toBe(true);
    expect(logger.warn).toHaveBeenCalledWith(
      { fn: 'ReviewTrigger.buildReplacementDiagnosis', originalUrl: item.original_source_comment_url, error: fetchError },
      'Failed to fetch original source comment; falling back to empty diagnosis',
    );
    expect(github.postRetrigger).toHaveBeenCalledWith(item.repo_full_name, item.pr_number, item.source_comment_url, generatedRunId, 'scheduler', {
      sourceComment: {
        url: item.original_source_comment_url,
        createdAt: '',
        updatedAt: '',
        classification: 'unknown',
        matchedPhrase: undefined,
        matchedOffset: undefined,
      },
      replacementComment: {
        url: item.source_comment_url,
        createdAt: replacementCreatedAt,
        updatedAt: replacementUpdatedAt,
        classification: 'review_limited',
        matchedPhrase: RATE_LIMIT_PHRASE,
        matchedOffset: RATE_LIMIT_PHRASE_OFFSET,
      },
      waitSeconds: undefined,
      decision: 'replacement',
    });
    expect(queue.markRetriggered).toHaveBeenCalledWith(item.id, new Date(frozenNow.getTime() + ACCOUNT_COOLDOWN_MS), commentUrl, undefined, tx);
  });

  it('preserves existing later cooldown when bumping nextReviewAvailableAt', async () => {
    const { github, probeFactory, reviewTrigger, systemState, tx } = setup();
    const item = generateQueueItemHydrationData({ source_comment_id: staleCommentId, status: QueueStatus.pending });
    const laterCooldown = new Date(frozenNow.getTime() + ACCOUNT_COOLDOWN_MS * 2);
    systemState.getNextReviewAvailableAt.mockResolvedValue(laterCooldown);
    github.fetchComment.mockResolvedValue(makeFetchResult('rate limited by coderabbit.ai'));
    postedCommentUrl = commentUrl;
    const probe = createMockReviewRetriggerProbe();
    probeFactory.createReviewRetriggerProbe.mockReturnValue(probe as any);

    await inExecutionContext(() => reviewTrigger.trigger(item, TriggerSource.scheduler));

    expect(systemState.setNextReviewAvailableAt).toHaveBeenCalledWith(laterCooldown, tx);
  });
});
