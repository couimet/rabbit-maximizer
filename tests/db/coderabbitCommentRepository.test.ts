import { CoderabbitCommentRepository } from '../../src/db/index.js';
import { CodeRabbitCommentType } from '../../src/domain.js';
import { PrismaUniqueConstraintViolationError } from '../../src/external-deps/couimet/prisma-repo/index.js';
import { createMockPrismaClient, generateCoderabbitCommentCreationData, generateCoderabbitCommentHydrationData } from '../helpers/index.js';

import { getRandomEnumValue, getUniqueDate, getUniqueInt, getUniqueString, getUuid } from '@couimet/dynamic-testing';
import { createMockLogger } from '@couimet/logger-contract-testing';
import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { Prisma } from '@prisma/client';

describe('CoderabbitCommentRepository', () => {
  let frozenNow: Date;
  let logger: ReturnType<typeof createMockLogger>;

  beforeEach(() => {
    frozenNow = getUniqueDate();
    logger = createMockLogger();
    jest.useFakeTimers();
    jest.setSystemTime(frozenNow);
  });

  describe('upsert', () => {
    it('creates a new coderabbit_comment row when none exists', async () => {
      const data = generateCoderabbitCommentCreationData({ coderabbit_run_id: getUuid() });
      const created = generateCoderabbitCommentHydrationData();
      const { prisma, coderabbitComment } = createMockPrismaClient({
        coderabbitComment: { findFirst: jest.fn<any>().mockResolvedValue(null), create: jest.fn<any>().mockResolvedValue(created) },
      });
      const sut = new CoderabbitCommentRepository(prisma, logger);

      const result = await sut.upsert(data);

      expect(coderabbitComment.create).toHaveBeenCalledWith({
        data: {
          comment_id: data.comment_id,
          pull_request_id: data.pull_request_id,
          url: data.url,
          comment_type: data.comment_type,
          last_body: data.body,
          last_matched_phrase: data.matched_phrase,
          last_matched_offset: data.matched_offset,
          coderabbit_run_id: data.coderabbit_run_id,
          gh_created_at: data.gh_created_at,
          gh_updated_at: data.gh_updated_at,
          first_seen_at: frozenNow,
          last_seen_at: frozenNow,
          is_not_deleted: true,
        },
      });
      expect(result.id).toBe(created.id);
      expect(logger.debug).toHaveBeenCalledWith(
        { fn: 'CoderabbitCommentRepository.upsert', commentId: data.comment_id, id: created.id },
        'Created CoderabbitComment',
      );
    });

    it('creates the row with null matched columns when the data carries no phrase', async () => {
      const data = generateCoderabbitCommentCreationData({ matched_phrase: undefined, matched_offset: undefined });
      const created = generateCoderabbitCommentHydrationData();
      const { prisma, coderabbitComment } = createMockPrismaClient({
        coderabbitComment: { findFirst: jest.fn<any>().mockResolvedValue(null), create: jest.fn<any>().mockResolvedValue(created) },
      });
      const sut = new CoderabbitCommentRepository(prisma, logger);

      await sut.upsert(data);

      expect(coderabbitComment.create).toHaveBeenCalledWith({
        data: {
          comment_id: data.comment_id,
          pull_request_id: data.pull_request_id,
          url: data.url,
          comment_type: data.comment_type,
          last_body: data.body,
          last_matched_phrase: null,
          last_matched_offset: null,
          coderabbit_run_id: data.coderabbit_run_id,
          gh_created_at: data.gh_created_at,
          gh_updated_at: data.gh_updated_at,
          first_seen_at: frozenNow,
          last_seen_at: frozenNow,
          is_not_deleted: true,
        },
      });
    });

    it('updates an existing active row when matched on comment_id', async () => {
      const data = generateCoderabbitCommentCreationData();
      const existing = generateCoderabbitCommentHydrationData({ comment_id: data.comment_id });
      const updated = { ...existing, url: data.url };
      const { prisma, coderabbitComment } = createMockPrismaClient({
        coderabbitComment: {
          findFirst: jest.fn<any>().mockResolvedValueOnce(existing).mockResolvedValue(updated),
          updateMany: jest.fn<any>().mockResolvedValue({ count: 1 }),
        },
      });
      const sut = new CoderabbitCommentRepository(prisma, logger);

      const result = await sut.upsert(data);

      expect(coderabbitComment.updateMany).toHaveBeenCalledWith({
        where: { id: existing.id, gh_updated_at: { lte: data.gh_updated_at } },
        data: {
          url: data.url,
          comment_type: data.comment_type,
          last_body: data.body,
          last_matched_phrase: data.matched_phrase,
          last_matched_offset: data.matched_offset,
          coderabbit_run_id: data.coderabbit_run_id,
          gh_updated_at: data.gh_updated_at,
          last_seen_at: frozenNow,
        },
      });
      expect(result).toStrictEqual(updated);
      expect(logger.debug).toHaveBeenCalledWith(
        { fn: 'CoderabbitCommentRepository.upsert', commentId: data.comment_id, id: existing.id },
        'Updated CoderabbitComment',
      );
    });

    it('preserves the newer run ID and gh_updated_at when an older revision arrives after a newer one', async () => {
      const data = generateCoderabbitCommentCreationData();
      const existing = generateCoderabbitCommentHydrationData({ comment_id: data.comment_id });
      const newer = { ...existing, coderabbit_run_id: getUuid(), gh_updated_at: getUniqueDate() };
      const { prisma, coderabbitComment } = createMockPrismaClient({
        coderabbitComment: {
          findFirst: jest.fn<any>().mockResolvedValueOnce(existing).mockResolvedValue(newer),
          updateMany: jest.fn<any>().mockResolvedValue({ count: 0 }),
        },
      });
      const sut = new CoderabbitCommentRepository(prisma, logger);

      const result = await sut.upsert(data);

      expect(coderabbitComment.updateMany).toHaveBeenCalledWith({
        where: { id: existing.id, gh_updated_at: { lte: data.gh_updated_at } },
        data: {
          url: data.url,
          comment_type: data.comment_type,
          last_body: data.body,
          last_matched_phrase: data.matched_phrase,
          last_matched_offset: data.matched_offset,
          coderabbit_run_id: data.coderabbit_run_id,
          gh_updated_at: data.gh_updated_at,
          last_seen_at: frozenNow,
        },
      });
      expect(result).toStrictEqual(newer);
      expect(result.coderabbit_run_id).toBe(newer.coderabbit_run_id);
      expect(result.gh_updated_at).toBe(newer.gh_updated_at);
      expect(logger.debug).toHaveBeenCalledWith(
        { fn: 'CoderabbitCommentRepository.upsert', commentId: data.comment_id, id: existing.id },
        'Updated CoderabbitComment',
      );
    });

    it('preserves empty string as empty string', async () => {
      const data = generateCoderabbitCommentCreationData({ body: '' });
      const createdRow = generateCoderabbitCommentHydrationData();
      const { prisma, coderabbitComment } = createMockPrismaClient({
        coderabbitComment: { findFirst: jest.fn<any>().mockResolvedValue(null), create: jest.fn<any>().mockResolvedValue(createdRow) },
      });
      const sut = new CoderabbitCommentRepository(prisma, logger);

      await sut.upsert(data);

      expect(coderabbitComment.create).toHaveBeenCalledWith({
        data: {
          comment_id: data.comment_id,
          pull_request_id: data.pull_request_id,
          url: data.url,
          comment_type: data.comment_type,
          last_body: '',
          last_matched_phrase: data.matched_phrase,
          last_matched_offset: data.matched_offset,
          coderabbit_run_id: data.coderabbit_run_id,
          gh_created_at: data.gh_created_at,
          gh_updated_at: data.gh_updated_at,
          first_seen_at: frozenNow,
          last_seen_at: frozenNow,
          is_not_deleted: true,
        },
      });
      expect(logger.debug).toHaveBeenCalledWith(
        { fn: 'CoderabbitCommentRepository.upsert', commentId: data.comment_id, id: createdRow.id },
        'Created CoderabbitComment',
      );
    });

    it('sets last_body to null when body is null', async () => {
      const data = generateCoderabbitCommentCreationData({ body: null });
      const createdRow = generateCoderabbitCommentHydrationData();
      const { prisma, coderabbitComment } = createMockPrismaClient({
        coderabbitComment: { findFirst: jest.fn<any>().mockResolvedValue(null), create: jest.fn<any>().mockResolvedValue(createdRow) },
      });
      const sut = new CoderabbitCommentRepository(prisma, logger);

      await sut.upsert(data);

      expect(coderabbitComment.create).toHaveBeenCalledWith({
        data: {
          comment_id: data.comment_id,
          pull_request_id: data.pull_request_id,
          url: data.url,
          comment_type: data.comment_type,
          last_body: null,
          last_matched_phrase: data.matched_phrase,
          last_matched_offset: data.matched_offset,
          coderabbit_run_id: data.coderabbit_run_id,
          gh_created_at: data.gh_created_at,
          gh_updated_at: data.gh_updated_at,
          first_seen_at: frozenNow,
          last_seen_at: frozenNow,
          is_not_deleted: true,
        },
      });
      expect(logger.debug).toHaveBeenCalledWith(
        { fn: 'CoderabbitCommentRepository.upsert', commentId: data.comment_id, id: createdRow.id },
        'Created CoderabbitComment',
      );
    });

    it('stores the whole body with no length limit', async () => {
      const bodyLength = 2048;
      const longBody = getUniqueString({ maxLength: bodyLength });
      const data = generateCoderabbitCommentCreationData({ body: longBody });
      const created = generateCoderabbitCommentHydrationData();
      const { prisma, coderabbitComment } = createMockPrismaClient({
        coderabbitComment: { findFirst: jest.fn<any>().mockResolvedValue(null), create: jest.fn<any>().mockResolvedValue(created) },
      });
      const sut = new CoderabbitCommentRepository(prisma, logger);

      await sut.upsert(data);

      expect(coderabbitComment.create).toHaveBeenCalledWith({
        data: {
          comment_id: data.comment_id,
          pull_request_id: data.pull_request_id,
          url: data.url,
          comment_type: data.comment_type,
          last_body: longBody,
          last_matched_phrase: data.matched_phrase,
          last_matched_offset: data.matched_offset,
          coderabbit_run_id: data.coderabbit_run_id,
          gh_created_at: data.gh_created_at,
          gh_updated_at: data.gh_updated_at,
          first_seen_at: frozenNow,
          last_seen_at: frozenNow,
          is_not_deleted: true,
        },
      });
    });

    it('clears the matched pair when the classification carries no phrase', async () => {
      const data = generateCoderabbitCommentCreationData({ matched_phrase: undefined, matched_offset: undefined });
      const existing = generateCoderabbitCommentHydrationData({ comment_id: data.comment_id });
      const updated = { ...existing, url: data.url };
      const { prisma, coderabbitComment } = createMockPrismaClient({
        coderabbitComment: {
          findFirst: jest.fn<any>().mockResolvedValueOnce(existing).mockResolvedValue(updated),
          updateMany: jest.fn<any>().mockResolvedValue({ count: 1 }),
        },
      });
      const sut = new CoderabbitCommentRepository(prisma, logger);

      await sut.upsert(data);

      expect(coderabbitComment.updateMany).toHaveBeenCalledWith({
        where: { id: existing.id, gh_updated_at: { lte: data.gh_updated_at } },
        data: {
          url: data.url,
          comment_type: data.comment_type,
          last_body: data.body,
          last_matched_phrase: null,
          last_matched_offset: null,
          coderabbit_run_id: data.coderabbit_run_id,
          gh_updated_at: data.gh_updated_at,
          last_seen_at: frozenNow,
        },
      });
    });

    it('wraps P2025 errors in PrismaRecordNotFoundError on updateMany', async () => {
      const data = generateCoderabbitCommentCreationData();
      const existing = generateCoderabbitCommentHydrationData({ comment_id: data.comment_id });
      const p2025 = new Prisma.PrismaClientKnownRequestError('Record not found', { code: 'P2025', clientVersion: '7.8.0' });
      const { prisma } = createMockPrismaClient({
        coderabbitComment: { findFirst: jest.fn<any>().mockResolvedValue(existing), updateMany: jest.fn<any>().mockRejectedValue(p2025) },
      });
      const sut = new CoderabbitCommentRepository(prisma, logger);

      await expect(sut.upsert(data)).rejects.toBeDetailedError('PRISMA_RECORD_NOT_FOUND_P2025', {
        message: "Record not found in table 'CoderabbitComment'",
        functionName: 'CoderabbitCommentRepository.upsert',
        details: { tableName: 'CoderabbitComment' },
        cause: p2025,
      });
      expect(logger.debug).toHaveBeenCalledWith(
        { fn: 'CoderabbitCommentRepository.upsert', modelName: 'CoderabbitComment', prismaCode: 'P2025' },
        'Prisma record not found, throwing typed error',
      );
    });

    it('recovers from concurrent create by updating the winning row', async () => {
      const data = generateCoderabbitCommentCreationData();
      const p2002 = new PrismaUniqueConstraintViolationError({ tableName: 'CoderabbitComment' });
      const winningRow = generateCoderabbitCommentHydrationData({ comment_id: data.comment_id, id: getUniqueInt() });
      const updated = { ...winningRow, url: data.url };
      const { prisma, coderabbitComment } = createMockPrismaClient({
        coderabbitComment: {
          findFirst: jest.fn<any>().mockResolvedValueOnce(null).mockResolvedValueOnce(winningRow).mockResolvedValue(updated),
          create: jest.fn<any>().mockRejectedValue(p2002),
          updateMany: jest.fn<any>().mockResolvedValue({ count: 1 }),
        },
      });
      const sut = new CoderabbitCommentRepository(prisma, logger);

      const result = await sut.upsert(data);

      expect(coderabbitComment.updateMany).toHaveBeenCalledWith({
        where: { id: winningRow.id, gh_updated_at: { lte: data.gh_updated_at } },
        data: {
          url: data.url,
          comment_type: data.comment_type,
          last_body: data.body,
          last_matched_phrase: data.matched_phrase,
          last_matched_offset: data.matched_offset,
          coderabbit_run_id: data.coderabbit_run_id,
          gh_updated_at: data.gh_updated_at,
          last_seen_at: frozenNow,
        },
      });
      expect(result).toStrictEqual(updated);
      expect(logger.debug).toHaveBeenCalledWith(
        { fn: 'CoderabbitCommentRepository.upsert', commentId: data.comment_id, id: winningRow.id },
        'Updated CoderabbitComment (race recovery)',
      );
    });

    it('clears the matched pair on race recovery when the data carries no phrase', async () => {
      const data = generateCoderabbitCommentCreationData({ matched_phrase: undefined, matched_offset: undefined });
      const p2002 = new PrismaUniqueConstraintViolationError({ tableName: 'CoderabbitComment' });
      const winningRow = generateCoderabbitCommentHydrationData({ comment_id: data.comment_id, id: getUniqueInt() });
      const updated = { ...winningRow, url: data.url };
      const { prisma, coderabbitComment } = createMockPrismaClient({
        coderabbitComment: {
          findFirst: jest.fn<any>().mockResolvedValueOnce(null).mockResolvedValueOnce(winningRow).mockResolvedValue(updated),
          create: jest.fn<any>().mockRejectedValue(p2002),
          updateMany: jest.fn<any>().mockResolvedValue({ count: 1 }),
        },
      });
      const sut = new CoderabbitCommentRepository(prisma, logger);

      await sut.upsert(data);

      expect(coderabbitComment.updateMany).toHaveBeenCalledWith({
        where: { id: winningRow.id, gh_updated_at: { lte: data.gh_updated_at } },
        data: {
          url: data.url,
          comment_type: data.comment_type,
          last_body: data.body,
          last_matched_phrase: null,
          last_matched_offset: null,
          coderabbit_run_id: data.coderabbit_run_id,
          gh_updated_at: data.gh_updated_at,
          last_seen_at: frozenNow,
        },
      });
    });

    it('rethrows PrismaUniqueConstraintViolationError when no winning row found', async () => {
      const data = generateCoderabbitCommentCreationData();
      const p2002 = new Prisma.PrismaClientKnownRequestError('Unique constraint violation', { code: 'P2002', clientVersion: '7.8.0' });
      const { prisma } = createMockPrismaClient({
        coderabbitComment: {
          findFirst: jest.fn<any>().mockResolvedValue(null),
          create: jest.fn<any>().mockRejectedValue(p2002),
        },
      });
      const sut = new CoderabbitCommentRepository(prisma, logger);

      await expect(sut.upsert(data)).rejects.toBeDetailedError('PRISMA_UNIQUE_CONSTRAINT_VIOLATION_P2002', {
        message: "Unique constraint violation in table 'CoderabbitComment'",
        functionName: 'CoderabbitCommentRepository.upsert',
        details: { tableName: 'CoderabbitComment' },
        cause: p2002,
      });
      expect(logger.debug).toHaveBeenCalledWith(
        { fn: 'CoderabbitCommentRepository.upsert', modelName: 'CoderabbitComment', prismaCode: 'P2002' },
        'Unique constraint violation, throwing typed error',
      );
    });
  });

  describe('deactivate', () => {
    it('sets is_not_deleted = null and deleted_at on the active row', async () => {
      const commentId = getUniqueInt();
      const { prisma, coderabbitComment } = createMockPrismaClient();
      const sut = new CoderabbitCommentRepository(prisma, logger);

      await sut.deactivate(commentId);

      expect(coderabbitComment.updateMany).toHaveBeenCalledWith({
        where: { comment_id: commentId, is_not_deleted: true },
        data: { is_not_deleted: null, deleted_at: frozenNow },
      });
      expect(logger.debug).toHaveBeenCalledWith({ fn: 'BasePrismaRepository.softDeleteRow', modelName: 'CoderabbitComment' }, 'Deactivated row');
    });
  });

  describe('findByPr', () => {
    it('returns active comments for a PR ordered by gh_created_at DESC', async () => {
      const pullRequestId = getUniqueInt();
      const rows = [generateCoderabbitCommentHydrationData(), generateCoderabbitCommentHydrationData()];
      const { prisma, coderabbitComment } = createMockPrismaClient({
        coderabbitComment: { findMany: jest.fn<any>().mockResolvedValue(rows) },
      });
      const sut = new CoderabbitCommentRepository(prisma, logger);

      const result = await sut.findByPr(pullRequestId);

      expect(coderabbitComment.findMany).toHaveBeenCalledWith({
        where: { pull_request_id: pullRequestId },
        orderBy: { gh_created_at: 'desc' },
      });
      expect(result).toStrictEqual(rows);
    });

    it('returns empty array when no comments exist', async () => {
      const { prisma } = createMockPrismaClient({
        coderabbitComment: { findMany: jest.fn<any>().mockResolvedValue([]) },
      });
      const sut = new CoderabbitCommentRepository(prisma, logger);

      const result = await sut.findByPr(getUniqueInt());

      expect(result).toStrictEqual([]);
    });
  });

  describe('findByCommentId', () => {
    it('finds a comment by pull_request_id and comment_id', async () => {
      const pullRequestId = getUniqueInt();
      const commentId = getUniqueInt();
      const row = generateCoderabbitCommentHydrationData({ comment_id: commentId });
      const { prisma, coderabbitComment } = createMockPrismaClient({
        coderabbitComment: { findFirst: jest.fn<any>().mockResolvedValue(row) },
      });
      const sut = new CoderabbitCommentRepository(prisma, logger);

      const result = await sut.findByCommentId(pullRequestId, commentId);

      expect(coderabbitComment.findFirst).toHaveBeenCalledWith({
        where: { pull_request_id: pullRequestId, comment_id: commentId },
      });
      expect(result).toStrictEqual(row);
    });

    it('returns undefined when no matching comment exists', async () => {
      const { prisma } = createMockPrismaClient({
        coderabbitComment: { findFirst: jest.fn<any>().mockResolvedValue(null) },
      });
      const sut = new CoderabbitCommentRepository(prisma, logger);

      const result = await sut.findByCommentId(getUniqueInt(), getUniqueInt());

      expect(result).toBeUndefined();
    });
  });

  describe('findByType', () => {
    it('returns the most recent active comment of a given type', async () => {
      const pullRequestId = getUniqueInt();
      const commentType = getRandomEnumValue(CodeRabbitCommentType);
      const row = generateCoderabbitCommentHydrationData({ comment_type: commentType });
      const { prisma, coderabbitComment } = createMockPrismaClient({
        coderabbitComment: { findFirst: jest.fn<any>().mockResolvedValue(row) },
      });
      const sut = new CoderabbitCommentRepository(prisma, logger);

      const result = await sut.findByType(pullRequestId, commentType);

      expect(coderabbitComment.findFirst).toHaveBeenCalledWith({
        where: { pull_request_id: pullRequestId, comment_type: commentType },
        orderBy: { gh_created_at: 'desc' },
      });
      expect(result).toStrictEqual(row);
    });

    it('returns undefined when no matching comment exists', async () => {
      const { prisma } = createMockPrismaClient({
        coderabbitComment: { findFirst: jest.fn<any>().mockResolvedValue(null) },
      });
      const sut = new CoderabbitCommentRepository(prisma, logger);

      const result = await sut.findByType(getUniqueInt(), getRandomEnumValue(CodeRabbitCommentType));

      expect(result).toBeUndefined();
    });
  });

  describe('findCompletedReview', () => {
    it('finds the most recent completed-review comment for a PR', async () => {
      const pullRequestId = getUniqueInt();
      const row = generateCoderabbitCommentHydrationData({ comment_type: CodeRabbitCommentType.review_approved });
      const { prisma, coderabbitComment } = createMockPrismaClient({
        coderabbitComment: { findFirst: jest.fn<any>().mockResolvedValue(row) },
      });
      const sut = new CoderabbitCommentRepository(prisma, logger);

      const result = await sut.findCompletedReview(pullRequestId);

      expect(coderabbitComment.findFirst).toHaveBeenCalledWith({
        where: {
          pull_request_id: pullRequestId,
          comment_type: { in: ['review_approved', 'review_changes_suggested'] },
        },
        orderBy: { gh_created_at: 'desc' },
      });
      expect(result).toStrictEqual(row);
    });

    it('returns undefined when no completed-review comment exists', async () => {
      const { prisma } = createMockPrismaClient({
        coderabbitComment: { findFirst: jest.fn<any>().mockResolvedValue(null) },
      });
      const sut = new CoderabbitCommentRepository(prisma, logger);

      const result = await sut.findCompletedReview(getUniqueInt());

      expect(result).toBeUndefined();
    });
  });

  describe('findTypesByCommentIds', () => {
    it('returns a map of comment id to comment type in one query', async () => {
      const first = { comment_id: getUniqueInt(), comment_type: CodeRabbitCommentType.review_limited };
      const second = { comment_id: getUniqueInt(), comment_type: CodeRabbitCommentType.review_skipped };
      const { prisma, coderabbitComment } = createMockPrismaClient({
        coderabbitComment: { findMany: jest.fn<any>().mockResolvedValue([first, second]) },
      });
      const sut = new CoderabbitCommentRepository(prisma, logger);

      const result = await sut.findTypesByCommentIds([first.comment_id, second.comment_id]);

      expect(coderabbitComment.findMany).toHaveBeenCalledWith({
        where: { comment_id: { in: [first.comment_id, second.comment_id] } },
        select: { comment_id: true, comment_type: true },
      });
      expect(result).toStrictEqual(
        new Map([
          [first.comment_id, 'review_limited'],
          [second.comment_id, 'review_skipped'],
        ]),
      );
    });

    it('returns an empty map without a query when the id list is empty', async () => {
      const { prisma, coderabbitComment } = createMockPrismaClient();

      const sut = new CoderabbitCommentRepository(prisma, logger);

      const result = await sut.findTypesByCommentIds([]);

      expect(coderabbitComment.findMany).not.toHaveBeenCalled();
      expect(result.size).toBe(0);
    });

    it('returns an empty map when no active comment row matches', async () => {
      const { prisma } = createMockPrismaClient({
        coderabbitComment: { findMany: jest.fn<any>().mockResolvedValue([]) },
      });
      const sut = new CoderabbitCommentRepository(prisma, logger);

      const result = await sut.findTypesByCommentIds([getUniqueInt()]);

      expect(result.size).toBe(0);
    });
  });
});
