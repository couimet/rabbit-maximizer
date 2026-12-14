import { describe, expect, it, jest } from '@jest/globals';

const { createMockVite } = await import('../helpers/index.js');
const viteMock = createMockVite();

jest.unstable_mockModule('vite', () => viteMock);

describe('setupVite', () => {
  it('sets up Vite dev server and mounts middlewares', async () => {
    const middlewares = jest.fn();
    viteMock.createServer.mockResolvedValue({ middlewares } as any);
    const { setupVite } = await import('../../src/routes/setupVite.js');
    const { createExpressApp } = await import('../../src/external-deps/couimet/express-tools/createExpressApp.js');
    const { createMockLogger } = await import('@couimet/logger-contract-testing');

    const logger = createMockLogger();
    const app = createExpressApp({ logger });
    const appUse = jest.spyOn(app as any, 'use');

    await setupVite(app as any, logger, 5173, 'dashboard');

    expect(logger.info).toHaveBeenCalledWith({ fn: 'setupVite', port: 5173 }, 'Dashboard running with Vite HMR');
    expect(appUse).toHaveBeenCalledWith(middlewares);
  });
});
