import type { PullRequestRepository } from '../db/index.js';
import type { TrackedPrMapper } from '../mappers/index.js';

import type { Logger } from '@couimet/logger-contract';
import type { Request, Response } from 'express';
import { StatusCodes } from 'http-status-codes';

export const createGetTrackedPrsHandler = (pullRequestRepo: PullRequestRepository, trackedPrMapper: TrackedPrMapper, logger: Logger) => {
  return async (_req: Request, res: Response): Promise<void> => {
    try {
      const rows = await pullRequestRepo.findTrackedPRs();

      res.json({ data: rows.map((row) => trackedPrMapper.mapToResponse(row)) });
    } catch (error) {
      logger.error({ fn: 'api.trackedPrs', error }, 'Failed to get tracked PRs');
      res.status(StatusCodes.INTERNAL_SERVER_ERROR).json({ error: 'Failed to get tracked PRs' });
    }
  };
};
