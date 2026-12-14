import type { Config } from '../config.js';
import type { SystemStateRepository } from '../db/index.js';
import type { SchedulerStateResponse } from '../types/index.js';
import { classifySchedulerState, MS_PER_SECOND } from '../utils/index.js';

import type { Logger } from '@couimet/logger-contract';
import type { Request, Response } from 'express';
import { StatusCodes } from 'http-status-codes';

export const createGetSchedulerStateHandler = (systemStateRepo: SystemStateRepository, config: Config, logger: Logger) => {
  return async (_req: Request, res: Response): Promise<void> => {
    try {
      const { paused, lastSchedulerTickAt, nextReviewAvailableAt: storedNextReviewAt } = await systemStateRepo.getDashboardSystemState();
      const staleThresholdMs = config.SCHEDULER_STALE_TICK_MULTIPLIER * config.SCHEDULER_TICK_INTERVAL_SEC * MS_PER_SECOND;
      const nextReviewAvailableAt = storedNextReviewAt && storedNextReviewAt.getTime() > Date.now() ? storedNextReviewAt.toISOString() : null;

      const response: SchedulerStateResponse = {
        lastSchedulerTickAt: lastSchedulerTickAt?.toISOString() ?? null,
        nextReviewAvailableAt,
        paused,
        schedulerState: classifySchedulerState(lastSchedulerTickAt, new Date(), staleThresholdMs),
      };
      res.json(response);
    } catch (error) {
      logger.error({ fn: 'api.schedulerState', error }, 'Failed to get scheduler state');
      res.status(StatusCodes.INTERNAL_SERVER_ERROR).json({ error: 'Failed to get scheduler state' });
    }
  };
};
