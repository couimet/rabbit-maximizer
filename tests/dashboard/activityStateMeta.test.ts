import { SOURCE_BADGE_LABEL, STATE_CLASS, STATE_LABEL } from '../../dashboard/src/components/activityStateMeta.js';

import { describe, expect, it } from '@jest/globals';

describe('activityStateMeta', () => {
  it('freezes the status pill labels', () => {
    expect(STATE_LABEL).toStrictEqual({
      review_completed: 'CodeRabbit: completed analysis',
      manual_review: 'Manual review',
      failed: 'Failed',
      pr_merged: 'PR merged',
      pr_closed: 'Closed',
      skipped: 'Skipped',
      review_in_progress: 'CodeRabbit: review in progress',
      excluded: 'Excluded by ignore rule',
      awaiting_review: 'Awaiting CodeRabbit review',
      stale_comment: 'Stale comment',
      permanently_refused: 'CodeRabbit refused permanently',
      pending: 'Queued',
      unknown: 'Unknown',
    });
  });

  it('freezes the status pill classes', () => {
    expect(STATE_CLASS).toStrictEqual({
      review_completed: 'reviewed',
      manual_review: 'reviewed',
      failed: 'failed',
      pr_merged: 'merged',
      pr_closed: 'closed',
      skipped: 'skipped',
      review_in_progress: 'retriggered',
      excluded: 'excluded',
      awaiting_review: 'retriggered',
      stale_comment: 'stale',
      permanently_refused: 'failed',
      pending: 'pending',
      unknown: 'unknown',
    });
  });

  it('freezes the source badge labels', () => {
    expect(SOURCE_BADGE_LABEL).toStrictEqual({
      rate_limit: 'rate limit',
      skip: 'skip',
      refused: 'refused',
      head_drift: 'head drift',
      comment_gone: 'comment gone',
      unknown: 'unknown',
    });
  });
});
