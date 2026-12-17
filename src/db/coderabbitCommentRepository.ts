import { CodeRabbitCommentType } from '../domain.js';
import { BasePrismaRepository, PrismaUniqueConstraintViolationError } from '../external-deps/couimet/prisma-repo/index.js';
import { TYPES } from '../server-domain.js';

import type { Logger } from '@couimet/logger-contract';
import { type CoderabbitComment, Prisma, type PrismaClient } from '@prisma/client';
import { inject, injectable } from 'inversify';

const COMPLETED_REVIEW_TYPES: readonly CodeRabbitCommentType[] = [CodeRabbitCommentType.review_approved, CodeRabbitCommentType.review_changes_suggested];

export interface UpsertCommentData {
  readonly comment_id: number;
  readonly pull_request_id: number;
  readonly url: string;
  readonly comment_type: CodeRabbitCommentType;
  readonly body: string | null;
  readonly matched_phrase: string | undefined;
  readonly matched_offset: number | undefined;
  readonly gh_created_at: Date;
  readonly gh_updated_at: Date;
  readonly coderabbit_run_id: string | null;
}

@injectable()
export class CoderabbitCommentRepository extends BasePrismaRepository {
  /* c8 ignore start — decorator emit branches */
  constructor(@inject(TYPES.PrismaClient) prisma: PrismaClient, @inject(TYPES.Logger) log: Logger) {
    super(prisma, Prisma.ModelName.CoderabbitComment, log, { softDelete: true });
  }
  /* c8 ignore stop */

  // eslint-disable-next-line require-await
  async upsert(data: UpsertCommentData, tx?: Prisma.TransactionClient): Promise<CoderabbitComment> {
    return this.enforceTx(tx, async (db) => {
      const now = new Date();

      const existing = await db.coderabbitComment.findFirst({
        where: { comment_id: data.comment_id },
        select: { id: true },
      });

      if (existing) {
        await this.withPrismaErrorHandling(
          () =>
            db.coderabbitComment.updateMany({
              where: { id: existing.id, gh_updated_at: { lte: data.gh_updated_at } },
              data: {
                url: data.url,
                comment_type: data.comment_type,
                last_body: data.body,
                last_matched_phrase: data.matched_phrase ?? null,
                last_matched_offset: data.matched_offset ?? null,
                coderabbit_run_id: data.coderabbit_run_id,
                gh_updated_at: data.gh_updated_at,
                last_seen_at: now,
              },
            }),
          'CoderabbitCommentRepository.upsert',
        );
        // updateMany returns only a count; re-read the row so a newer stored revision is returned when the stale delivery is rejected
        const updated = await db.coderabbitComment.findFirst({ where: { id: existing.id } });
        this.log.debug({ fn: 'CoderabbitCommentRepository.upsert', commentId: data.comment_id, id: updated!.id }, 'Updated CoderabbitComment');
        return updated!;
      }

      try {
        const created = await this.withPrismaErrorHandling(
          () =>
            db.coderabbitComment.create({
              data: {
                comment_id: data.comment_id,
                pull_request_id: data.pull_request_id,
                url: data.url,
                comment_type: data.comment_type,
                last_body: data.body,
                last_matched_phrase: data.matched_phrase ?? null,
                last_matched_offset: data.matched_offset ?? null,
                coderabbit_run_id: data.coderabbit_run_id,
                gh_created_at: data.gh_created_at,
                gh_updated_at: data.gh_updated_at,
                first_seen_at: now,
                last_seen_at: now,
                ...this.softDelete!.activeMarker,
              },
            }),
          'CoderabbitCommentRepository.upsert',
        );
        this.log.debug({ fn: 'CoderabbitCommentRepository.upsert', commentId: data.comment_id, id: created.id }, 'Created CoderabbitComment');
        return created;
      } catch (err) {
        if (err instanceof PrismaUniqueConstraintViolationError) {
          // Race: another request created this comment_id concurrently
          const winner = await db.coderabbitComment.findFirst({
            where: { comment_id: data.comment_id },
            select: { id: true },
          });
          if (winner) {
            await this.withPrismaErrorHandling(
              () =>
                db.coderabbitComment.updateMany({
                  where: { id: winner.id, gh_updated_at: { lte: data.gh_updated_at } },
                  data: {
                    url: data.url,
                    comment_type: data.comment_type,
                    last_body: data.body,
                    last_matched_phrase: data.matched_phrase ?? null,
                    last_matched_offset: data.matched_offset ?? null,
                    coderabbit_run_id: data.coderabbit_run_id,
                    gh_updated_at: data.gh_updated_at,
                    last_seen_at: now,
                  },
                }),
              'CoderabbitCommentRepository.upsert',
            );
            const updated = await db.coderabbitComment.findFirst({ where: { id: winner.id } });
            this.log.debug(
              { fn: 'CoderabbitCommentRepository.upsert', commentId: data.comment_id, id: updated!.id },
              'Updated CoderabbitComment (race recovery)',
            );
            return updated!;
          }
        }
        throw err;
      }
    });
  }

  // eslint-disable-next-line require-await
  async deactivate(commentId: number, tx?: Prisma.TransactionClient): Promise<void> {
    return this.softDeleteRow({ comment_id: commentId }, tx);
  }

  // eslint-disable-next-line require-await
  async findByPr(pullRequestId: number, tx?: Prisma.TransactionClient): Promise<CoderabbitComment[]> {
    return this.enforceTx(tx, async (db) => {
      const rows = await db.coderabbitComment.findMany({
        where: { pull_request_id: pullRequestId },
        orderBy: { gh_created_at: 'desc' },
      });
      return rows;
    });
  }

  // eslint-disable-next-line require-await
  async findByCommentId(pullRequestId: number, commentId: number, tx?: Prisma.TransactionClient): Promise<CoderabbitComment | undefined> {
    return this.enforceTx(tx, async (db) => {
      const row = await db.coderabbitComment.findFirst({
        where: { pull_request_id: pullRequestId, comment_id: commentId },
      });
      return row ?? undefined;
    });
  }

  // eslint-disable-next-line require-await
  async findByType(pullRequestId: number, commentType: CodeRabbitCommentType, tx?: Prisma.TransactionClient): Promise<CoderabbitComment | undefined> {
    return this.enforceTx(tx, async (db) => {
      const row = await db.coderabbitComment.findFirst({
        where: { pull_request_id: pullRequestId, comment_type: commentType },
        orderBy: { gh_created_at: 'desc' },
      });
      return row ?? undefined;
    });
  }

  // eslint-disable-next-line require-await
  async findCompletedReview(pullRequestId: number, tx?: Prisma.TransactionClient): Promise<CoderabbitComment | undefined> {
    return this.enforceTx(tx, async (db) => {
      const row = await db.coderabbitComment.findFirst({
        where: {
          pull_request_id: pullRequestId,
          comment_type: { in: [...COMPLETED_REVIEW_TYPES] },
        },
        orderBy: { gh_created_at: 'desc' },
      });
      return row ?? undefined;
    });
  }

  // eslint-disable-next-line require-await
  async findTypesByCommentIds(commentIds: number[], tx?: Prisma.TransactionClient): Promise<Map<number, CodeRabbitCommentType>> {
    if (commentIds.length === 0) {
      return new Map();
    }
    return this.enforceTx(tx, async (db) => {
      const rows = await db.coderabbitComment.findMany({
        where: { comment_id: { in: commentIds } },
        select: { comment_id: true, comment_type: true },
      });
      return new Map(rows.map((row) => [row.comment_id, row.comment_type as CodeRabbitCommentType]));
    });
  }
}
