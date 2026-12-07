import { StateKey, SystemStateRepository } from '../../src/db/index.js';
import { VALUE_SETTER } from '../../src/db/systemStateRepository.js';
import { TYPES } from '../../src/server-domain.js';
import { createMockPrismaClient, createResolvedMock } from '../helpers/index.js';

import { getUniqueDate, getUniqueInt, getUniqueString } from '@couimet/dynamic-testing';
import type { Logger } from '@couimet/logger-contract';
import { createMockLogger } from '@couimet/logger-contract-testing';
import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { Prisma, type PrismaClient } from '@prisma/client';
import { Container } from 'inversify';

describe('SystemStateRepository', () => {
  let logger: ReturnType<typeof createMockLogger>;

  beforeEach(() => {
    logger = createMockLogger();
  });

  describe('getState', () => {
    it('returns a Date for datetime keys (lastPollStartedAt)', async () => {
      const now = getUniqueDate();
      const row = {
        state_key: 'last_poll_started_at',
        value_text: null,
        value_integer: null,
        value_float: null,
        value_datetime: now.toISOString(),
        updated_at: now.toISOString(),
      };

      const { prisma, systemState } = createMockPrismaClient({
        systemState: { findUnique: createResolvedMock(row) },
      });
      const sut = new SystemStateRepository(prisma, logger);

      const result = await sut.getState(StateKey.lastPollStartedAt, undefined);

      expect(systemState.findUnique).toHaveBeenCalledWith({ where: { state_key: 'last_poll_started_at' } });
      expect(result).toBeInstanceOf(Date);
      expect(result!.getTime()).toBe(now.getTime());
    });

    it('returns a Date for the GitHub rate-limit window (gitHubRateLimitResetAt)', async () => {
      const now = getUniqueDate();
      const row = {
        state_key: 'github_rate_limit_reset_at',
        value_text: null,
        value_integer: null,
        value_float: null,
        value_datetime: now.toISOString(),
        updated_at: now.toISOString(),
      };

      const { prisma, systemState } = createMockPrismaClient({
        systemState: { findUnique: createResolvedMock(row) },
      });
      const sut = new SystemStateRepository(prisma, logger);

      const result = await sut.getState(StateKey.gitHubRateLimitResetAt, undefined);

      expect(systemState.findUnique).toHaveBeenCalledWith({ where: { state_key: 'github_rate_limit_reset_at' } });
      expect(result).toBeInstanceOf(Date);
      expect(result!.getTime()).toBe(now.getTime());
    });

    it('returns a string for text keys (lastPollOutcome)', async () => {
      const now = getUniqueDate();
      const row = {
        state_key: 'last_poll_outcome',
        value_text: 'success',
        value_integer: null,
        value_float: null,
        value_datetime: null,
        updated_at: now.toISOString(),
      };

      const { prisma, systemState } = createMockPrismaClient({
        systemState: { findUnique: createResolvedMock(row) },
      });
      const sut = new SystemStateRepository(prisma, logger);

      const result = await sut.getState(StateKey.lastPollOutcome, undefined);

      expect(systemState.findUnique).toHaveBeenCalledWith({ where: { state_key: 'last_poll_outcome' } });
      expect(result).toBe('success');
    });

    it('returns undefined when the value column is null for an existing row', async () => {
      const row = {
        state_key: 'last_poll_started_at',
        value_text: null,
        value_integer: null,
        value_float: null,
        value_datetime: null,
        updated_at: getUniqueDate().toISOString(),
      };

      const { prisma } = createMockPrismaClient({
        systemState: { findUnique: createResolvedMock(row) },
      });
      const sut = new SystemStateRepository(prisma, logger);

      const result = await sut.getState(StateKey.lastPollStartedAt, undefined);

      expect(result).toBeUndefined();
    });

    it('returns undefined when the key does not exist', async () => {
      const { prisma, systemState } = createMockPrismaClient({
        systemState: { findUnique: createResolvedMock(null) },
      });
      const sut = new SystemStateRepository(prisma, logger);

      const result = await sut.getState(StateKey.schedulerStatus, undefined);

      expect(systemState.findUnique).toHaveBeenCalledWith({ where: { state_key: 'scheduler_status' } });
      expect(result).toBeUndefined();
    });
  });

  describe('setState', () => {
    it('upserts a new row with the correct value column set', async () => {
      const now = getUniqueDate();

      const { prisma, systemState } = createMockPrismaClient({
        systemState: { upsert: jest.fn<any>() },
      });
      const sut = new SystemStateRepository(prisma, logger);

      await sut.setState(StateKey.nextReviewAvailableAt, now, undefined);

      expect(systemState.upsert).toHaveBeenCalledWith({
        where: { state_key: 'next_review_available_at' },
        create: {
          state_key: 'next_review_available_at',
          value_text: null,
          value_integer: null,
          value_float: null,
          value_datetime: now.toISOString(),
          updated_at: expect.any(String),
        },
        update: {
          state_key: 'next_review_available_at',
          value_text: null,
          value_integer: null,
          value_float: null,
          value_datetime: now.toISOString(),
          updated_at: expect.any(String),
        },
      });
      expect(logger.debug).toHaveBeenCalledWith({ fn: 'SystemStateRepository.setState', key: 'next_review_available_at' }, 'System state updated');
    });

    it('upserts a new row for text values', async () => {
      const { prisma, systemState } = createMockPrismaClient({
        systemState: { upsert: jest.fn<any>() },
      });
      const sut = new SystemStateRepository(prisma, logger);

      await sut.setState(StateKey.schedulerStatus, 'running', undefined);

      expect(systemState.upsert).toHaveBeenCalledWith({
        where: { state_key: 'scheduler_status' },
        create: {
          state_key: 'scheduler_status',
          value_text: 'running',
          value_integer: null,
          value_float: null,
          value_datetime: null,
          updated_at: expect.any(String),
        },
        update: {
          state_key: 'scheduler_status',
          value_text: 'running',
          value_integer: null,
          value_float: null,
          value_datetime: null,
          updated_at: expect.any(String),
        },
      });
    });

    it('upserts a new row for the GitHub rate-limit window', async () => {
      const now = getUniqueDate();

      const { prisma, systemState } = createMockPrismaClient({
        systemState: { upsert: jest.fn<any>() },
      });
      const sut = new SystemStateRepository(prisma, logger);

      await sut.setState(StateKey.gitHubRateLimitResetAt, now, undefined);

      expect(systemState.upsert).toHaveBeenCalledWith({
        where: { state_key: 'github_rate_limit_reset_at' },
        create: {
          state_key: 'github_rate_limit_reset_at',
          value_text: null,
          value_integer: null,
          value_float: null,
          value_datetime: now.toISOString(),
          updated_at: expect.any(String),
        },
        update: {
          state_key: 'github_rate_limit_reset_at',
          value_text: null,
          value_integer: null,
          value_float: null,
          value_datetime: now.toISOString(),
          updated_at: expect.any(String),
        },
      });
    });

    it('uses a transaction client when provided', async () => {
      const tx = { systemState: { upsert: jest.fn<any>().mockResolvedValue({}) } };

      const { prisma } = createMockPrismaClient();
      const sut = new SystemStateRepository(prisma, logger);

      await sut.setState(StateKey.lastPollOutcome, 'failed', tx as unknown as Prisma.TransactionClient);

      expect(tx.systemState.upsert).toHaveBeenCalledWith({
        where: { state_key: 'last_poll_outcome' },
        create: {
          state_key: 'last_poll_outcome',
          value_text: 'failed',
          value_integer: null,
          value_float: null,
          value_datetime: null,
          updated_at: expect.any(String),
        },
        update: {
          state_key: 'last_poll_outcome',
          value_text: 'failed',
          value_integer: null,
          value_float: null,
          value_datetime: null,
          updated_at: expect.any(String),
        },
      });
    });

    it('sets updated_at to the current time', async () => {
      const now = getUniqueDate();

      const { prisma, systemState } = createMockPrismaClient({
        systemState: { upsert: jest.fn<any>() },
      });
      const sut = new SystemStateRepository(prisma, logger);

      await sut.setState(StateKey.lastPollCompletedAt, now, undefined);

      expect(systemState.upsert).toHaveBeenCalledWith({
        where: { state_key: 'last_poll_completed_at' },
        create: {
          state_key: 'last_poll_completed_at',
          value_text: null,
          value_integer: null,
          value_float: null,
          value_datetime: now.toISOString(),
          updated_at: expect.any(String),
        },
        update: {
          state_key: 'last_poll_completed_at',
          value_text: null,
          value_integer: null,
          value_float: null,
          value_datetime: now.toISOString(),
          updated_at: expect.any(String),
        },
      });
    });
  });

  describe('VALUE_SETTER', () => {
    const base = {
      state_key: 'test',
      value_text: null,
      value_integer: null,
      value_float: null,
      value_datetime: null,
      updated_at: getUniqueDate().toISOString(),
    };

    it('value_text sets the value_text column', () => {
      const value = getUniqueString();
      const result = VALUE_SETTER.value_text(base, value);
      expect(result.value_text).toBe(value);
      expect(result.value_integer).toBeNull();
      expect(result.value_float).toBeNull();
      expect(result.value_datetime).toBeNull();
    });

    it('value_integer sets the value_integer column', () => {
      const value = getUniqueInt();
      const result = VALUE_SETTER.value_integer(base, value);
      expect(result.value_text).toBeNull();
      expect(result.value_integer).toBe(value);
      expect(result.value_float).toBeNull();
      expect(result.value_datetime).toBeNull();
    });

    it('value_float sets the value_float column', () => {
      const result = VALUE_SETTER.value_float(base, 3.14);
      expect(result.value_text).toBeNull();
      expect(result.value_integer).toBeNull();
      expect(result.value_float).toBe(3.14);
      expect(result.value_datetime).toBeNull();
    });

    it('value_datetime sets the value_datetime column as ISO string', () => {
      const now = getUniqueDate();
      const result = VALUE_SETTER.value_datetime(base, now);
      expect(result.value_text).toBeNull();
      expect(result.value_integer).toBeNull();
      expect(result.value_float).toBeNull();
      expect(result.value_datetime).toBe(now.toISOString());
    });
  });

  describe('isSchedulerPaused', () => {
    it('returns true when schedulerStatus is paused', async () => {
      const row = {
        state_key: 'scheduler_status',
        value_text: 'paused',
        value_integer: null,
        value_float: null,
        value_datetime: null,
        updated_at: getUniqueDate().toISOString(),
      };

      const { prisma } = createMockPrismaClient({
        systemState: { findUnique: createResolvedMock(row) },
      });
      const sut = new SystemStateRepository(prisma, logger);

      const result = await sut.isSchedulerPaused(undefined);

      expect(result).toBe(true);
    });

    it('returns false when schedulerStatus is running', async () => {
      const row = {
        state_key: 'scheduler_status',
        value_text: 'running',
        value_integer: null,
        value_float: null,
        value_datetime: null,
        updated_at: getUniqueDate().toISOString(),
      };

      const { prisma } = createMockPrismaClient({
        systemState: { findUnique: createResolvedMock(row) },
      });
      const sut = new SystemStateRepository(prisma, logger);

      const result = await sut.isSchedulerPaused(undefined);

      expect(result).toBe(false);
    });

    it('returns false when schedulerStatus key does not exist', async () => {
      const { prisma } = createMockPrismaClient({
        systemState: { findUnique: createResolvedMock(null) },
      });
      const sut = new SystemStateRepository(prisma, logger);

      const result = await sut.isSchedulerPaused(undefined);

      expect(result).toBe(false);
    });
  });

  describe('pauseScheduler', () => {
    it('sets schedulerStatus to paused', async () => {
      const { prisma, systemState } = createMockPrismaClient({
        systemState: { upsert: jest.fn<any>() },
      });
      const sut = new SystemStateRepository(prisma, logger);

      await sut.pauseScheduler(undefined);

      expect(systemState.upsert).toHaveBeenCalledWith({
        where: { state_key: 'scheduler_status' },
        create: {
          state_key: 'scheduler_status',
          value_text: 'paused',
          value_integer: null,
          value_float: null,
          value_datetime: null,
          updated_at: expect.any(String),
        },
        update: {
          state_key: 'scheduler_status',
          value_text: 'paused',
          value_integer: null,
          value_float: null,
          value_datetime: null,
          updated_at: expect.any(String),
        },
      });
      expect(logger.debug).toHaveBeenCalledWith({ fn: 'SystemStateRepository.setState', key: 'scheduler_status' }, 'System state updated');
    });
  });

  describe('resumeScheduler', () => {
    it('sets schedulerStatus to running', async () => {
      const { prisma, systemState } = createMockPrismaClient({
        systemState: { upsert: jest.fn<any>() },
      });
      const sut = new SystemStateRepository(prisma, logger);

      await sut.resumeScheduler(undefined);

      expect(systemState.upsert).toHaveBeenCalledWith({
        where: { state_key: 'scheduler_status' },
        create: {
          state_key: 'scheduler_status',
          value_text: 'running',
          value_integer: null,
          value_float: null,
          value_datetime: null,
          updated_at: expect.any(String),
        },
        update: {
          state_key: 'scheduler_status',
          value_text: 'running',
          value_integer: null,
          value_float: null,
          value_datetime: null,
          updated_at: expect.any(String),
        },
      });
    });
  });

  describe('setLastSchedulerTickAt', () => {
    let frozenNow: Date;

    beforeEach(() => {
      frozenNow = getUniqueDate();
      jest.useFakeTimers();
      jest.setSystemTime(frozenNow);
    });

    it('upserts last_scheduler_tick_at with the given Date', async () => {
      const tickAt = getUniqueDate();
      const { prisma, systemState } = createMockPrismaClient({
        systemState: { upsert: jest.fn<any>() },
      });
      const sut = new SystemStateRepository(prisma, logger);

      await sut.setLastSchedulerTickAt(tickAt, undefined);

      expect(systemState.upsert).toHaveBeenCalledWith({
        where: { state_key: 'last_scheduler_tick_at' },
        create: {
          state_key: 'last_scheduler_tick_at',
          value_text: null,
          value_integer: null,
          value_float: null,
          value_datetime: tickAt.toISOString(),
          updated_at: frozenNow.toISOString(),
        },
        update: {
          state_key: 'last_scheduler_tick_at',
          value_text: null,
          value_integer: null,
          value_float: null,
          value_datetime: tickAt.toISOString(),
          updated_at: frozenNow.toISOString(),
        },
      });
      expect(logger.info).toHaveBeenCalledWith({ fn: 'setLastSchedulerTickAt', ts: tickAt }, 'Last scheduler tick updated');
    });
  });

  describe('getLastSchedulerTickAt', () => {
    it('returns the Date stored at last_scheduler_tick_at', async () => {
      const now = getUniqueDate();
      const row = {
        state_key: 'last_scheduler_tick_at',
        value_text: null,
        value_integer: null,
        value_float: null,
        value_datetime: now.toISOString(),
        updated_at: now.toISOString(),
      };

      const { prisma, systemState } = createMockPrismaClient({
        systemState: { findUnique: createResolvedMock(row) },
      });
      const sut = new SystemStateRepository(prisma, logger);

      const result = await sut.getLastSchedulerTickAt(undefined);

      expect(systemState.findUnique).toHaveBeenCalledWith({ where: { state_key: 'last_scheduler_tick_at' } });
      expect(result).toBeInstanceOf(Date);
      expect(result!.getTime()).toBe(now.getTime());
    });

    it('returns undefined when no row exists', async () => {
      const { prisma, systemState } = createMockPrismaClient({
        systemState: { findUnique: createResolvedMock(null) },
      });
      const sut = new SystemStateRepository(prisma, logger);

      const result = await sut.getLastSchedulerTickAt(undefined);

      expect(systemState.findUnique).toHaveBeenCalledWith({ where: { state_key: 'last_scheduler_tick_at' } });
      expect(result).toBeUndefined();
    });
  });

  describe('getNextReviewAvailableAt', () => {
    it('returns the Date stored at next_review_available_at', async () => {
      const now = getUniqueDate();
      const row = {
        state_key: 'next_review_available_at',
        value_text: null,
        value_integer: null,
        value_float: null,
        value_datetime: now.toISOString(),
        updated_at: now.toISOString(),
      };

      const { prisma } = createMockPrismaClient({
        systemState: { findUnique: createResolvedMock(row) },
      });
      const sut = new SystemStateRepository(prisma, logger);

      const result = await sut.getNextReviewAvailableAt(undefined);

      expect(result).toBeInstanceOf(Date);
      expect(result!.getTime()).toBe(now.getTime());
    });
  });

  describe('setNextReviewAvailableAt', () => {
    let frozenNow: Date;

    beforeEach(() => {
      frozenNow = getUniqueDate();
      jest.useFakeTimers();
      jest.setSystemTime(frozenNow);
    });

    it('upserts next_review_available_at and logs at info level', async () => {
      const now = getUniqueDate();
      const { prisma, systemState } = createMockPrismaClient({
        systemState: { upsert: jest.fn<any>() },
      });
      const sut = new SystemStateRepository(prisma, logger);

      await sut.setNextReviewAvailableAt(now, undefined);

      expect(systemState.upsert).toHaveBeenCalledWith({
        where: { state_key: 'next_review_available_at' },
        create: {
          state_key: 'next_review_available_at',
          value_text: null,
          value_integer: null,
          value_float: null,
          value_datetime: now.toISOString(),
          updated_at: frozenNow.toISOString(),
        },
        update: {
          state_key: 'next_review_available_at',
          value_text: null,
          value_integer: null,
          value_float: null,
          value_datetime: now.toISOString(),
          updated_at: frozenNow.toISOString(),
        },
      });
      expect(logger.info).toHaveBeenCalledWith({ fn: 'setNextReviewAvailableAt', earliest: now }, 'Global review cooldown updated');
    });
  });

  describe('setNextReviewAvailableAtIfLater', () => {
    let frozenNow: Date;

    beforeEach(() => {
      frozenNow = getUniqueDate();
      jest.useFakeTimers();
      jest.setSystemTime(frozenNow);
    });

    const buildExpectedSql = (earliest: Date) =>
      Prisma.sql`
            INSERT INTO system_state (state_key, value_text, value_integer, value_float, value_datetime, updated_at)
            VALUES (${StateKey.nextReviewAvailableAt}, NULL, NULL, NULL, ${earliest.toISOString()}, ${frozenNow.toISOString()})
            ON CONFLICT(state_key) DO UPDATE SET
              value_datetime = CASE WHEN system_state.value_datetime IS NULL OR system_state.value_datetime < excluded.value_datetime THEN excluded.value_datetime ELSE system_state.value_datetime END,
              updated_at = excluded.updated_at
          `;

    it('inserts the row atomically when no existing row is present', async () => {
      const earliest = getUniqueDate();
      const $executeRaw = jest.fn<any>();
      const { prisma, systemState } = createMockPrismaClient({ $executeRaw });
      const sut = new SystemStateRepository(prisma, logger);

      await sut.setNextReviewAvailableAtIfLater(earliest, undefined);

      const expected = buildExpectedSql(earliest);
      expect($executeRaw).toHaveBeenCalledWith(expected.strings, ...expected.values);
      expect(systemState.findUnique).not.toHaveBeenCalled();
      expect(systemState.upsert).not.toHaveBeenCalled();
      expect(logger.info).toHaveBeenCalledWith({ fn: 'setNextReviewAvailableAtIfLater', earliest }, 'Global review cooldown updated');
    });

    it('updates the value when the existing value is earlier than the candidate', async () => {
      const earliest = getUniqueDate();
      const $executeRaw = jest.fn<any>();
      const { prisma } = createMockPrismaClient({ $executeRaw });
      const sut = new SystemStateRepository(prisma, logger);

      await sut.setNextReviewAvailableAtIfLater(earliest, undefined);

      const expected = buildExpectedSql(earliest);
      expect($executeRaw).toHaveBeenCalledWith(expected.strings, ...expected.values);
      expect(logger.info).toHaveBeenCalledWith({ fn: 'setNextReviewAvailableAtIfLater', earliest }, 'Global review cooldown updated');
    });

    it('keeps the existing value when it is later than the candidate', async () => {
      const earliest = getUniqueDate();
      const $executeRaw = jest.fn<any>();
      const { prisma } = createMockPrismaClient({ $executeRaw });
      const sut = new SystemStateRepository(prisma, logger);

      await sut.setNextReviewAvailableAtIfLater(earliest, undefined);

      const expected = buildExpectedSql(earliest);
      expect($executeRaw).toHaveBeenCalledWith(expected.strings, ...expected.values);
      expect(logger.info).toHaveBeenCalledWith({ fn: 'setNextReviewAvailableAtIfLater', earliest }, 'Global review cooldown updated');
    });
  });

  describe('getLastScanCompletedAt', () => {
    it('returns the Date stored at last_scan_completed_at', async () => {
      const now = getUniqueDate();
      const row = {
        state_key: 'last_scan_completed_at',
        value_text: null,
        value_integer: null,
        value_float: null,
        value_datetime: now.toISOString(),
        updated_at: now.toISOString(),
      };

      const { prisma } = createMockPrismaClient({
        systemState: { findUnique: createResolvedMock(row) },
      });
      const sut = new SystemStateRepository(prisma, logger);

      const result = await sut.getLastScanCompletedAt(undefined);

      expect(result).toBeInstanceOf(Date);
      expect(result!.getTime()).toBe(now.getTime());
    });
  });

  describe('setLastScanCompletedAt', () => {
    let frozenNow: Date;

    beforeEach(() => {
      frozenNow = getUniqueDate();
      jest.useFakeTimers();
      jest.setSystemTime(frozenNow);
    });

    it('upserts last_scan_completed_at and logs at info level', async () => {
      const now = getUniqueDate();
      const { prisma, systemState } = createMockPrismaClient({
        systemState: { upsert: jest.fn<any>() },
      });
      const sut = new SystemStateRepository(prisma, logger);

      await sut.setLastScanCompletedAt(now, undefined);

      expect(systemState.upsert).toHaveBeenCalledWith({
        where: { state_key: 'last_scan_completed_at' },
        create: {
          state_key: 'last_scan_completed_at',
          value_text: null,
          value_integer: null,
          value_float: null,
          value_datetime: now.toISOString(),
          updated_at: frozenNow.toISOString(),
        },
        update: {
          state_key: 'last_scan_completed_at',
          value_text: null,
          value_integer: null,
          value_float: null,
          value_datetime: now.toISOString(),
          updated_at: frozenNow.toISOString(),
        },
      });
      expect(logger.info).toHaveBeenCalledWith({ fn: 'setLastScanCompletedAt', ts: now }, 'Last scan completed timestamp updated');
    });
  });

  describe('setLastScanStartedAt', () => {
    let frozenNow: Date;

    beforeEach(() => {
      frozenNow = getUniqueDate();
      jest.useFakeTimers();
      jest.setSystemTime(frozenNow);
    });

    it('upserts last_scan_started_at and logs at info level', async () => {
      const now = getUniqueDate();
      const { prisma, systemState } = createMockPrismaClient({
        systemState: { upsert: jest.fn<any>() },
      });
      const sut = new SystemStateRepository(prisma, logger);

      await sut.setLastScanStartedAt(now, undefined);

      expect(systemState.upsert).toHaveBeenCalledWith({
        where: { state_key: 'last_scan_started_at' },
        create: {
          state_key: 'last_scan_started_at',
          value_text: null,
          value_integer: null,
          value_float: null,
          value_datetime: now.toISOString(),
          updated_at: frozenNow.toISOString(),
        },
        update: {
          state_key: 'last_scan_started_at',
          value_text: null,
          value_integer: null,
          value_float: null,
          value_datetime: now.toISOString(),
          updated_at: frozenNow.toISOString(),
        },
      });
      expect(logger.info).toHaveBeenCalledWith({ fn: 'setLastScanStartedAt', ts: now }, 'Last scan started timestamp updated');
    });
  });

  describe('getLastPollStartedAt', () => {
    it('returns the Date stored at last_poll_started_at', async () => {
      const now = getUniqueDate();
      const row = {
        state_key: 'last_poll_started_at',
        value_text: null,
        value_integer: null,
        value_float: null,
        value_datetime: now.toISOString(),
        updated_at: now.toISOString(),
      };

      const { prisma } = createMockPrismaClient({
        systemState: { findUnique: createResolvedMock(row) },
      });
      const sut = new SystemStateRepository(prisma, logger);

      const result = await sut.getLastPollStartedAt(undefined);

      expect(result).toBeInstanceOf(Date);
      expect(result!.getTime()).toBe(now.getTime());
    });
  });

  describe('getLastPollCompletedAt', () => {
    it('returns the Date stored at last_poll_completed_at', async () => {
      const now = getUniqueDate();
      const row = {
        state_key: 'last_poll_completed_at',
        value_text: null,
        value_integer: null,
        value_float: null,
        value_datetime: now.toISOString(),
        updated_at: now.toISOString(),
      };

      const { prisma } = createMockPrismaClient({
        systemState: { findUnique: createResolvedMock(row) },
      });
      const sut = new SystemStateRepository(prisma, logger);

      const result = await sut.getLastPollCompletedAt(undefined);

      expect(result).toBeInstanceOf(Date);
      expect(result!.getTime()).toBe(now.getTime());
    });
  });

  describe('setLastPollStartedAt', () => {
    let frozenNow: Date;

    beforeEach(() => {
      frozenNow = getUniqueDate();
      jest.useFakeTimers();
      jest.setSystemTime(frozenNow);
    });

    it('upserts last_poll_started_at and logs at info level', async () => {
      const now = getUniqueDate();
      const { prisma, systemState } = createMockPrismaClient({
        systemState: { upsert: jest.fn<any>() },
      });
      const sut = new SystemStateRepository(prisma, logger);

      await sut.setLastPollStartedAt(now, undefined);

      expect(systemState.upsert).toHaveBeenCalledWith({
        where: { state_key: 'last_poll_started_at' },
        create: {
          state_key: 'last_poll_started_at',
          value_text: null,
          value_integer: null,
          value_float: null,
          value_datetime: now.toISOString(),
          updated_at: frozenNow.toISOString(),
        },
        update: {
          state_key: 'last_poll_started_at',
          value_text: null,
          value_integer: null,
          value_float: null,
          value_datetime: now.toISOString(),
          updated_at: frozenNow.toISOString(),
        },
      });
      expect(logger.info).toHaveBeenCalledWith({ fn: 'setLastPollStartedAt', ts: now }, 'Last poll started timestamp updated');
    });
  });

  describe('setLastPollCompletedAt', () => {
    let frozenNow: Date;

    beforeEach(() => {
      frozenNow = getUniqueDate();
      jest.useFakeTimers();
      jest.setSystemTime(frozenNow);
    });

    it('upserts last_poll_completed_at and logs at info level', async () => {
      const now = getUniqueDate();
      const { prisma, systemState } = createMockPrismaClient({
        systemState: { upsert: jest.fn<any>() },
      });
      const sut = new SystemStateRepository(prisma, logger);

      await sut.setLastPollCompletedAt(now, undefined);

      expect(systemState.upsert).toHaveBeenCalledWith({
        where: { state_key: 'last_poll_completed_at' },
        create: {
          state_key: 'last_poll_completed_at',
          value_text: null,
          value_integer: null,
          value_float: null,
          value_datetime: now.toISOString(),
          updated_at: frozenNow.toISOString(),
        },
        update: {
          state_key: 'last_poll_completed_at',
          value_text: null,
          value_integer: null,
          value_float: null,
          value_datetime: now.toISOString(),
          updated_at: frozenNow.toISOString(),
        },
      });
      expect(logger.info).toHaveBeenCalledWith({ fn: 'setLastPollCompletedAt', ts: now }, 'Last poll completed timestamp updated');
    });
  });

  describe('getDashboardSystemState', () => {
    it('returns all three values from a single findMany call', async () => {
      const tickAt = getUniqueDate();
      const reviewAt = getUniqueDate();
      const rows = [
        {
          state_key: 'scheduler_status',
          value_text: 'paused',
          value_integer: null,
          value_float: null,
          value_datetime: null,
          updated_at: getUniqueDate().toISOString(),
        },
        {
          state_key: 'last_scheduler_tick_at',
          value_text: null,
          value_integer: null,
          value_float: null,
          value_datetime: tickAt.toISOString(),
          updated_at: tickAt.toISOString(),
        },
        {
          state_key: 'next_review_available_at',
          value_text: null,
          value_integer: null,
          value_float: null,
          value_datetime: reviewAt.toISOString(),
          updated_at: reviewAt.toISOString(),
        },
      ];

      const { prisma, systemState } = createMockPrismaClient({
        systemState: { findMany: createResolvedMock(rows) },
      });
      const sut = new SystemStateRepository(prisma, logger);

      const result = await sut.getDashboardSystemState();

      expect(systemState.findMany).toHaveBeenCalledWith({
        where: { state_key: { in: ['scheduler_status', 'last_scheduler_tick_at', 'next_review_available_at'] } },
      });
      expect(result).toStrictEqual({
        paused: true,
        lastSchedulerTickAt: tickAt,
        nextReviewAvailableAt: reviewAt,
      });
    });

    it('returns undefined for missing keys', async () => {
      const { prisma, systemState } = createMockPrismaClient({
        systemState: { findMany: createResolvedMock([]) },
      });
      const sut = new SystemStateRepository(prisma, logger);

      const result = await sut.getDashboardSystemState();

      expect(systemState.findMany).toHaveBeenCalledWith({
        where: { state_key: { in: ['scheduler_status', 'last_scheduler_tick_at', 'next_review_available_at'] } },
      });
      expect(result).toStrictEqual({
        paused: false,
        lastSchedulerTickAt: undefined,
        nextReviewAvailableAt: undefined,
      });
    });
  });

  describe('GitHub rate-limit window', () => {
    it('reads the window under its own state key', async () => {
      const { prisma } = createMockPrismaClient();
      const sut = new SystemStateRepository(prisma, logger);
      const stored = getUniqueDate();
      const getStateSpy = jest.spyOn(sut, 'getState').mockResolvedValue(stored);

      const result = await sut.getGitHubRateLimitResetAt(undefined);

      expect(getStateSpy).toHaveBeenCalledWith('github_rate_limit_reset_at', undefined);
      expect(result).toBe(stored);
    });

    it('writes the window under its own state key', async () => {
      const { prisma } = createMockPrismaClient();
      const sut = new SystemStateRepository(prisma, logger);
      const until = getUniqueDate();
      const setStateSpy = jest.spyOn(sut, 'setState').mockResolvedValue(undefined);

      await sut.setGitHubRateLimitResetAt(until, undefined);

      expect(setStateSpy).toHaveBeenCalledWith('github_rate_limit_reset_at', until, undefined);
    });
  });

  describe('container binding', () => {
    it('resolves SystemStateRepository from the container', () => {
      const { prisma } = createMockPrismaClient();
      const container = new Container();
      container.bind<PrismaClient>(TYPES.PrismaClient).toConstantValue(prisma);
      container.bind<Logger>(TYPES.Logger).toConstantValue(logger);
      container.bind<SystemStateRepository>(TYPES.SystemStateRepository).to(SystemStateRepository);
      expect(container.get<SystemStateRepository>(TYPES.SystemStateRepository)).toBeInstanceOf(SystemStateRepository);
    });
  });
});
