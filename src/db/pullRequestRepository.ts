import { CodeRabbitCommentType, PrState } from '../domain.js';
import { BasePrismaRepository } from '../external-deps/couimet/prisma-repo/index.js';
import { TYPES } from '../server-domain.js';
import type {
  IgnoreRuleTarget,
  PendingAcknowledgement,
  PullRequestColumnTypes,
  PullRequestHeadSha,
  StaleOpenPR,
  TrackedPrRow,
  UnreviewedHeadPR,
  UpsertPullRequestData,
} from '../types/index.js';
import { toSqlDateTime } from '../utils/index.js';

import type { Logger } from '@couimet/logger-contract';
import { Prisma, type PrismaClient } from '@prisma/client';
import { inject, injectable } from 'inversify';

/** Matches `@@map("pull_request")` in the Prisma schema. */
const PULL_REQUEST_TABLE = 'pull_request';

/** Matches `@@map("review_queue")` in the Prisma schema. */
const REVIEW_QUEUE_TABLE = 'review_queue';

/** Matches `@@map("pull_request_sha")` in the Prisma schema. */
const PULL_REQUEST_SHA_TABLE = 'pull_request_sha';

const FIND_PENDING_ACKNOWLEDGEMENTS_SQL = `
  SELECT id, repo_full_name, pr_number, last_review_requested_at
  FROM ${PULL_REQUEST_TABLE}
  WHERE pr_state = 'open'
    AND last_review_requested_at IS NOT NULL
    AND (last_coderabbit_acknowledged_at IS NULL OR last_coderabbit_acknowledged_at < last_review_requested_at)
  ORDER BY last_review_requested_at ASC
`;

/**
 * Candidates for stale-PR recovery: an open PR with a retrigger history, no active queue
 * item, and no review that covers its head. `julianday` reads the stored TEXT datetimes,
 * because a text compare against `datetime('now')` fails on the `T` separator and the
 * `+00:00` suffix that Prisma writes.
 */
const FIND_STALE_OPEN_PRS_SQL = `
  SELECT pr.id, pr.repo_full_name, pr.pr_number, pr.title, pr.author_login, pr.last_review_requested_at
  FROM ${PULL_REQUEST_TABLE} pr
  WHERE pr.pr_state = 'open'
    AND pr.permanent_refusal_at IS NULL
    AND pr.last_review_requested_at IS NOT NULL
    AND (pr.reviewed_head_sha IS NULL OR pr.reviewed_head_sha <> pr.head_sha)
    AND (pr.last_coderabbit_review_at IS NULL OR pr.last_coderabbit_review_at < pr.last_review_requested_at)
    AND NOT EXISTS (
      SELECT 1 FROM ${REVIEW_QUEUE_TABLE} rq
      WHERE rq.pull_request_id = pr.id
        AND rq.status IN ('pending', 'retriggered')
    )
    AND NOT EXISTS (
      SELECT 1 FROM ${REVIEW_QUEUE_TABLE} rq
      WHERE rq.pull_request_id = pr.id
        AND rq.status = 'resolved'
        AND julianday(rq.resolved_at) > julianday('now', '-5 minutes')
    )
`;

/**
 * Candidates for the head-drift sweep: an open PR whose head no recorded review covers,
 * pushed after the last review request, with no active queue item. The grace window
 * measures from the later of the commit time and the first observation of the sha, so
 * a re-push of an old commit still waits out the window. `?` is the grace bound in the
 * stored TEXT datetime form.
 */
