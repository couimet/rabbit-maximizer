import type { Config } from '../../src/config.js';
import { startTestServer } from '../../src/external-deps/couimet/express-tools-testing/startTestServer.js';
import { createGetSchedulerStateHandler } from '../../src/routes/index.js';
import { createMockSystemStateRepository, fetchResponse, generateConfigData } from '../helpers/index.js';

import { createMockLogger } from '@couimet/logger-contract-testing';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { StatusCodes } from 'http-status-codes';
import type { Server } from 'node:http';

const MS_PER_SECOND = 1000;
const RECENT_TICK_OFFSET_MS = -10_000;
const FUTURE_REVIEW_OFFSET_MS = 60_000;
const PAST_REVIEW_OFFSET_MS = -60_000;

describe('getSchedulerState', () => {
  let logger: ReturnType<typeof createMockLogger>;
  let server: Server;
  let port: number;
  let baseConfig: Config;
  let staleThresholdMs: number;

  beforeEach(() => {
    baseConfig = generateConfigData();
    staleThresholdMs = baseConfig.SCHEDULER_STALE_TICK_MULTIPLIER * baseConfig.SCHEDULER_TICK_INTERVAL_SEC * MS_PER_SECOND;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server?.close(() => resolve()));
  });

  const startServer = (systemStateRepoOver: Record<string, unknown> = {}) => {
    logger = createMockLogger();
    const result = startTestServer(logger, (app) => {
      app.get('/api/scheduler-state', createGetSchedulerStateHandler(createMockSystemStateRepository(systemStateRepoOver as any), baseConfig, logger));
    });
    server = result.server;
    port = result.port;
  };

  it('reports warming when the scheduler never ticked', async () => {
    startServer({
      getDashboardSystemState: jest.fn<any>().mockResolvedValue({ paused: false, lastSchedulerTickAt: undefined, nextReviewAvailableAt: undefined }),
    });

    const res = await fetchResponse(port, '/api/scheduler-state');

    expect(res.status).toBe(StatusCodes.OK);
    expect(await res.json()).toStrictEqual({
      lastSchedulerTickAt: null,
      nextReviewAvailableAt: null,
      paused: false,
      schedulerState: 'warming',
    });
  });

  it('reports live with a recent heartbeat and a future cooldown', async () => {
    const lastSchedulerTickAt = new Date(Date.now() + RECENT_TICK_OFFSET_MS);
    const nextReviewAvailableAt = new Date(Date.now() + FUTURE_REVIEW_OFFSET_MS);
    startServer({
      getDashboardSystemState: jest.fn<any>().mockResolvedValue({ paused: true, lastSchedulerTickAt, nextReviewAvailableAt }),
    });

    const res = await fetchResponse(port, '/api/scheduler-state');

    expect(await res.json()).toStrictEqual({
      lastSchedulerTickAt: lastSchedulerTickAt.toISOString(),
      nextReviewAvailableAt: nextReviewAvailableAt.toISOString(),
      paused: true,
      schedulerState: 'live',
    });
  });

  it('reports stale with a heartbeat older than the threshold', async () => {
    const lastSchedulerTickAt = new Date(Date.now() - staleThresholdMs - MS_PER_SECOND);
    startServer({
      getDashboardSystemState: jest.fn<any>().mockResolvedValue({ paused: false, lastSchedulerTickAt, nextReviewAvailableAt: undefined }),
    });

    const res = await fetchResponse(port, '/api/scheduler-state');

    expect(await res.json()).toStrictEqual({
      lastSchedulerTickAt: lastSchedulerTickAt.toISOString(),
      nextReviewAvailableAt: null,
      paused: false,
      schedulerState: 'stale',
    });
  });

  it('reports a null cooldown when the stored instant is in the past', async () => {
    const lastSchedulerTickAt = new Date(Date.now() + RECENT_TICK_OFFSET_MS);
    startServer({
      getDashboardSystemState: jest
        .fn<any>()
        .mockResolvedValue({ paused: false, lastSchedulerTickAt, nextReviewAvailableAt: new Date(Date.now() + PAST_REVIEW_OFFSET_MS) }),
    });

    const res = await fetchResponse(port, '/api/scheduler-state');

    expect(await res.json()).toStrictEqual({
      lastSchedulerTickAt: lastSchedulerTickAt.toISOString(),
      nextReviewAvailableAt: null,
      paused: false,
      schedulerState: 'live',
    });
  });

  it('returns 500 and logs when the repository read fails', async () => {
    const readError = new Error('DB read failed');
    startServer({ getDashboardSystemState: jest.fn<any>().mockRejectedValue(readError) });

    const res = await fetchResponse(port, '/api/scheduler-state');

    expect(res.status).toBe(StatusCodes.INTERNAL_SERVER_ERROR);
    expect(await res.json()).toStrictEqual({ error: 'Failed to get scheduler state' });
    expect(logger.error).toHaveBeenCalledWith({ fn: 'api.schedulerState', error: readError }, 'Failed to get scheduler state');
  });
});
