import type { EventRepository } from '../db/index.js';
import type { EventCountsMapper } from '../mappers/index.js';
import { resolveDurationSince } from '../utils/index.js';

import type { Logger } from '@couimet/logger-contract';
import type { Request, Response } from 'express';
import { StatusCodes } from 'http-status-codes';

export const createGetEventCountsHandler = (eventRepo: EventRepository, eventCountsMapper: EventCountsMapper, logger: Logger) => {
  return async (req: Request, res: Response): Promise<void> => {
    try {
      const since = resolveDurationSince(req.query.duration);
      const eventCounts = await eventRepo.countByType(since);

      res.json(eventCountsMapper.mapToResponse(eventCounts));
    } catch (error) {
      logger.error({ fn: 'api.eventCounts', error }, 'Failed to get event counts');
      res.status(StatusCodes.INTERNAL_SERVER_ERROR).json({ error: 'Failed to get event counts' });
    }
  };
};