const FIND_UNREVIEWED_HEAD_PRS_SQL = `
  SELECT pr.id, pr.repo_full_name, pr.pr_number, pr.title, pr.author_login, pr.head_sha, pr.reviewed_head_sha, pr.head_committed_at
  FROM ${PULL_REQUEST_TABLE} pr
  LEFT JOIN ${PULL_REQUEST_SHA_TABLE} ps
    ON ps.pull_request_id = pr.id
   AND ps.sha = pr.head_sha
  WHERE pr.pr_state = 'open'
    AND pr.permanent_refusal_at IS NULL
    AND pr.last_review_requested_at IS NOT NULL
    AND pr.head_sha IS NOT NULL
    AND pr.head_committed_at IS NOT NULL
    AND (pr.reviewed_head_sha IS NULL OR pr.reviewed_head_sha <> pr.head_sha)
    AND max(pr.head_committed_at, COALESCE(ps.first_observed_at, pr.head_committed_at)) > pr.last_review_requested_at
    AND max(pr.head_committed_at, COALESCE(ps.first_observed_at, pr.head_committed_at)) < ?
    AND NOT EXISTS (
      SELECT 1 FROM ${REVIEW_QUEUE_TABLE} rq
      WHERE rq.pull_request_id = pr.id
        AND rq.status IN ('pending', 'retriggered')
    )
  ORDER BY pr.head_committed_at ASC
`;

const FIND_TRACKED_PRS_SQL = `
  SELECT pr.id, pr.title, pr.repo_full_name, pr.pr_number, pr.author_login, pr.last_review_state, pr.last_coderabbit_review_at
  FROM ${PULL_REQUEST_TABLE} pr
  WHERE pr.pr_state = 'open'
    AND pr.last_coderabbit_acknowledged_at IS NULL
    AND NOT EXISTS (
      SELECT 1 FROM ${REVIEW_QUEUE_TABLE} rq
      WHERE rq.pull_request_id = pr.id
        AND rq.status IN ('pending', 'retriggered')
    )
  ORDER BY pr.last_coderabbit_review_at DESC NULLS LAST, pr.last_review_requested_at DESC NULLS LAST
`;

/** Wire format of FIND_TRACKED_PRS_SQL; kept private so the repository absorbs the driver's string dates. */
type TrackedPrRawRow = Omit<TrackedPrRow, 'last_coderabbit_review_at'> & { readonly last_coderabbit_review_at: string | null };

/** Wire format of FIND_UNREVIEWED_HEAD_PRS_SQL; the repository converts the driver's string date. */
type UnreviewedHeadRawRow = {
  readonly id: number;
  readonly repo_full_name: string;
  readonly pr_number: number;
  readonly title: string;
  readonly author_login: string;
  readonly head_sha: string;
  readonly reviewed_head_sha: string | null;
  readonly head_committed_at: string;
};

@injectable()
export class PullRequestRepository extends BasePrismaRepository {
  /* c8 ignore start — decorator emit branches */
  constructor(@inject(TYPES.PrismaClient) prisma: PrismaClient, @inject(TYPES.Logger) log: Logger) {
    super(prisma, Prisma.ModelName.PullRequest, log);
  }
  /* c8 ignore stop */

  // eslint-disable-next-line require-await
  async upsert(repoFullName: string, prNumber: number, data: UpsertPullRequestData, tx?: Prisma.TransactionClient): Promise<{ id: number; created: boolean }> {
    return this.enforceTx(tx, async (db) => {
      const existing = await db.pullRequest.findUnique({
        where: { repo_full_name_pr_number: { repo_full_name: repoFullName, pr_number: prNumber } },
        select: { id: true },
      });

      if (existing) {
        const updateData: Record<string, unknown> = {};
        if (data.prTitle !== undefined) {
          updateData.title = data.prTitle;
        }
        if (data.prState !== undefined) {
          updateData.pr_state = data.prState;
        }
        if (data.authorLogin !== undefined) {
          updateData.author_login = data.authorLogin;
        }
        if (data.mergedAt !== undefined) {
          updateData.merged_at = data.mergedAt;
        }
        if (data.closedAt !== undefined) {
          updateData.closed_at = data.closedAt;
        }
        if (data.headSha !== undefined) {
          updateData.head_sha = data.headSha;
        }
        if (data.headCommittedAt !== undefined) {
          updateData.head_committed_at = data.headCommittedAt;
        }
        if (Object.keys(updateData).length > 0) {
          await this.withPrismaErrorHandling(() => db.pullRequest.update({ where: { id: existing.id }, data: updateData }), 'PullRequestRepository.upsert');
        }
        await this.recordShaObservation(db, existing.id, data);
        this.log.debug({ fn: 'PullRequestRepository.upsert', repoFullName, prNumber, id: existing.id }, 'PullRequest already exists');
        return { id: existing.id, created: false };
      }

      const row = await db.pullRequest.create({
        data: {
          repo_full_name: repoFullName,
          pr_number: prNumber,
          title: data.prTitle ?? '<unknown>',
          author_login: data.authorLogin ?? '<unknown>',
          pr_state: data.prState,
          merged_at: data.mergedAt ?? null,
          closed_at: data.closedAt ?? null,
          head_sha: data.headSha ?? null,
          head_committed_at: data.headCommittedAt ?? null,
          first_seen_at: new Date(),
        },
      });
      await this.recordShaObservation(db, row.id, data);
      this.log.debug({ fn: 'PullRequestRepository.upsert', repoFullName, prNumber, id: row.id }, 'Created PullRequest');
      return { id: row.id, created: true };
    });
  }

