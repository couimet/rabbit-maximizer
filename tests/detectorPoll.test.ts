import { config } from '../src/config.js';
import { type CoderabbitCommentClassifier, type CoderabbitGitHubClient, GitHubRateLimitGate } from '../src/github/index.js';
import { type DirectCommentChecker, PollDetector } from '../src/services.js';
import type { DetectedComment, OnDetectedCallback } from '../src/types/index.js';

import {
  createCoderabbitCommentClassifier,
  createMockCoderabbitCommentRepo,
  createMockCoderabbitGitHubClient,
  createMockDirectCommentChecker,
  createMockHeadDriftRecoverer,
  createMockOnDetectedCallback,
  createMockPrScanner,
  createMockPullRequestRepo,
  createMockStalePrRecoverer,
  createMockSystemStateRepository,
  drainMicrotasks,
  generateDetectedCommentHydrationData,
  generateReviewRef,
} from './helpers/index.js';

import { getUniqueDate, getUniqueInt, getUniqueString } from '@couimet/dynamic-testing';
import type { Logger } from '@couimet/logger-contract';
import { createMockLogger } from '@couimet/logger-contract-testing';
import { beforeEach, describe, expect, it, jest } from '@jest/globals';

const POLL_INTERVAL_SEC = 90;
const POLL_INTERVAL_MS = POLL_INTERVAL_SEC * 1000;
const EXPECTED_REPO_COUNT = 1;
const MS_PER_SECOND = 1000;
const MS_PER_HOUR = 60 * 60 * MS_PER_SECOND;
const SECONDARY_LIMIT_RETRY_AFTER_SEC = 300;
const TICK_DEPTH = 20;
interface MockDetectorDeps {
  directCommentChecker: jest.Mocked<DirectCommentChecker>;
  github: jest.Mocked<CoderabbitGitHubClient>;
  headDriftRecoverer: ReturnType<typeof createMockHeadDriftRecoverer>;
  onDetected: jest.Mocked<OnDetectedCallback>;
  prScanner: ReturnType<typeof createMockPrScanner>;
  pullRequests: ReturnType<typeof createMockPullRequestRepo>;
  stalePrRecoverer: ReturnType<typeof createMockStalePrRecoverer>;
  systemStateRepo: ReturnType<typeof createMockSystemStateRepository>;
  coderabbitComments: ReturnType<typeof createMockCoderabbitCommentRepo>;
  gate: GitHubRateLimitGate;
  logger: Logger;
}

const setup = (): MockDetectorDeps => {
  const directCommentChecker = createMockDirectCommentChecker();
  const github = createMockCoderabbitGitHubClient();
  const headDriftRecoverer = createMockHeadDriftRecoverer();

  const onDetected = createMockOnDetectedCallback();
  const prScanner = createMockPrScanner();
  const pullRequests = createMockPullRequestRepo();
  const stalePrRecoverer = createMockStalePrRecoverer();
  const systemStateRepo = createMockSystemStateRepository();
  const coderabbitComments = createMockCoderabbitCommentRepo();
  const logger = createMockLogger();
  const gate = new GitHubRateLimitGate(systemStateRepo, logger);

  return {
    directCommentChecker,
    github,
    headDriftRecoverer,
    onDetected,
    prScanner,
    pullRequests,
    stalePrRecoverer,
    systemStateRepo,
    coderabbitComments,
    gate,
    logger,
  };
};

