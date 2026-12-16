import type { CoderabbitCommentRepository, QueueRepository } from '../src/db/index.js';
import { CodeRabbitCommentType, QueueStatus, Resolution } from '../src/domain.js';
import { StaleCommentSweeper } from '../src/services.js';
import type { QueueItem } from '../src/types/index.js';

import {
  createMockCoderabbitCommentRepo,
  createMockOnDetectedCallback,
  createMockProbeFactory,
  createMockQueueRepo,
  createMockStaleCommentSweeperProbe,
  generateCoderabbitCommentHydrationData,
  generateQueueItemHydrationData,
  generateReviewRef,
} from './helpers/index.js';

import { getUniqueDate, getUniqueString } from '@couimet/dynamic-testing';
import { beforeEach, describe, expect, it, jest } from '@jest/globals';

const buildItem = (overrides: Partial<QueueItem>): QueueItem =>
  generateQueueItemHydrationData({
    status: QueueStatus.resolved,
    resolution: Resolution.StaleComment,
    resolved_at: getUniqueDate(),
    ...overrides,
  });

describe('StaleCommentSweeper', () => {
  let queue: jest.Mocked<QueueRepository>;
  let coderabbitComments: jest.Mocked<CoderabbitCommentRepository>;
  let onDetected: ReturnType<typeof createMockOnDetectedCallback>;
  let probe: ReturnType<typeof createMockStaleCommentSweeperProbe>;
  let sweeper: StaleCommentSweeper;

  beforeEach(() => {
    queue = createMockQueueRepo();
    coderabbitComments = createMockCoderabbitCommentRepo();
    onDetected = createMockOnDetectedCallback();
    probe = createMockStaleCommentSweeperProbe();
    const probes = createMockProbeFactory({ createStaleCommentSweeperProbe: jest.fn(() => probe) });
    sweeper = new StaleCommentSweeper(queue, coderabbitComments, onDetected, probes);
  });

  describe('sweep', () => {
    it('returns 0 and does not start the probe when no resolved stale-comment items exist', async () => {
      queue.getResolvedStaleCommentQueue.mockResolvedValue([]);

      const result = await sweeper.sweep();

      expect(result).toBe(0);
      expect(probe.sweepStarted).not.toHaveBeenCalled();
      expect(coderabbitComments.findByCommentId).not.toHaveBeenCalled();
      expect(onDetected).not.toHaveBeenCalled();
      expect(probe.completed).not.toHaveBeenCalled();
    });

    it('skips an item when no stored coderabbit comment exists', async () => {
      const ref = generateReviewRef();
      const item = buildItem({ repo_full_name: ref.repoFullName, pr_number: ref.prNumber, source_comment_id: ref.commentId });
      queue.getResolvedStaleCommentQueue.mockResolvedValue([item]);
      coderabbitComments.findByCommentId.mockResolvedValue(undefined);

      const result = await sweeper.sweep();

      expect(result).toBe(0);
      expect(probe.sweepStarted).toHaveBeenCalledWith(1);
      expect(coderabbitComments.findByCommentId).toHaveBeenCalledWith(item.pull_request_id, item.source_comment_id);
      expect(onDetected).not.toHaveBeenCalled();
      expect(probe.completed).toHaveBeenCalledWith(1, 0);
    });

    it('skips an item when the stored comment carries no body', async () => {
      const item = buildItem({});
      const comment = generateCoderabbitCommentHydrationData({
        comment_id: item.source_comment_id,
        pull_request_id: item.pull_request_id,
        comment_type: CodeRabbitCommentType.review_limited,
        last_body: null,
        gh_updated_at: new Date(item.resolved_at!.getTime() + 1000),
      });
      queue.getResolvedStaleCommentQueue.mockResolvedValue([item]);
      coderabbitComments.findByCommentId.mockResolvedValue(comment);

      const result = await sweeper.sweep();

      expect(result).toBe(0);
      expect(onDetected).not.toHaveBeenCalled();
      expect(probe.completed).toHaveBeenCalledWith(1, 0);
    });

    it('skips an item when the stored comment type is not reopenable', async () => {
      const item = buildItem({});
      const comment = generateCoderabbitCommentHydrationData({
        comment_id: item.source_comment_id,
        pull_request_id: item.pull_request_id,
        comment_type: CodeRabbitCommentType.review_refused,
        gh_updated_at: new Date(item.resolved_at!.getTime() + 1000),
      });
      queue.getResolvedStaleCommentQueue.mockResolvedValue([item]);
      coderabbitComments.findByCommentId.mockResolvedValue(comment);

      const result = await sweeper.sweep();

      expect(result).toBe(0);
      expect(onDetected).not.toHaveBeenCalled();
      expect(probe.completed).toHaveBeenCalledWith(1, 0);
    });

    it('skips an item when the stored comment was not updated after the resolution', async () => {
      const resolvedAt = new Date(2026, 0, 2);
      const item = buildItem({ resolved_at: resolvedAt });
      const comment = generateCoderabbitCommentHydrationData({
        comment_id: item.source_comment_id,
        pull_request_id: item.pull_request_id,
        comment_type: CodeRabbitCommentType.review_limited,
        gh_updated_at: new Date(resolvedAt.getTime() - 1000),
      });
      queue.getResolvedStaleCommentQueue.mockResolvedValue([item]);
      coderabbitComments.findByCommentId.mockResolvedValue(comment);

      const result = await sweeper.sweep();

      expect(result).toBe(0);
      expect(onDetected).not.toHaveBeenCalled();
      expect(probe.completed).toHaveBeenCalledWith(1, 0);
    });

    it('replays a stored review_limited edit through the enqueue path', async () => {
      const ref = generateReviewRef();
      const resolvedAt = new Date(2026, 0, 2);
      const updatedAt = new Date(resolvedAt.getTime() + 1000);
      const body = getUniqueString({ prefix: 'body-' });
      const item = buildItem({
        repo_full_name: ref.repoFullName,
        pr_number: ref.prNumber,
        source_comment_id: ref.commentId,
        resolved_at: resolvedAt,
      });
      const comment = generateCoderabbitCommentHydrationData({
        comment_id: item.source_comment_id,
        pull_request_id: item.pull_request_id,
        comment_type: CodeRabbitCommentType.review_limited,
        gh_updated_at: updatedAt,
        last_body: body,
      });
      queue.getResolvedStaleCommentQueue.mockResolvedValue([item]);
      coderabbitComments.findByCommentId.mockResolvedValue(comment);

      const result = await sweeper.sweep();

      expect(result).toBe(1);
      expect(probe.sweepStarted).toHaveBeenCalledWith(1);
      expect(onDetected).toHaveBeenCalledWith(
        {
          url: comment.url,
          repoFullName: item.repo_full_name,
          prNumber: item.pr_number,
          commentId: item.source_comment_id,
          createdAt: comment.gh_created_at.toISOString(),
          updatedAt: updatedAt.toISOString(),
          prTitle: item.pr_title,
          body,
          commentType: 'review_limited',
          detectedVia: 'stale_comment_sweep',
        },
        item.pull_request_id,
      );
      expect(probe.completed).toHaveBeenCalledWith(1, 1);
    });

    it('replays a stored review_skipped edit when the item has no resolved timestamp', async () => {
      const item = buildItem({ resolved_at: undefined });
      const comment = generateCoderabbitCommentHydrationData({
        comment_id: item.source_comment_id,
        pull_request_id: item.pull_request_id,
        comment_type: CodeRabbitCommentType.review_skipped,
      });
      queue.getResolvedStaleCommentQueue.mockResolvedValue([item]);
      coderabbitComments.findByCommentId.mockResolvedValue(comment);

      const result = await sweeper.sweep();

      expect(result).toBe(1);
      expect(onDetected).toHaveBeenCalledWith(
        {
          url: comment.url,
          repoFullName: item.repo_full_name,
          prNumber: item.pr_number,
          commentId: item.source_comment_id,
          createdAt: comment.gh_created_at.toISOString(),
          updatedAt: comment.gh_updated_at.toISOString(),
          prTitle: item.pr_title,
          body: comment.last_body,
          commentType: 'review_skipped',
          detectedVia: 'stale_comment_sweep',
        },
        item.pull_request_id,
      );
      expect(probe.completed).toHaveBeenCalledWith(1, 1);
    });

    it('records a failed item and continues with the remaining items', async () => {
      const error = new Error('database is locked');
      const failingItem = buildItem({});
      const succeedingItem = buildItem({});
      const failingComment = generateCoderabbitCommentHydrationData({
        comment_id: failingItem.source_comment_id,
        pull_request_id: failingItem.pull_request_id,
        comment_type: CodeRabbitCommentType.review_limited,
        gh_updated_at: new Date(failingItem.resolved_at!.getTime() + 1000),
      });
      const succeedingComment = generateCoderabbitCommentHydrationData({
        comment_id: succeedingItem.source_comment_id,
        pull_request_id: succeedingItem.pull_request_id,
        comment_type: CodeRabbitCommentType.review_limited,
        gh_updated_at: new Date(succeedingItem.resolved_at!.getTime() + 1000),
      });
      queue.getResolvedStaleCommentQueue.mockResolvedValue([failingItem, succeedingItem]);
      coderabbitComments.findByCommentId.mockResolvedValueOnce(failingComment).mockResolvedValueOnce(succeedingComment);
      onDetected.mockRejectedValueOnce(error).mockResolvedValueOnce(undefined);

      const result = await sweeper.sweep();

      expect(result).toBe(1);
      expect(probe.itemFailed).toHaveBeenCalledWith(failingItem.repo_full_name, failingItem.pr_number, failingItem.source_comment_id, error);
      expect(onDetected).toHaveBeenCalledTimes(2);
      expect(probe.completed).toHaveBeenCalledWith(2, 1);
    });
  });
});