  // eslint-disable-next-line require-await
  async findByRepoAndPr(repoFullName: string, prNumber: number, tx: Prisma.TransactionClient | undefined): Promise<PullRequestHeadSha | null> {
    return this.enforceTx(tx, (db) =>
      db.pullRequest.findUnique({
        where: { repo_full_name_pr_number: { repo_full_name: repoFullName, pr_number: prNumber } },
        select: { id: true, head_sha: true },
      }),
    );
  }

  /**
   * The head commit when the last recorded review covers it, `null` otherwise. A caller
   * uses this to skip work that a review already completed for the current head.
   */
  async findReviewedHeadSha(id: number, tx: Prisma.TransactionClient | undefined): Promise<string | null> {
    return await this.enforceTx(tx, async (db) => {
      const row = await db.pullRequest.findUnique({ where: { id }, select: { head_sha: true, reviewed_head_sha: true } });
      return row !== null && row.head_sha !== null && row.reviewed_head_sha === row.head_sha ? row.head_sha : null;
    });
  }

  private async recordShaObservation(db: Prisma.TransactionClient, pullRequestId: number, data: UpsertPullRequestData): Promise<void> {
    if (data.headSha === undefined) {
      return;
    }
    await this.withPrismaErrorHandling(
      () =>
        db.pullRequestSha.upsert({
          where: { pull_request_id_sha: { pull_request_id: pullRequestId, sha: data.headSha! } },
          update: { last_observed_at: new Date() },
          create: { pull_request_id: pullRequestId, sha: data.headSha! },
        }),
      'PullRequestRepository.recordShaObservation',
    );
  }

  async updateTitle(id: number, title: string, tx: Prisma.TransactionClient): Promise<void> {
    await this.withPrismaErrorHandling(() => this.client(tx).pullRequest.update({ where: { id }, data: { title } }), 'PullRequestRepository.updateTitle');
    this.log.debug({ fn: 'PullRequestRepository.updateTitle', id }, 'Updated PullRequest title');
  }

  async incrementRetriggerCount(id: number, tx: Prisma.TransactionClient): Promise<void> {
    await this.withPrismaErrorHandling(
      () =>
        this.client(tx).pullRequest.update({
          where: { id },
          data: {
            retrigger_count: { increment: 1 },
            last_review_requested_at: new Date(),
          },
        }),
      'PullRequestRepository.incrementRetriggerCount',
    );
    this.log.debug({ fn: 'PullRequestRepository.incrementRetriggerCount', id }, 'Incremented retrigger count on PullRequest');
  }

  // Holds the PR out of the stale-PR recovery query until an operator re-queues it.
  async setPermanentRefusalAt(id: number, tx: Prisma.TransactionClient): Promise<void> {
    await this.withPrismaErrorHandling(
      () => this.client(tx).pullRequest.update({ where: { id }, data: { permanent_refusal_at: new Date() } }),
      'PullRequestRepository.setPermanentRefusalAt',
    );
    this.log.debug({ fn: 'PullRequestRepository.setPermanentRefusalAt', id }, 'Recorded permanent CodeRabbit refusal on PullRequest');
  }

  // The mark clears only through the operator re-queue, so the detection funnel
  // consults it before it enqueues or reopens any item for this PR.
  async isPermanentlyRefused(id: number, tx: Prisma.TransactionClient): Promise<boolean> {
    const row = await this.client(tx).pullRequest.findUnique({ where: { id }, select: { permanent_refusal_at: true } });
    return row?.permanent_refusal_at != null;
  }

