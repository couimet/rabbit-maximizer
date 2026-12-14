import { startTestServer } from '../../src/external-deps/couimet/express-tools-testing/startTestServer.js';
import { EventCountsMapper } from '../../src/mappers/index.js';
import { createGetEventCountsHandler } from '../../src/routes/index.js';
import { createMockEventRepo, fetchResponse } from '../helpers/index.js';

import { createMockLogger } from '@couimet/logger-contract-testing';
import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { StatusCodes } from 'http-status-codes';
import type { Server } from 'node:http';

const EVENT_COUNTS = {
  detected: 5,
  enqueued: 3,
  retriggered: 2,
  failed: 1,
};

describe('getEventCounts', () => {
  let logger: ReturnType<typeof createMockLogger>;
  let server: Server;
  let port: number;

  const startServer = (eventRepoOver: Record<string, unknown> = {}) => {
    logger = createMockLogger();
    const result = startTestServer(logger, (app) => {
      app.get('/api/event-counts', createGetEventCountsHandler(createMockEventRepo(eventRepoOver as any), new EventCountsMapper(), logger));
    });
    server = result.server;
    port = result.port;
  };

  afterEach(async () => {
    await new Promise<void>((resolve) => server?.close(() => resolve()));
  });

  it('returns the mapped event counts', async () => {
    const countByType = jest.fn<any>().mockResolvedValue(EVENT_COUNTS);
    startServer({ countByType });

    const res = await fetchResponse(port, '/api/event-counts');

    expect(res.status).toBe(StatusCodes.OK);
    expect(await res.json()).toStrictEqual(EVENT_COUNTS);
    expect(countByType).toHaveBeenCalledWith(expect.any(Date));
  });

  it('returns 500 and logs when the count query fails', async () => {
    const countError = new Error('DB read failed');
    startServer({ countByType: jest.fn<any>().mockRejectedValue(countError) });

    const res = await fetchResponse(port, '/api/event-counts');

    expect(res.status).toBe(StatusCodes.INTERNAL_SERVER_ERROR);
    expect(await res.json()).toStrictEqual({ error: 'Failed to get event counts' });
    expect(logger.error).toHaveBeenCalledWith({ fn: 'api.eventCounts', error: countError }, 'Failed to get event counts');
  });
});
