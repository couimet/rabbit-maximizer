import type { CoderabbitCommentRepository, QueueRepository } from './db/index.js';
import type { ProbeFactory } from './probes/index.js';
import type { DetectedComment, OnDetectedCallback } from './types/index.js';
import { CodeRabbitCommentType, CommentDetectionMethod } from './domain.js';
import { TYPES } from './server-domain.js';

import type { CoderabbitComment } from '@prisma/client';
import { inject, injectable } from 'inversify';

const REOPENABLE_COMMENT_TYPES: readonly CodeRabbitCommentType[] = [CodeRabbitCommentType.review_limited, CodeRabbitCommentType.review_skipped] as const;

/**
 * Re-evaluates resolved stale_comment items against their stored coderabbit_comment
 * row. A comment edit that arrived inside the resolved guard was latched as seen
 * without moving the item, so the startup sweep replays the stored edit through the
 * detection path.
 */
@injectable()
export class StaleCommentSweeper {
  /* c8 ignore start — decorator emit branches */
  constructor(
    @inject(TYPES.QueueRepository)
    private readonly queue: QueueRepository,
    @inject(TYPES.CoderabbitCommentRepository)
    private readonly coderabbitComments: CoderabbitCommentRepository,
    @inject(TYPES.OnDetectedCallback)
    private readonly onDetected: OnDetectedCallback,
    @inject(TYPES.ProbeFactory)
    private readonly probes: ProbeFactory,
  ) {}
  /* c8 ignore stop */

  async sweep(): Promise<number> {
    const items = await this.queue.getResolvedStaleCommentQueue();
    if (items.length === 0) {
      return 0;
    }

    const probe = this.probes.createStaleCommentSweeperProbe();
    probe.sweepStarted(items.length);

    let processed = 0;
    for (const item of items) {
      try {
        const comment = await this.coderabbitComments.findByCommentId(item.pull_request_id, item.source_comment_id);
        if (comment === undefined || comment.last_body === null || !this.isReopenableComment(comment, item.resolved_at)) {
          continue;
        }
        const detected: DetectedComment = {
          url: comment.url,
          repoFullName: item.repo_full_name,
          prNumber: item.pr_number,
          commentId: item.source_comment_id,
          createdAt: comment.gh_created_at.toISOString(),
          updatedAt: comment.gh_updated_at.toISOString(),
          prTitle: item.pr_title,
          body: comment.last_body,
          commentType: comment.comment_type as CodeRabbitCommentType,
          detectedVia: CommentDetectionMethod.StaleCommentSweep,
        };
        await this.onDetected(detected, item.pull_request_id);
        processed += 1;
      } catch (err: unknown) {
        probe.itemFailed(item.repo_full_name, item.pr_number, item.source_comment_id, err);
      }
    }

    probe.completed(items.length, processed);
    return processed;
  }

  private isReopenableComment(comment: CoderabbitComment, resolvedAt: Date | undefined): boolean {
    if (!REOPENABLE_COMMENT_TYPES.includes(comment.comment_type as CodeRabbitCommentType)) {
      return false;
    }
    return resolvedAt === undefined || comment.gh_updated_at > resolvedAt;
  }
}