  // Lets the PR back into the stale-PR recovery query after an operator re-queues it.
  async clearPermanentRefusalAt(id: number, tx: Prisma.TransactionClient): Promise<void> {
    await this.withPrismaErrorHandling(
      () => this.client(tx).pullRequest.update({ where: { id }, data: { permanent_refusal_at: null } }),
      'PullRequestRepository.clearPermanentRefusalAt',
    );
    this.log.debug({ fn: 'PullRequestRepository.clearPermanentRefusalAt', id }, 'Cleared permanent CodeRabbit refusal on PullRequest');
  }

  async recordReview(
    id: number,
    reviewUrl: string,
    reviewState: CodeRabbitCommentType,
    reviewedHeadSha: string | undefined,
    tx: Prisma.TransactionClient,
  ): Promise<void> {
    const db = this.client(tx);
    const existing = await db.pullRequest.findUnique({ where: { id }, select: { head_sha: true } });
    await this.withPrismaErrorHandling(
      () =>
        db.pullRequest.update({
          where: { id },
          data: {
            review_count: { increment: 1 },
            last_coderabbit_review_at: new Date(),
            last_review_url: reviewUrl,
            last_review_state: reviewState,
            reviewed_head_sha: reviewedHeadSha ?? existing?.head_sha ?? null,
          },
        }),
      'PullRequestRepository.recordReview',
    );
    this.log.debug({ fn: 'PullRequestRepository.recordReview', id }, 'Recorded review on PullRequest');
  }

  async recordWalkthroughReview(id: number, reviewedAt: Date): Promise<void> {
    const db = this.client();
    await this.withPrismaErrorHandling(
      () =>
        db.pullRequest.update({
          where: { id },
          data: { last_coderabbit_review_at: reviewedAt },
        }),
      'PullRequestRepository.recordWalkthroughReview',
    );
    this.log.debug({ fn: 'PullRequestRepository.recordWalkthroughReview', id }, 'Recorded walkthrough review on PullRequest');
  }

  async findPendingAcknowledgements(tx: Prisma.TransactionClient | undefined): Promise<PendingAcknowledgement[]> {
    const db = this.client(tx);
    const rows =
      await db.$queryRawUnsafe<Array<{ id: number; repo_full_name: string; pr_number: number; last_review_requested_at: Date }>>(
        FIND_PENDING_ACKNOWLEDGEMENTS_SQL,
      );
    return rows.map((row) => ({
      id: row.id,
      repo_full_name: row.repo_full_name,
      pr_number: row.pr_number,
      last_review_requested_at: new Date(row.last_review_requested_at),
    }));
  }

  async findStaleOpenPRs(): Promise<StaleOpenPR[]> {
    const db = this.client();
    const rows =
      await db.$queryRawUnsafe<
        Array<{ id: number; repo_full_name: string; pr_number: number; title: string; author_login: string; last_review_requested_at: string }>
      >(FIND_STALE_OPEN_PRS_SQL);
    this.log.debug({ fn: 'PullRequestRepository.findStaleOpenPRs', count: rows.length }, 'Found stale open PRs');
    return rows.map((row) => ({
      id: row.id,
      repoFullName: row.repo_full_name,
      prNumber: row.pr_number,
      title: row.title,
      authorLogin: row.author_login,
      lastReviewRequestedAt: new Date(row.last_review_requested_at),
    }));
  }

  async findUnreviewedHeadPRs(graceBound: Date): Promise<UnreviewedHeadPR[]> {
    const db = this.client();
    const rows = await db.$queryRawUnsafe<UnreviewedHeadRawRow[]>(FIND_UNREVIEWED_HEAD_PRS_SQL, toSqlDateTime(graceBound));
    this.log.debug({ fn: 'PullRequestRepository.findUnreviewedHeadPRs', count: rows.length }, 'Found pull requests with an unreviewed head');
    return rows.map((row) => ({
      id: row.id,
      repoFullName: row.repo_full_name,
      prNumber: row.pr_number,
      title: row.title,
      authorLogin: row.author_login,
      headSha: row.head_sha,
      headCommittedAt: new Date(row.head_committed_at),
      reviewedHeadSha: row.reviewed_head_sha,
    }));
  }

