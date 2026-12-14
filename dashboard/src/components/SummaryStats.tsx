import { setPaused } from '../api.js';
import { useErrorContext } from '../context/index.js';

import {
  ActivityList,
  EventCountsCard,
  formatElapsed,
  QueueOrderCard,
  ReviewCountdown,
  TrackedPrsCard,
  UnverifiedNote,
  usePauseNotification,
  useSchedulerState,
} from './index.js';

import './SummaryStats.css';
import './eventVocabulary.css';
import { useState } from 'react';

const SummaryStats = () => {
  const { schedulerState, refetch } = useSchedulerState();
  const { reportError } = useErrorContext();
  const [toggling, setToggling] = useState(false);

  const paused = schedulerState?.paused ?? false;
  const schedulerStale = schedulerState?.schedulerState === 'stale';
  const lastSchedulerTickAt = schedulerState?.lastSchedulerTickAt ?? null;

  usePauseNotification({ paused });

  const handleTogglePaused = () => {
    /* c8 ignore next 2 — unreachable: the button only renders once the scheduler state answers */
    if (!schedulerState) return;
    setToggling(true);
    setPaused(!schedulerState.paused)
      .then(() => {
        setToggling(false);
        refetch();
      })
      .catch((err: Error) => {
        reportError('summary-stats', 'Summary', err.message);
        setToggling(false);
      });
  };

  return (
    <section>
      {schedulerStale && (
        <div className="scheduler-stale-banner">
          Scheduler may be down — no heartbeat for {formatElapsed(lastSchedulerTickAt) ?? 'an unknown time'}
          <button className="retry-now-button" onClick={refetch}>
            Retry now
          </button>
        </div>
      )}

      <UnverifiedNote />
      {schedulerState === null ? (
        <div className="countdown-bar">
          <div className="loading">Loading scheduler state…</div>
        </div>
      ) : (
        <ReviewCountdown
          target={schedulerState.nextReviewAvailableAt ? new Date(schedulerState.nextReviewAvailableAt) : null}
          paused={paused}
          onTogglePaused={handleTogglePaused}
          toggling={toggling}
          schedulerStale={schedulerStale}
          lastSchedulerTickAt={lastSchedulerTickAt}
        />
      )}

      <h2>Summary</h2>

      <QueueOrderCard paused={paused} schedulerStale={schedulerStale} lastSchedulerTickAt={lastSchedulerTickAt} />

      <ActivityList schedulerStale={schedulerStale} lastSchedulerTickAt={lastSchedulerTickAt} />

      <EventCountsCard />

      <TrackedPrsCard />
    </section>
  );
};

export default SummaryStats;
