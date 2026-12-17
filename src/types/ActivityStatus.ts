import type { ActivityState, SourceBadgeKind } from '../domain.js';

import type { CoderabbitReviewVerdictState } from './CoderabbitReviewVerdict.js';

export interface ActivitySourceBadge {
  readonly kind: SourceBadgeKind;
  readonly cooldown_until?: string;
}

export interface ActivityStatus {
  readonly state: ActivityState;
  readonly sub_state?: CoderabbitReviewVerdictState;
  readonly link_url: string | null;
  readonly source_badge: ActivitySourceBadge | null;
}
