import { TYPES } from '../server-domain.js';
import { type QueueItemEnricher } from '../services.js';
import type { ActivityStatusResponse, EnrichedQueueItem, QueueItem, QueueItemResponse } from '../types/index.js';
import { nullableDateToISOString, nullableString } from '../utils/index.js';

import type { ActivityStatusMapper } from './ActivityStatusMapper.js';

import { inject, injectable } from 'inversify';

@injectable()
export class QueueItemMapper {
  /* c8 ignore start — decorator emit branches */
  constructor(
    @inject(TYPES.QueueItemEnricher) private readonly enricher: QueueItemEnricher,
    @inject(TYPES.ActivityStatusMapper) private readonly activityStatus: ActivityStatusMapper,
  ) {}
  /* c8 ignore stop */

  mapToQueueItemResponse(input: EnrichedQueueItem): QueueItemResponse {
    return {
      id: input.id,
      uuid: input.uuid,
      repo_full_name: input.repo_full_name,
      pr_number: input.pr_number,
      pr_title: input.pr_title,
      author_login: input.authorLogin,
      status: input.status as QueueItemResponse['status'],
      attempts: input.attempts,
      source_comment_url: input.source_comment_url,
      source_comment_type: nullableString(input.sourceCommentType) as QueueItemResponse['source_comment_type'],
      activity_status: this.activityStatus.map(input) as ActivityStatusResponse,
      trigger_source: input.trigger_source as QueueItemResponse['trigger_source'],
      retrigger_comment_url: nullableString(input.retrigger_comment_url),
      retriggered_at: nullableDateToISOString(input.retriggered_at),
      failed_at: nullableDateToISOString(input.failed_at),
      reviewed_at: nullableDateToISOString(input.reviewed_at),
      resolved_at: nullableDateToISOString(input.resolved_at),
      resolution: nullableString(input.resolution),
      pr_state: nullableString(input.prState) as QueueItemResponse['pr_state'],
      last_coderabbit_acknowledged_at: nullableDateToISOString(input.lastCoderabbitAcknowledgedAt),
      coderabbit_review_state: nullableString(input.coderabbitReview?.state) as QueueItemResponse['coderabbit_review_state'],
      coderabbit_review_url: nullableString(input.coderabbitReview?.htmlUrl),
      created_at: input.created_at.toISOString(),
      updated_at: input.updated_at.toISOString(),
    };
  }

  async mapToQueueItemResponseList(inputs: QueueItem[]): Promise<QueueItemResponse[]> {
    const enriched = await this.enricher.enrich(inputs);
    return enriched.map((item) => this.mapToQueueItemResponse(item));
  }
}
