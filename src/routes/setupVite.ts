import type { Logger } from '@couimet/logger-contract';
import type { Application } from 'express';

export const setupVite = async (app: Application, logger: Logger, port: number, dashboardDir: string): Promise<void> => {
  const { createServer } = await import('vite');
  const vite = await createServer({
    root: dashboardDir,
    server: { middlewareMode: true },
  });
  app.use(vite.middlewares);
  logger.info({ fn: 'setupVite', port }, 'Dashboard running with Vite HMR');
};
