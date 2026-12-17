import { ActivityState } from '../domain.js';
import { TYPES } from '../server-domain.js';
import type { ActivityStatus, EnrichedQueueItem } from '../types/index.js';
import { deriveActivityStatus } from '../utils/index.js';

import type { Logger } from '@couimet/logger-contract';
import { inject, injectable } from 'inversify';

const UNKNOWN_STATUS: ActivityStatus = { state: ActivityState.unknown, link_url: null, source_badge: null };

@injectable()
export class ActivityStatusMapper {
  /* c8 ignore start — decorator emit branches */
  constructor(@inject(TYPES.Logger) private readonly log: Logger) {}
  /* c8 ignore stop */

  map(item: EnrichedQueueItem): ActivityStatus {
    try {
      return deriveActivityStatus(item, new Date());
    } catch (err) {
      this.log.warn({ fn: 'ActivityStatusMapper.map', error: err }, 'Unhandled queue status/resolution; showing Unknown');
      return UNKNOWN_STATUS;
    }
  }
}
