import { ActivityStatusMapper, QueueItemMapper } from '../../src/mappers/index.js';

import { createMockQueueItemEnricher } from './createMockQueueItemEnricher.js';

import { createMockLogger } from '@couimet/logger-contract-testing';

export const createMockQueueItemMapper = (): QueueItemMapper =>
  new QueueItemMapper(createMockQueueItemEnricher(), new ActivityStatusMapper(createMockLogger()));