  async findIgnoreRuleTarget(id: number): Promise<IgnoreRuleTarget | null> {
    const db = this.client();
    const row = await db.pullRequest.findUnique({ where: { id }, select: { author_login: true, title: true } });
    return row === null ? null : { authorLogin: row.author_login, title: row.title };
  }

  async findTrackedPRs(): Promise<TrackedPrRow[]> {
    const db = this.client();
    const rows = await db.$queryRawUnsafe<TrackedPrRawRow[]>(FIND_TRACKED_PRS_SQL);
    this.log.debug({ fn: 'PullRequestRepository.findTrackedPRs', count: rows.length }, 'Found tracked open PRs');
    return rows.map(({ last_coderabbit_review_at, ...rest }) => ({
      ...rest,
      last_coderabbit_review_at: last_coderabbit_review_at === null ? null : new Date(last_coderabbit_review_at),
    }));
  }

  async recordAcknowledgement(id: number, tx?: Prisma.TransactionClient): Promise<void> {
    await this.enforceTx(tx, async (db) => {
      await this.withPrismaErrorHandling(
        () => db.pullRequest.update({ where: { id }, data: { last_coderabbit_acknowledged_at: new Date() } }),
        'PullRequestRepository.recordAcknowledgement',
      );
      this.log.debug({ fn: 'PullRequestRepository.recordAcknowledgement', id }, 'Recorded CodeRabbit acknowledgement on PullRequest');
    });
  }

  // eslint-disable-next-line require-await
  async findByPrState(prState: PrState, tx?: Prisma.TransactionClient): Promise<Array<{ id: number; repo_full_name: string; pr_number: number }>> {
    return this.enforceTx(tx, (db) =>
      db.pullRequest.findMany({
        where: { pr_state: prState },
        select: { id: true, repo_full_name: true, pr_number: true },
      }),
    );
  }

  async getColumnMaps<C extends keyof PullRequestColumnTypes>(
    ids: number[],
    columns: readonly C[],
    tx?: Prisma.TransactionClient,
  ): Promise<{ [K in C]: Map<number, PullRequestColumnTypes[K]> }> {
    if (columns.length === 0) {
      return {} as { [K in C]: Map<number, PullRequestColumnTypes[K]> };
    }

    if (ids.length === 0) {
      const result = {} as { [K in C]: Map<number, PullRequestColumnTypes[K]> };
      for (const col of columns) {
        (result as Record<string, unknown>)[col as string] = new Map();
      }
      return result;
    }

    const select = { id: true } as Record<string, boolean>;
    for (const col of columns) {
      select[col as string] = true;
    }

    const rows = await this.enforceTx(tx, (db) => db.pullRequest.findMany({ where: { id: { in: ids } }, select }));

    const result = {} as { [K in C]: Map<number, PullRequestColumnTypes[K]> };
    for (const col of columns) {
      (result as Record<string, unknown>)[col as string] = new Map();
    }
    for (const row of rows) {
      for (const col of columns) {
        (result as Record<string, Map<number, unknown>>)[col as string].set(
          (row as Record<string, unknown>).id as number,
          (row as Record<string, unknown>)[col as string],
        );
      }
    }
    return result;
  }

  async recordReviewLimitDetection(id: number, reviewLimitAt: Date, tx: Prisma.TransactionClient): Promise<void> {
    await this.enforceTx(tx, async (db) => {
      const existing = await db.pullRequest.findUnique({
        where: { id },
        select: { first_review_limit_at: true },
      });
      const updateData: Record<string, unknown> = { last_review_limit_at: reviewLimitAt };
      if (existing && existing.first_review_limit_at === null) {
        updateData.first_review_limit_at = reviewLimitAt;
      }
      await this.withPrismaErrorHandling(() => db.pullRequest.update({ where: { id }, data: updateData }), 'PullRequestRepository.recordReviewLimitDetection');
    });
    this.log.debug({ fn: 'PullRequestRepository.recordReviewLimitDetection', id }, 'Recorded review limit detection on PullRequest');
  }
}
