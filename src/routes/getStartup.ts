import type { BootPhase } from '../services.js';

import type { Request, Response } from 'express';

/**
 * Answers from memory, so the container health check costs no database read.
 * The phase never throws, which is why this handler carries no error path.
 */
export const createGetStartupHandler = (bootPhase: BootPhase) => {
  return (_req: Request, res: Response): void => {
    res.json(bootPhase.snapshot());
  };
};
