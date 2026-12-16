import { startTestServer } from '../../src/external-deps/couimet/express-tools-testing/startTestServer.js';
import { createGetStartupHandler } from '../../src/routes/index.js';
import { createMockBootPhase } from '../helpers/index.js';

import { createMockLogger } from '@couimet/logger-contract-testing';
import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { StatusCodes } from 'http-status-codes';
import type { Server } from 'node:http';

describe('getStartup', () => {
  let server: Server;
  let port: number;

  const startServer = (snapshot: { phase: 'starting' | 'ready' | 'failed'; detail: string | null }) => {
    const logger = createMockLogger();
    const bootPhase = createMockBootPhase({ snapshot: jest.fn(() => snapshot) as any });
    const result = startTestServer(logger, (app) => {
      app.get('/api/startup', createGetStartupHandler(bootPhase));
    });
    server = result.server;
    port = result.port;
  };

  afterEach(async () => {
    await new Promise<void>((resolve) => server?.close(() => resolve()));
  });

  it('returns the starting phase', async () => {
    startServer({ phase: 'starting', detail: null });

    const res = await fetch(`http://[::1]:${port}/api/startup`);

    expect(res.status).toBe(StatusCodes.OK);
    expect(await res.json()).toStrictEqual({ phase: 'starting', detail: null });
  });

  it('returns the ready phase', async () => {
    startServer({ phase: 'ready', detail: null });

    const res = await fetch(`http://[::1]:${port}/api/startup`);

    expect(await res.json()).toStrictEqual({ phase: 'ready', detail: null });
  });

  it('returns the failed phase with its detail', async () => {
    const detail = 'GitHub API unreachable';
    startServer({ phase: 'failed', detail });

    const res = await fetch(`http://[::1]:${port}/api/startup`);

    expect(res.status).toBe(StatusCodes.OK);
    expect(await res.json()).toStrictEqual({ phase: 'failed', detail });
  });
});
