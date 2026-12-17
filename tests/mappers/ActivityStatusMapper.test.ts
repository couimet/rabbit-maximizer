import { CodeRabbitCommentType, PrState, QueueStatus } from '../../src/domain.js';
import { RabbitMaximizerError } from '../../src/errors/index.js';
import { ActivityStatusMapper } from '../../src/mappers/index.js';
import { generateEnrichedQueueItemData } from '../helpers/index.js';

import { getUniqueInt } from '@couimet/dynamic-testing';
import { createMockLogger } from '@couimet/logger-contract-testing';
import { beforeEach, describe, expect, it } from '@jest/globals';

describe('ActivityStatusMapper', () => {
  let logger: ReturnType<typeof createMockLogger>;
  let mapper: ActivityStatusMapper;

  beforeEach(() => {
    logger = createMockLogger();
    mapper = new ActivityStatusMapper(logger);
  });

  it('returns the derived activity status for an active item', () => {
    const commentId = getUniqueInt();
    const item = generateEnrichedQueueItemData({
      status: QueueStatus.pending,
      prState: PrState.open,
      source_comment_id: commentId,
      sourceCommentType: CodeRabbitCommentType.review_limited,
      cooldown_until: undefined,
    });

    const result = mapper.map(item);

    expect(result).toStrictEqual({
      state: 'pending',
      link_url: item.source_comment_url,
      source_badge: { kind: 'rate_limit' },
    });
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('returns the unknown status and logs the full error when derivation throws', () => {
    const item = generateEnrichedQueueItemData({ status: 'unexpected_value' as QueueStatus });
    const expectedError = RabbitMaximizerError.forUnexpectedSwitchDefault('queue item status', 'unexpected_value', 'deriveActivityStatus');

    const result = mapper.map(item);

    expect(result).toStrictEqual({ state: 'unknown', link_url: null, source_badge: null });
    expect(logger.warn).toHaveBeenCalledWith({ fn: 'ActivityStatusMapper.map', error: expectedError }, 'Unhandled queue status/resolution; showing Unknown');
  });
});