describe('PollDetector', () => {
  let deps: MockDetectorDeps;
  let frozenNow: Date;
  let pullRequestId: number;
  let classifier: CoderabbitCommentClassifier;

  beforeEach(() => {
    deps = setup();
    classifier = createCoderabbitCommentClassifier();
    frozenNow = getUniqueDate();
    pullRequestId = getUniqueInt();
    jest.useFakeTimers();
    jest.setSystemTime(frozenNow);
  });

  const createDetector = () =>
    new PollDetector(
      deps.github,
      deps.prScanner,
      deps.stalePrRecoverer,
      deps.headDriftRecoverer,
      deps.directCommentChecker,
      deps.onDetected,
      deps.pullRequests,
      deps.systemStateRepo,
      deps.coderabbitComments,
      classifier,
      deps.gate,
      deps.logger,
    );

  describe('start', () => {
    it('fires the first tick immediately and starts an interval', async () => {
      deps.github.searchReviewLimitComments.mockResolvedValue([]);

      const detector = createDetector();
      const { stop } = await detector.start();

      await drainMicrotasks(TICK_DEPTH);

      expect(deps.github.searchReviewLimitComments).toHaveBeenCalledTimes(1);
      expect(deps.logger.info).toHaveBeenCalledWith(
        { fn: 'PollDetector.start', pollIntervalSec: POLL_INTERVAL_SEC, repoCount: EXPECTED_REPO_COUNT },
        'Starting poll detector',
      );

      await stop();
    });

    it('stop clears the interval', async () => {
      deps.github.searchReviewLimitComments.mockResolvedValue([]);

      const detector = createDetector();
      const { stop } = await detector.start();

      await stop();
      jest.advanceTimersByTime(POLL_INTERVAL_MS * 2);

      expect(deps.github.searchReviewLimitComments).toHaveBeenCalledTimes(1);
      expect(deps.logger.info).toHaveBeenCalledWith({ fn: 'PollDetector.stop' }, 'Poll detector stopped');
    });
  });

  describe('poll tick markers', () => {
    it('persists the poll start before the quota read and the completion after the tick', async () => {
      deps.github.searchReviewLimitComments.mockResolvedValue([]);

      const detector = createDetector();
      const { stop } = await detector.start();

      await drainMicrotasks(TICK_DEPTH);

      expect(deps.systemStateRepo.setLastPollStartedAt).toHaveBeenCalledWith(frozenNow, undefined);
      expect(deps.systemStateRepo.setLastPollStartedAt.mock.invocationCallOrder[0]).toBeLessThan(deps.github.getQuota.mock.invocationCallOrder[0]);
      expect(deps.systemStateRepo.setLastPollCompletedAt).toHaveBeenCalledWith(frozenNow, undefined);

      await stop();
    });

    it('persists the poll completion when the quota read stops the tick', async () => {
      deps.github.getQuota.mockRejectedValue(new Error('quota unavailable'));

      const detector = createDetector();
      const { stop } = await detector.start();

      await drainMicrotasks(TICK_DEPTH);

      expect(deps.systemStateRepo.setLastPollCompletedAt).toHaveBeenCalledWith(frozenNow, undefined);

      await stop();
    });

    it('persists the poll completion when a mid-tick rate limit stops the tick', async () => {
      const rateLimitError = { status: 429, response: { headers: { 'retry-after': String(SECONDARY_LIMIT_RETRY_AFTER_SEC) } } };
      deps.directCommentChecker.check.mockImplementation(async () => {
        await deps.gate.recordError(rateLimitError);
        return [];
      });
      deps.github.searchReviewLimitComments.mockResolvedValue([]);

      const detector = createDetector();
      const { stop } = await detector.start();

      await drainMicrotasks(TICK_DEPTH);

      expect(deps.systemStateRepo.setLastPollCompletedAt).toHaveBeenCalledWith(frozenNow, undefined);

      await stop();
    });

    it('warns and continues when persisting the poll start fails', async () => {
      const persistError = new Error('DB write failed');
      deps.systemStateRepo.setLastPollStartedAt.mockRejectedValue(persistError);
      deps.github.searchReviewLimitComments.mockResolvedValue([]);

      const detector = createDetector();
      const { stop } = await detector.start();

      await drainMicrotasks(TICK_DEPTH);

      expect(deps.logger.warn).toHaveBeenCalledWith({ fn: 'PollDetector.tick', error: persistError }, 'Failed to persist lastPollStartedAt; continuing');
      expect(deps.github.searchReviewLimitComments).toHaveBeenCalledTimes(1);

      await stop();
    });

    it('warns when persisting the poll completion fails', async () => {
      const persistError = new Error('DB write failed');
      deps.systemStateRepo.setLastPollCompletedAt.mockRejectedValue(persistError);
      deps.github.searchReviewLimitComments.mockResolvedValue([]);

      const detector = createDetector();
      const { stop } = await detector.start();

      await drainMicrotasks(TICK_DEPTH);

      expect(deps.logger.warn).toHaveBeenCalledWith({ fn: 'PollDetector.tick', error: persistError }, 'Failed to persist lastPollCompletedAt; continuing');

      await stop();
    });
  });

  describe('detection', () => {
    it('fetches body, verifies markers, and fires onDetected callback', async () => {
      const comment = generateDetectedCommentHydrationData();
      const bodyText = 'some text rate limited by coderabbit.ai more text Please wait 5 minutes and 30 seconds before requesting another review.';
      deps.github.searchReviewLimitComments.mockResolvedValue([comment]);
      deps.github.fetchComment.mockResolvedValue({ body: bodyText, createdAt: comment.createdAt, updatedAt: comment.updatedAt });
      deps.pullRequests.findByRepoAndPr.mockResolvedValue({ id: pullRequestId, head_sha: null });

      const detector = createDetector();
      await detector.start();

      await drainMicrotasks(TICK_DEPTH);

      const [owner, repo] = comment.repoFullName.split('/');
      expect(deps.github.fetchComment).toHaveBeenCalledWith(owner, repo, comment.commentId);
      expect(deps.onDetected).toHaveBeenCalledWith({ ...comment, body: bodyText, commentType: 'review_limited' }, pullRequestId);
    });

    it('detects comment even when parseWaitSeconds returns undefined', async () => {
      const comment = generateDetectedCommentHydrationData();
      const bodyText = 'rate limited by coderabbit.ai but no wait time pattern';
      deps.github.searchReviewLimitComments.mockResolvedValue([comment]);
      deps.github.fetchComment.mockResolvedValue({ body: bodyText, createdAt: comment.createdAt, updatedAt: comment.updatedAt });
      deps.pullRequests.findByRepoAndPr.mockResolvedValue({ id: pullRequestId, head_sha: null });

      const detector = createDetector();
      await detector.start();

      await drainMicrotasks(TICK_DEPTH);

      expect(deps.onDetected).toHaveBeenCalledWith({ ...comment, body: bodyText, commentType: 'review_limited' }, pullRequestId);
      expect(deps.systemStateRepo.setNextReviewAvailableAtIfLater).toHaveBeenCalledWith(
        new Date(new Date(comment.updatedAt).getTime() + config.REVIEW_LIMIT_FALLBACK_WAIT_SEC * MS_PER_SECOND),
        undefined,
      );
    });

    it('scans for PRs at the top of executeTick', async () => {
      deps.github.searchReviewLimitComments.mockResolvedValue([]);

      const detector = createDetector();
      await detector.start();

      await drainMicrotasks(TICK_DEPTH);

      expect(deps.prScanner.scan).toHaveBeenCalled();
      expect(deps.github.searchReviewLimitComments).toHaveBeenCalled();
      expect(deps.prScanner.scan.mock.invocationCallOrder[0]).toBeLessThan(deps.github.searchReviewLimitComments.mock.invocationCallOrder[0]);
    });

    it('calls stalePrRecoverer.recover() after scan', async () => {
      deps.github.searchReviewLimitComments.mockResolvedValue([]);

      const detector = createDetector();
      await detector.start();

      await drainMicrotasks(TICK_DEPTH);

      expect(deps.prScanner.scan.mock.invocationCallOrder[0]).toBeLessThan(deps.stalePrRecoverer.recover.mock.invocationCallOrder[0]);
    });

    it('skips comment when PR is not registered', async () => {
      const comment = generateDetectedCommentHydrationData();
      const bodyText = 'rate limited by coderabbit.ai some text';
      deps.github.searchReviewLimitComments.mockResolvedValue([comment]);
      deps.github.fetchComment.mockResolvedValue({ body: bodyText, createdAt: comment.createdAt, updatedAt: comment.updatedAt });

      const detector = createDetector();
      await detector.start();

      await drainMicrotasks(TICK_DEPTH);

      expect(deps.onDetected).not.toHaveBeenCalled();
      expect(deps.logger.warn).toHaveBeenCalledWith(
        { fn: 'PollDetector.tick', repo: comment.repoFullName, pr: comment.prNumber },
        'PR not registered; skipping comment',
      );
    });

    it('passes pullRequestId to onDetected', async () => {
      const comment = generateDetectedCommentHydrationData();
      const bodyText = 'rate limited by coderabbit.ai Please wait 5 minutes and 30 seconds before requesting another review.';
      deps.github.searchReviewLimitComments.mockResolvedValue([comment]);
      deps.github.fetchComment.mockResolvedValue({ body: bodyText, createdAt: comment.createdAt, updatedAt: comment.updatedAt });
      deps.pullRequests.findByRepoAndPr.mockResolvedValue({ id: pullRequestId, head_sha: null });

      const detector = createDetector();
      await detector.start();

      await drainMicrotasks(TICK_DEPTH);

      expect(deps.onDetected).toHaveBeenCalledWith({ ...comment, body: bodyText, commentType: 'review_limited' }, pullRequestId);
    });
  });

  describe('self-marker exclusion', () => {
    it('skips comments whose full body contains the own-retrigger marker', async () => {
      const comment = generateDetectedCommentHydrationData();
      const bodyText = 'rate limited by coderabbit.ai <!-- rabbit-maximizer already processed -->';
      deps.github.searchReviewLimitComments.mockResolvedValue([comment]);
      deps.github.fetchComment.mockResolvedValue({ body: bodyText, createdAt: comment.createdAt, updatedAt: comment.updatedAt });

      const detector = createDetector();
      await detector.start();

      await drainMicrotasks(TICK_DEPTH);

      const [owner, repo] = comment.repoFullName.split('/');
      expect(deps.onDetected).not.toHaveBeenCalled();
      expect(deps.logger.debug).toHaveBeenCalledWith(
        { fn: 'PollDetector.tick', owner, repo, commentId: comment.commentId },
        'Skipping comment with own retrigger marker',
      );
    });

    it('skips comments with unknown classification', async () => {
      const comment = generateDetectedCommentHydrationData();
      const bodyText = 'some unrelated comment body';
      deps.github.searchReviewLimitComments.mockResolvedValue([comment]);
      deps.github.fetchComment.mockResolvedValue({ body: bodyText, createdAt: comment.createdAt, updatedAt: comment.updatedAt });

      const detector = createDetector();
      await detector.start();

      await drainMicrotasks(TICK_DEPTH);

      const [owner, repo] = comment.repoFullName.split('/');
      expect(deps.onDetected).not.toHaveBeenCalled();
      expect(deps.logger.debug).toHaveBeenCalledWith(
        { fn: 'PollDetector.tick', owner, repo, commentId: comment.commentId },
        'Skipping comment with unknown classification',
      );
    });

    it('accepts review_skipped comments and fires onDetected callback', async () => {
      const comment = generateDetectedCommentHydrationData();
      const bodyText = 'skip review by coderabbit.ai some additional context';
      deps.github.searchReviewLimitComments.mockResolvedValue([comment]);
      deps.github.fetchComment.mockResolvedValue({ body: bodyText, createdAt: comment.createdAt, updatedAt: comment.updatedAt });
      deps.pullRequests.findByRepoAndPr.mockResolvedValue({ id: pullRequestId, head_sha: null });

      const detector = createDetector();
      await detector.start();

      await drainMicrotasks(TICK_DEPTH);

      expect(deps.onDetected).toHaveBeenCalledWith({ ...comment, body: bodyText, commentType: 'review_skipped' }, pullRequestId);
    });
  });

  describe('search path freshness gate', () => {
    it('skips an already-seen comment when updatedAt is not newer than last_seen_at', async () => {
      const comment = generateDetectedCommentHydrationData();
      const bodyText = 'skip review by coderabbit.ai some additional context';
      const lastSeenAt = new Date(new Date(comment.updatedAt).getTime() + MS_PER_SECOND);
      deps.github.searchReviewLimitComments.mockResolvedValue([comment]);
      deps.github.fetchComment.mockResolvedValue({ body: bodyText, createdAt: comment.createdAt, updatedAt: comment.updatedAt });
      deps.pullRequests.findByRepoAndPr.mockResolvedValue({ id: pullRequestId, head_sha: null });
      deps.coderabbitComments.findByCommentId.mockResolvedValue({ last_seen_at: lastSeenAt } as any);

      const detector = createDetector();
      await detector.start();

      await drainMicrotasks(TICK_DEPTH);

      expect(deps.coderabbitComments.findByCommentId).toHaveBeenCalledWith(pullRequestId, comment.commentId);
      expect(deps.onDetected).not.toHaveBeenCalled();
      const [owner, repo] = comment.repoFullName.split('/');
      expect(deps.logger.debug).toHaveBeenCalledWith({ fn: 'PollDetector.tick', owner, repo, commentId: comment.commentId }, 'Skipping comment already seen');
    });

    it('fires onDetected when the comment is newer than the stored last_seen_at', async () => {
      const comment = generateDetectedCommentHydrationData();
      const bodyText = 'skip review by coderabbit.ai some additional context';
      const lastSeenAt = new Date(new Date(comment.updatedAt).getTime() - MS_PER_SECOND);
      deps.github.searchReviewLimitComments.mockResolvedValue([comment]);
      deps.github.fetchComment.mockResolvedValue({ body: bodyText, createdAt: comment.createdAt, updatedAt: comment.updatedAt });
      deps.pullRequests.findByRepoAndPr.mockResolvedValue({ id: pullRequestId, head_sha: null });
      deps.coderabbitComments.findByCommentId.mockResolvedValue({ last_seen_at: lastSeenAt } as any);

      const detector = createDetector();
      await detector.start();

      await drainMicrotasks(TICK_DEPTH);

      expect(deps.onDetected).toHaveBeenCalledWith({ ...comment, body: bodyText, commentType: 'review_skipped' }, pullRequestId);
    });
  });

  describe('acknowledgement check', () => {
    it('checks every pending PR and records each acknowledgement', async () => {
      const firstRef = generateReviewRef();
      const secondRef = generateReviewRef();
      const firstAck = { id: getUniqueInt(), repo_full_name: firstRef.repoFullName, pr_number: firstRef.prNumber, last_review_requested_at: getUniqueDate() };
      const secondAck = {
        id: getUniqueInt(),
        repo_full_name: secondRef.repoFullName,
        pr_number: secondRef.prNumber,
        last_review_requested_at: getUniqueDate(),
      };
      const [firstOwner, firstRepoName] = firstRef.repoFullName.split('/');
      const [secondOwner, secondRepoName] = secondRef.repoFullName.split('/');
      const ackResult = { commentId: getUniqueInt(), commentUrl: getUniqueString({ prefix: 'https://gh/c/' }) };
      deps.github.searchReviewLimitComments.mockResolvedValue([]);
      deps.pullRequests.findPendingAcknowledgements.mockResolvedValue([firstAck, secondAck]);
      deps.github.findAcknowledgement.mockResolvedValue(ackResult);
      const detector = createDetector();
      await detector.start();
      await drainMicrotasks(TICK_DEPTH);
      expect(deps.github.findAcknowledgement).toHaveBeenCalledWith(firstOwner, firstRepoName, firstRef.prNumber, firstAck.last_review_requested_at);
      expect(deps.github.findAcknowledgement).toHaveBeenCalledWith(secondOwner, secondRepoName, secondRef.prNumber, secondAck.last_review_requested_at);
      expect(deps.pullRequests.recordAcknowledgement).toHaveBeenCalledWith(firstAck.id);
      expect(deps.pullRequests.recordAcknowledgement).toHaveBeenCalledWith(secondAck.id);
    });

    it('logs a warning for one PR and keeps checking the remaining PRs', async () => {
      const failingRef = generateReviewRef();
      const checkedRef = generateReviewRef();
      const ackError = new Error('GitHub unavailable');
      const failingAck = {
        id: getUniqueInt(),
        repo_full_name: failingRef.repoFullName,
        pr_number: failingRef.prNumber,
        last_review_requested_at: getUniqueDate(),
      };
      const checkedAck = {
        id: getUniqueInt(),
        repo_full_name: checkedRef.repoFullName,
        pr_number: checkedRef.prNumber,
        last_review_requested_at: getUniqueDate(),
      };
      const ackResult = { commentId: getUniqueInt(), commentUrl: getUniqueString({ prefix: 'https://gh/c/' }) };
      deps.github.searchReviewLimitComments.mockResolvedValue([]);
      deps.pullRequests.findPendingAcknowledgements.mockResolvedValue([failingAck, checkedAck]);
      deps.github.findAcknowledgement.mockRejectedValueOnce(ackError).mockResolvedValueOnce(ackResult);
      const detector = createDetector();
      await detector.start();
      await drainMicrotasks(TICK_DEPTH);
      expect(deps.logger.warn).toHaveBeenCalledWith(
        { fn: 'PollDetector.tick', repo: failingRef.repoFullName, pr: failingRef.prNumber, error: ackError },
        'Acknowledgement check failed for PR; continuing',
      );
      expect(deps.pullRequests.recordAcknowledgement).toHaveBeenCalledWith(checkedAck.id);
    });

    it('stops the tick and backs off when GitHub rate-limits an acknowledgement check', async () => {
      const firstRef = generateReviewRef();
      const secondRef = generateReviewRef();
      const rateLimitError = {
        status: 429,
        response: { headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': 'not-a-number' } },
      };
      const firstAck = { id: getUniqueInt(), repo_full_name: firstRef.repoFullName, pr_number: firstRef.prNumber, last_review_requested_at: getUniqueDate() };
      const secondAck = {
        id: getUniqueInt(),
        repo_full_name: secondRef.repoFullName,
        pr_number: secondRef.prNumber,
        last_review_requested_at: getUniqueDate(),
      };
      deps.github.searchReviewLimitComments.mockResolvedValue([]);
      deps.pullRequests.findPendingAcknowledgements.mockResolvedValue([firstAck, secondAck]);
      deps.github.findAcknowledgement.mockRejectedValue(rateLimitError);
      const detector = createDetector();
      await detector.start();
      await drainMicrotasks(TICK_DEPTH);
      expect(deps.logger.warn).toHaveBeenCalledWith(
        {
          fn: 'GitHubRateLimitGate.recordError',
          kind: 'throttled',
          status: 429,
          retryAfterSec: 60,
          blockedUntil: new Date(frozenNow.getTime() + 60 * MS_PER_SECOND),
          resetEpoch: undefined,
          resource: undefined,
          limit: undefined,
          remaining: 0,
          used: undefined,
          error: rateLimitError,
        },
        'GitHub API rate limit exhausted; all services back off until reset',
      );
      expect(deps.logger.warn).toHaveBeenCalledTimes(1);
      expect(deps.github.findAcknowledgement).toHaveBeenCalledTimes(1);
      expect(deps.pullRequests.recordAcknowledgement).not.toHaveBeenCalled();
    });

    it('keeps the computed cooldown when GitHub rate-limits an acknowledgement check', async () => {
      const rateLimitError = {
        status: 429,
        response: { headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': 'not-a-number' } },
      };
      const updatedAt = getUniqueDate().toISOString();
      const comment = generateDetectedCommentHydrationData({ updatedAt });
      const bodyText = 'rate limited by coderabbit.ai Please wait 5 minutes and 30 seconds before requesting another review.';
      const ackRef = generateReviewRef();
      const pendingAck = {
        id: getUniqueInt(),
        repo_full_name: ackRef.repoFullName,
        pr_number: ackRef.prNumber,
        last_review_requested_at: getUniqueDate(),
      };
      const expectedWaitSeconds = 5 * 60 + 30;
      const expectedDate = new Date(new Date(updatedAt).getTime() + expectedWaitSeconds * MS_PER_SECOND);
      deps.github.searchReviewLimitComments.mockResolvedValue([comment]);
      deps.github.fetchComment.mockResolvedValue({ body: bodyText, createdAt: comment.createdAt, updatedAt: comment.updatedAt });
      deps.pullRequests.findByRepoAndPr.mockResolvedValue({ id: pullRequestId, head_sha: null });
      deps.pullRequests.findPendingAcknowledgements.mockResolvedValue([pendingAck]);
      deps.github.findAcknowledgement.mockRejectedValue(rateLimitError);
      const detector = createDetector();
      await detector.start();
      await drainMicrotasks(TICK_DEPTH);
      expect(deps.systemStateRepo.setNextReviewAvailableAtIfLater).toHaveBeenCalledWith(expectedDate, undefined);
      expect(deps.logger.warn).toHaveBeenCalledWith(
        {
          fn: 'GitHubRateLimitGate.recordError',
          kind: 'throttled',
          status: 429,
          retryAfterSec: 60,
          blockedUntil: new Date(frozenNow.getTime() + 60 * MS_PER_SECOND),
          resetEpoch: undefined,
          resource: undefined,
          limit: undefined,
          remaining: 0,
          used: undefined,
          error: rateLimitError,
        },
        'GitHub API rate limit exhausted; all services back off until reset',
      );
    });

    it('logs a warning and continues when the acknowledgement query fails', async () => {
      const ackError = new Error('DB connection lost');
      deps.github.searchReviewLimitComments.mockResolvedValue([]);
      deps.pullRequests.findPendingAcknowledgements.mockRejectedValue(ackError);
      const detector = createDetector();
      await detector.start();
      await drainMicrotasks(TICK_DEPTH);
      expect(deps.logger.warn).toHaveBeenCalledWith({ fn: 'PollDetector.tick', error: ackError }, 'Acknowledgement query failed; continuing');
    });
  });

  describe('directCommentCheck', () => {
    it('calls directCommentChecker.check with merged scan and recover results', async () => {
      const ref = generateReviewRef();
      const prId = getUniqueInt();
      deps.prScanner.scan.mockResolvedValue({
        opened: 1,
        updated: 0,
        scannedPRs: [{ repoFullName: ref.repoFullName, prNumber: ref.prNumber, pullRequestId: prId, prTitle: ref.prTitle }],
      });
      deps.github.searchReviewLimitComments.mockResolvedValue([]);

      const detector = createDetector();
      await detector.start();

      await drainMicrotasks(TICK_DEPTH);

      expect(deps.directCommentChecker.check).toHaveBeenCalledWith([
        { repoFullName: ref.repoFullName, prNumber: ref.prNumber, pullRequestId: prId, prTitle: ref.prTitle },
      ]);
    });

    it('calls directCommentChecker.check before the broad search', async () => {
      deps.github.searchReviewLimitComments.mockResolvedValue([]);

      const detector = createDetector();
      await detector.start();

      await drainMicrotasks(TICK_DEPTH);

      expect(deps.directCommentChecker.check.mock.invocationCallOrder[0]).toBeLessThan(deps.github.searchReviewLimitComments.mock.invocationCallOrder[0]);
    });

    it('deduplicates PRs from scan and recover', async () => {
      const ref = generateReviewRef();
      const sharedId = getUniqueInt();
      deps.prScanner.scan.mockResolvedValue({
        opened: 1,
        updated: 0,
        scannedPRs: [{ repoFullName: ref.repoFullName, prNumber: ref.prNumber, pullRequestId: sharedId, prTitle: ref.prTitle }],
      });
      deps.stalePrRecoverer.recover.mockResolvedValue([
        {
          id: sharedId,
          repoFullName: ref.repoFullName,
          prNumber: ref.prNumber,
          title: ref.prTitle,
          authorLogin: getUniqueString(),
          lastReviewRequestedAt: getUniqueDate(),
        },
      ]);
      deps.github.searchReviewLimitComments.mockResolvedValue([]);

      const detector = createDetector();
      await detector.start();

      await drainMicrotasks(TICK_DEPTH);

      expect(deps.directCommentChecker.check).toHaveBeenCalledWith([
        { repoFullName: ref.repoFullName, prNumber: ref.prNumber, pullRequestId: sharedId, prTitle: ref.prTitle },
      ]);
    });
  });

  describe('rate-limit gate between steps', () => {
    const rateLimitError = { status: 429, response: { headers: { 'retry-after': String(SECONDARY_LIMIT_RETRY_AFTER_SEC) } } };

    it('stops before the head-drift pass when the direct check closes the window', async () => {
      deps.directCommentChecker.check.mockImplementation(async () => {
        await deps.gate.recordError(rateLimitError);
        return [];
      });
      deps.github.searchReviewLimitComments.mockResolvedValue([]);

      const detector = createDetector();
      await detector.start();

      await drainMicrotasks(TICK_DEPTH);

      expect(deps.headDriftRecoverer.recover).not.toHaveBeenCalled();
      expect(deps.github.searchReviewLimitComments).not.toHaveBeenCalled();
    });

    it('stops before the broad search when the head-drift pass closes the window', async () => {
      deps.headDriftRecoverer.recover.mockImplementation(async () => {
        await deps.gate.recordError(rateLimitError);
      });
      deps.github.searchReviewLimitComments.mockResolvedValue([]);

      const detector = createDetector();
      await detector.start();

      await drainMicrotasks(TICK_DEPTH);

      expect(deps.headDriftRecoverer.recover).toHaveBeenCalledTimes(1);
      expect(deps.github.searchReviewLimitComments).not.toHaveBeenCalled();
    });

    it('stops the comment walk when the previous fetch closes the window', async () => {
      const firstComment = generateDetectedCommentHydrationData();
      const secondComment = generateDetectedCommentHydrationData();
      deps.github.searchReviewLimitComments.mockResolvedValue([firstComment, secondComment]);
      deps.github.fetchComment.mockImplementation(async () => {
        await deps.gate.recordError(rateLimitError);
        return { body: 'rate limited by coderabbit.ai', createdAt: firstComment.createdAt, updatedAt: firstComment.updatedAt };
      });

      const detector = createDetector();
      await detector.start();

      await drainMicrotasks(TICK_DEPTH);

      expect(deps.github.fetchComment).toHaveBeenCalledTimes(1);
    });
  });

  describe('concurrency', () => {
    it('skips tick when another tick is already in-flight', async () => {
      let resolveSearch: (value: DetectedComment[]) => void;
      const searchPromise = new Promise<DetectedComment[]>((resolve) => {
        resolveSearch = resolve;
      });
      deps.github.searchReviewLimitComments.mockReturnValue(searchPromise);

      const detector = createDetector();
      const starting = detector.start();

      await drainMicrotasks(TICK_DEPTH);

      detector['tick']();

      await drainMicrotasks(TICK_DEPTH);

      expect(deps.github.searchReviewLimitComments).toHaveBeenCalledTimes(1);

      resolveSearch!([]);
      const { stop } = await starting;
      await stop();
    });
  });

  describe('error handling', () => {
    it('logs rate-limit warning when API returns 403 with exhausted quota and sets backoff', async () => {
      const resetEpoch = Math.ceil(frozenNow.getTime() / MS_PER_SECOND) + 120;
      const retryAfterMs = Math.max(0, resetEpoch * MS_PER_SECOND - frozenNow.getTime());
      const expectedRetryAfterSec = Math.ceil(retryAfterMs / MS_PER_SECOND);
      const limit = getUniqueInt();
      const used = getUniqueInt();
      const resource = getUniqueString();
      const rateLimitError = {
        status: 403,
        response: {
          headers: {
            'x-ratelimit-remaining': '0',
            'x-ratelimit-reset': String(resetEpoch),
            'x-ratelimit-limit': String(limit),
            'x-ratelimit-used': String(used),
            'x-ratelimit-resource': resource,
          },
        },
      };
      deps.github.searchReviewLimitComments.mockRejectedValue(rateLimitError);

      const detector = createDetector();
      await detector.start();

      await drainMicrotasks(TICK_DEPTH);

      expect(deps.logger.warn).toHaveBeenCalledWith(
        {
          fn: 'GitHubRateLimitGate.recordError',
          kind: 'quota-exhausted',
          status: 403,
          retryAfterSec: expectedRetryAfterSec,
          blockedUntil: new Date(resetEpoch * MS_PER_SECOND),
          resetEpoch,
          resource,
          limit,
          remaining: 0,
          used,
          error: rateLimitError,
        },
        'GitHub API rate limit exhausted; all services back off until reset',
      );
      expect(deps.github.searchReviewLimitComments).toHaveBeenCalledTimes(1);

      jest.advanceTimersByTime(POLL_INTERVAL_MS);
      await Promise.resolve();
      expect(deps.github.searchReviewLimitComments).toHaveBeenCalledTimes(1);
    });

    it('logs the quota budget on every tick', async () => {
      const quota = {
        resource: getUniqueString(),
        limit: getUniqueInt(),
        remaining: getUniqueInt(),
        used: getUniqueInt(),
        resetEpoch: getUniqueInt(),
      };
      deps.github.getQuota.mockResolvedValue(quota);
      deps.github.searchReviewLimitComments.mockResolvedValue([]);

      const detector = createDetector();
      const { stop } = await detector.start();

      await drainMicrotasks(TICK_DEPTH);

      expect(deps.logger.info).toHaveBeenCalledWith(
        { fn: 'PollDetector.tick', resource: quota.resource, limit: quota.limit, remaining: quota.remaining, used: quota.used, resetEpoch: quota.resetEpoch },
        'GitHub API quota',
      );

      jest.advanceTimersByTime(POLL_INTERVAL_MS);
      await drainMicrotasks(TICK_DEPTH);

      expect(deps.github.getQuota).toHaveBeenCalledTimes(2);

      await stop();
    });

    it('warns and continues when the quota read fails', async () => {
      const quotaError = new Error('rate limit endpoint unavailable');
      deps.github.getQuota.mockRejectedValue(quotaError);
      deps.github.searchReviewLimitComments.mockResolvedValue([]);

      const detector = createDetector();
      const { stop } = await detector.start();

      await drainMicrotasks(TICK_DEPTH);

      expect(deps.logger.warn).toHaveBeenCalledWith({ fn: 'PollDetector.tick', error: quotaError }, 'Quota read failed; continuing');
      expect(deps.github.searchReviewLimitComments).toHaveBeenCalledTimes(1);

      await stop();
    });

    it('backs off and stops the tick when the quota read reports a secondary rate limit', async () => {
      const rateLimitError = {
        status: 403,
        response: { headers: { 'retry-after': String(SECONDARY_LIMIT_RETRY_AFTER_SEC) } },
      };
      deps.github.getQuota.mockRejectedValue(rateLimitError);
      deps.github.searchReviewLimitComments.mockResolvedValue([]);

      const detector = createDetector();
      const { stop } = await detector.start();

      await drainMicrotasks(TICK_DEPTH);

      expect(deps.logger.warn).toHaveBeenCalledWith(
        {
          fn: 'GitHubRateLimitGate.recordError',
          kind: 'throttled',
          status: 403,
          retryAfterSec: SECONDARY_LIMIT_RETRY_AFTER_SEC,
          blockedUntil: new Date(frozenNow.getTime() + SECONDARY_LIMIT_RETRY_AFTER_SEC * MS_PER_SECOND),
          resetEpoch: undefined,
          resource: undefined,
          limit: undefined,
          remaining: undefined,
          used: undefined,
          error: rateLimitError,
        },
        'GitHub API rate limit exhausted; all services back off until reset',
      );
      expect(deps.github.searchReviewLimitComments).not.toHaveBeenCalled();

      jest.advanceTimersByTime(POLL_INTERVAL_MS);
      await drainMicrotasks(TICK_DEPTH);

      expect(deps.github.getQuota).toHaveBeenCalledTimes(1);
      expect(deps.github.searchReviewLimitComments).not.toHaveBeenCalled();

      await stop();
    });

    it('backs off for the one-minute minimum when a secondary limit reports a negative retry-after', async () => {
      const rateLimitError = {
        status: 403,
        response: { headers: { 'retry-after': '-5' } },
      };
      deps.github.getQuota.mockRejectedValue(rateLimitError);
      deps.github.searchReviewLimitComments.mockResolvedValue([]);

      const detector = createDetector();
      const { stop } = await detector.start();

      await drainMicrotasks(TICK_DEPTH);

      expect(deps.logger.warn).toHaveBeenCalledWith(
        {
          fn: 'GitHubRateLimitGate.recordError',
          kind: 'throttled',
          status: 403,
          retryAfterSec: 60,
          blockedUntil: new Date(frozenNow.getTime() + 60 * MS_PER_SECOND),
          resetEpoch: undefined,
          resource: undefined,
          limit: undefined,
          remaining: undefined,
          used: undefined,
          error: rateLimitError,
        },
        'GitHub API rate limit exhausted; all services back off until reset',
      );
      expect(deps.github.searchReviewLimitComments).not.toHaveBeenCalled();

      await stop();
    });

    it('backs off for the one-minute minimum when a secondary limit reports a non-finite retry-after', async () => {
      const rateLimitError = {
        status: 403,
        response: { headers: { 'retry-after': 'Infinity' } },
      };
      deps.github.getQuota.mockRejectedValue(rateLimitError);
      deps.github.searchReviewLimitComments.mockResolvedValue([]);

      const detector = createDetector();
      const { stop } = await detector.start();

      await drainMicrotasks(TICK_DEPTH);

      expect(deps.logger.warn).toHaveBeenCalledWith(
        {
          fn: 'GitHubRateLimitGate.recordError',
          kind: 'throttled',
          status: 403,
          retryAfterSec: 60,
          blockedUntil: new Date(frozenNow.getTime() + 60 * MS_PER_SECOND),
          resetEpoch: undefined,
          resource: undefined,
          limit: undefined,
          remaining: undefined,
          used: undefined,
          error: rateLimitError,
        },
        'GitHub API rate limit exhausted; all services back off until reset',
      );
      expect(deps.github.searchReviewLimitComments).not.toHaveBeenCalled();

      await stop();
    });

    it('backs off for the one-minute minimum when a 429 carries no parsable reset header', async () => {
      const rateLimitError = {
        status: 429,
        response: { headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': 'not-a-number' } },
      };
      deps.github.searchReviewLimitComments.mockRejectedValue(rateLimitError);

      const detector = createDetector();
      const { stop } = await detector.start();

      await drainMicrotasks(TICK_DEPTH);

      expect(deps.logger.warn).toHaveBeenCalledWith(
        {
          fn: 'GitHubRateLimitGate.recordError',
          kind: 'throttled',
          status: 429,
          retryAfterSec: 60,
          blockedUntil: new Date(frozenNow.getTime() + 60 * MS_PER_SECOND),
          resetEpoch: undefined,
          resource: undefined,
          limit: undefined,
          remaining: 0,
          used: undefined,
          error: rateLimitError,
        },
        'GitHub API rate limit exhausted; all services back off until reset',
      );
      expect(deps.github.searchReviewLimitComments).toHaveBeenCalledTimes(1);

      jest.advanceTimersByTime(POLL_INTERVAL_MS);
      await drainMicrotasks(TICK_DEPTH);
      expect(deps.github.searchReviewLimitComments).toHaveBeenCalledTimes(2);

      await stop();
    });

    it('logs generic warning for non-rate-limit errors and continues', async () => {
      const networkError = new Error('Network error');
      deps.github.searchReviewLimitComments.mockRejectedValue(networkError);

      const detector = createDetector();
      await detector.start();

      await drainMicrotasks(TICK_DEPTH);

      expect(deps.logger.warn).toHaveBeenCalledWith({ fn: 'PollDetector.tick', error: networkError }, 'Poll tick failed; will retry on next interval');
    });

    it('falls through to generic error log when rate limit response is missing a valid x-ratelimit-reset header', async () => {
      const badHeaderError = {
        status: 403,
        response: { headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': 'not-a-number' } },
      };
      deps.github.searchReviewLimitComments.mockRejectedValue(badHeaderError);

      const detector = createDetector();
      await detector.start();

      for (let i = 0; i < TICK_DEPTH; i++) {
        await Promise.resolve();
      }

      expect(deps.logger.warn).toHaveBeenCalledWith({ fn: 'PollDetector.tick', error: badHeaderError }, 'Poll tick failed; will retry on next interval');
    });
  });

  describe('system state tracking', () => {
    it('persists the earliest review-limit candidate when candidates exist', async () => {
      const updatedAt = getUniqueDate().toISOString();
      const comment = generateDetectedCommentHydrationData({ updatedAt });
      const bodyText = 'rate limited by coderabbit.ai Please wait 5 minutes and 30 seconds before requesting another review.';
      deps.github.searchReviewLimitComments.mockResolvedValue([comment]);
      deps.github.fetchComment.mockResolvedValue({ body: bodyText, createdAt: comment.createdAt, updatedAt: comment.updatedAt });
      deps.pullRequests.findByRepoAndPr.mockResolvedValue({ id: pullRequestId, head_sha: null });

      const expectedWaitSeconds = 5 * 60 + 30;
      const expectedDate = new Date(new Date(updatedAt).getTime() + expectedWaitSeconds * MS_PER_SECOND);

      const detector = createDetector();
      await detector.start();

      await drainMicrotasks(TICK_DEPTH);

      expect(deps.systemStateRepo.setNextReviewAvailableAtIfLater).toHaveBeenCalledWith(expectedDate, undefined);
      expect(deps.onDetected).toHaveBeenCalledWith({ ...comment, body: bodyText, commentType: 'review_limited' }, pullRequestId);
    });

    it('does not persist a cooldown when no review-limit candidates exist', async () => {
      deps.github.searchReviewLimitComments.mockResolvedValue([]);

      const detector = createDetector();
      await detector.start();

      await drainMicrotasks(TICK_DEPTH);

      expect(deps.systemStateRepo.setNextReviewAvailableAtIfLater).not.toHaveBeenCalled();
    });

    it('picks the earliest candidate across multiple comments', async () => {
      const earlyDate = getUniqueDate();
      const laterDate = new Date(earlyDate.getTime() + MS_PER_HOUR);
      const earlyComment = generateDetectedCommentHydrationData({ updatedAt: earlyDate.toISOString() });
      const laterComment = generateDetectedCommentHydrationData({ updatedAt: laterDate.toISOString() });
      const bodyText = 'rate limited by coderabbit.ai Please wait 10 minutes before requesting another review.';
      deps.github.searchReviewLimitComments.mockResolvedValue([earlyComment, laterComment]);
      deps.github.fetchComment.mockResolvedValue({ body: bodyText, createdAt: earlyComment.createdAt, updatedAt: earlyComment.updatedAt });
      deps.pullRequests.findByRepoAndPr.mockResolvedValue({ id: pullRequestId, head_sha: null });

      const expectedWaitSeconds = 600;
      const expectedDate = new Date(new Date(earlyComment.updatedAt).getTime() + expectedWaitSeconds * 1000);

      const detector = createDetector();
      await detector.start();

      await drainMicrotasks(TICK_DEPTH);

      expect(deps.systemStateRepo.setNextReviewAvailableAtIfLater).toHaveBeenCalledTimes(1);
      expect(deps.systemStateRepo.setNextReviewAvailableAtIfLater).toHaveBeenCalledWith(expectedDate, undefined);
      expect(deps.onDetected).toHaveBeenCalledTimes(2);
    });

    it('merges direct candidates from DirectCommentChecker into earliestNextReview', async () => {
      deps.github.searchReviewLimitComments.mockResolvedValue([]);
      const directCandidateDate = getUniqueDate();
      deps.directCommentChecker.check.mockResolvedValue([{ updatedAt: directCandidateDate, waitSeconds: 120 }]);

      const detector = createDetector();
      await detector.start();

      await drainMicrotasks(TICK_DEPTH);

      const expectedDate = new Date(directCandidateDate.getTime() + 120 * MS_PER_SECOND);
      expect(deps.systemStateRepo.setNextReviewAvailableAtIfLater).toHaveBeenCalledWith(expectedDate, undefined);
      expect(deps.logger.info).toHaveBeenCalledWith(
        { fn: 'PollDetector.start', pollIntervalSec: POLL_INTERVAL_SEC, repoCount: EXPECTED_REPO_COUNT },
        'Starting poll detector',
      );
    });

    it('uses REVIEW_LIMIT_FALLBACK_WAIT_SEC when direct candidate has no parsed waitSeconds', async () => {
      deps.github.searchReviewLimitComments.mockResolvedValue([]);
      const directCandidateDate = getUniqueDate();
      deps.directCommentChecker.check.mockResolvedValue([{ updatedAt: directCandidateDate, waitSeconds: undefined }]);

      const detector = createDetector();
      await detector.start();

      await drainMicrotasks(TICK_DEPTH);

      const expectedDate = new Date(directCandidateDate.getTime() + config.REVIEW_LIMIT_FALLBACK_WAIT_SEC * MS_PER_SECOND);
      expect(deps.systemStateRepo.setNextReviewAvailableAtIfLater).toHaveBeenCalledWith(expectedDate, undefined);
      expect(deps.logger.info).toHaveBeenCalledWith(
        { fn: 'PollDetector.start', pollIntervalSec: POLL_INTERVAL_SEC, repoCount: EXPECTED_REPO_COUNT },
        'Starting poll detector',
      );
    });

    it('picks earliest candidate across direct and search results', async () => {
      const directEarly = getUniqueDate();
      const searchLater = new Date(directEarly.getTime() + MS_PER_HOUR);
      const searchComment = generateDetectedCommentHydrationData({ updatedAt: searchLater.toISOString() });
      const bodyText = 'rate limited by coderabbit.ai Please wait 10 minutes before requesting another review.';
      deps.github.searchReviewLimitComments.mockResolvedValue([searchComment]);
      deps.github.fetchComment.mockResolvedValue({ body: bodyText, createdAt: searchComment.createdAt, updatedAt: searchComment.updatedAt });
      deps.pullRequests.findByRepoAndPr.mockResolvedValue({ id: pullRequestId, head_sha: null });
      deps.directCommentChecker.check.mockResolvedValue([{ updatedAt: directEarly, waitSeconds: 120 }]);

      const detector = createDetector();
      await detector.start();

      await drainMicrotasks(TICK_DEPTH);

      const directExpected = new Date(directEarly.getTime() + 120 * MS_PER_SECOND);
      const searchExpected = new Date(searchLater.getTime() + 600 * MS_PER_SECOND);
      expect(directExpected.getTime()).toBeLessThan(searchExpected.getTime());
      expect(deps.systemStateRepo.setNextReviewAvailableAtIfLater).toHaveBeenCalledWith(directExpected, undefined);
      expect(deps.logger.info).toHaveBeenCalledWith(
        { fn: 'PollDetector.start', pollIntervalSec: POLL_INTERVAL_SEC, repoCount: EXPECTED_REPO_COUNT },
        'Starting poll detector',
      );
    });
  });
});
