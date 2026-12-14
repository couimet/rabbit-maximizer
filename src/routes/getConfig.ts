import type { Config } from '../config.js';
import { MS_PER_SECOND } from '../utils/index.js';

import type { Logger } from '@couimet/logger-contract';
import type { Request, Response } from 'express';
import { StatusCodes } from 'http-status-codes';

export const createGetConfigHandler = (config: Config, logger: Logger) => {
  return (_req: Request, res: Response): void => {
    try {
      res.json({
        dashboardActivityDefaultDuration: config.DASHBOARD_ACTIVITY_DEFAULT_DURATION,
        dashboardActivityPageSize: config.DASHBOARD_ACTIVITY_PAGE_SIZE,
        dashboardPollIntervalSec: config.DASHBOARD_POLL_INTERVAL_SEC,
        dashboardRelativeTimeRefreshSec: config.DASHBOARD_RELATIVE_TIME_REFRESH_SEC,
        dashboardStartupPollIntervalSec: config.DASHBOARD_STARTUP_POLL_INTERVAL_SEC,
        pauseNotificationInitialDelaySec: config.PAUSE_NOTIFICATION_INITIAL_DELAY_SEC,
        pauseNotificationRepeatIntervalSec: config.PAUSE_NOTIFICATION_REPEAT_INTERVAL_SEC,
        schedulerStaleThresholdMs: config.SCHEDULER_STALE_TICK_MULTIPLIER * config.SCHEDULER_TICK_INTERVAL_SEC * MS_PER_SECOND,
      });
    } catch (error) {
      logger.error({ fn: 'api.config', error }, 'Failed to get config');
      res.status(StatusCodes.INTERNAL_SERVER_ERROR).json({ error: 'Failed to get config' });
    }
  };
};
