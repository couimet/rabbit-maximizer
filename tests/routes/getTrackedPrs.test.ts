import { startTestServer } from '../../src/external-deps/couimet/express-tools-testing/startTestServer.js';
import { TrackedPrMapper } from '../../src/mappers/index.js';
import { createGetTrackedPrsHandler } from '../../src/routes/index.js';
import { IgnoreRules } from '../../src/services.js';
import { createMockPullRequestRepo, fetchResponse, generateConfigData, generateTrackedPrRow } from '../helpers/index.js';

import { createMockLogger } from '@couimet/logger-contract-testing';
import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { StatusCodes } from 'http-status-codes';
import type { Server } from 'node:http';

describe('getTrackedPrs', () => {
  let logger: ReturnType<typeof createMockLogger>;
  let server: Server;
  let port: number;
  let trackedPrMapper: TrackedPrMapper;

  const startServer = (pullRequestRepoOver: Record<string, unknown> = {}) => {
    logger = createMockLogger();
    trackedPrMapper = new TrackedPrMapper(new IgnoreRules(generateConfigData()));
    const result = startTestServer(logger, (app) => {
      app.get('/api/tracked-prs', createGetTrackedPrsHandler(createMockPullRequestRepo(pullRequestRepoOver as any), trackedPrMapper, logger));
    });
    server = result.server;
    port = result.port;
  };

  afterEach(async () => {
    await new Promise<void>((resolve) => server?.close(() => resolve()));
  });

  it('returns the mapped tracked PRs', async () => {
    const row = generateTrackedPrRow();
    startServer({ findTrackedPRs: jest.fn<any>().mockResolvedValue([row]) });

    const res = await fetchResponse(port, '/api/tracked-prs');

    expect(res.status).toBe(StatusCodes.OK);
    expect(await res.json()).toStrictEqual({ data: [trackedPrMapper.mapToResponse(row)] });
  });

  it('returns 500 and logs when the tracked PR query fails', async () => {
    const queryError = new Error('DB read failed');
    startServer({ findTrackedPRs: jest.fn<any>().mockRejectedValue(queryError) });

    const res = await fetchResponse(port, '/api/tracked-prs');

    expect(res.status).toBe(StatusCodes.INTERNAL_SERVER_ERROR);
    expect(await res.json()).toStrictEqual({ error: 'Failed to get tracked PRs' });
    expect(logger.error).toHaveBeenCalledWith({ fn: 'api.trackedPrs', error: queryError }, 'Failed to get tracked PRs');
  });
});
