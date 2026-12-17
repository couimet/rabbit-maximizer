import type { ActivityStatusResponse } from '../../../src/types/index.js';
import { formatRemainingWait } from '../../../src/utils/index.js';

import { SOURCE_BADGE_LABEL, STATE_CLASS, STATE_LABEL } from './activityStateMeta.js';

const renderSourceBadge = (status: ActivityStatusResponse) => {
  const badge = status.source_badge;
  if (badge === null) return null;
  const remaining = badge.cooldown_until != null ? formatRemainingWait(badge.cooldown_until) : null;
  const label = remaining !== null ? `${SOURCE_BADGE_LABEL[badge.kind]} · ${remaining}` : SOURCE_BADGE_LABEL[badge.kind];
  return <span className="source-badge">{label}</span>;
};

export const StatusCell = ({ status }: { status: ActivityStatusResponse }) => {
  const label = STATE_LABEL[status.state];
  const className = `status-pill ${STATE_CLASS[status.state]}`;
  const pill = status.link_url ? (
    <a href={status.link_url} className={className} target="_blank" rel="noopener noreferrer">
      {label}
    </a>
  ) : (
    <span className={className}>{label}</span>
  );
  return (
    <>
      {pill}
      {renderSourceBadge(status)}
    </>
  );
};
