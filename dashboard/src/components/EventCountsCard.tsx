import type { EventCountsResponse } from '../../../src/types/index.js';
import { DEFAULT_DURATION, type Duration } from '../../../src/utils/index.js';
import { fetchEventCounts } from '../api.js';
import { useDashboardConfig, useErrorContext } from '../context/index.js';

import { DurationSelect, EVENT_FAMILY_LABEL, getEventTypeMeta, KNOWN_EVENT_FAMILIES, UnverifiedNote } from './index.js';

import { useCallback, useEffect, useRef, useState } from 'react';

const EventCountsCard = () => {
  const [counts, setCounts] = useState<EventCountsResponse | null>(null);
  const [duration, setDuration] = useState<Duration>(DEFAULT_DURATION);
  const { reportError, dismissError } = useErrorContext();
  const { pollIntervalMs } = useDashboardConfig();
  const mountedRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const fetchData = useCallback(() => {
    fetchEventCounts(duration)
      .then((res) => {
        /* c8 ignore next 1 — cleanup guard: the component unmounted before the answer */
        if (!mountedRef.current) return;
        dismissError('event-counts');
        setCounts(res);
      })
      .catch((err: Error) => {
        /* c8 ignore next 1 — cleanup guard: the component unmounted before the answer */
        if (!mountedRef.current) return;
        reportError('event-counts', 'Events', err.message);
      });
  }, [duration, dismissError, reportError]);

  useEffect(() => {
    fetchData();
    const intervalId = setInterval(fetchData, pollIntervalMs);
    return () => clearInterval(intervalId);
  }, [fetchData, pollIntervalMs]);

  return (
    <div className="section-card events-card">
      <h3>
        Events — <DurationSelect value={duration} onChange={setDuration} aria-label="Events time range" />
      </h3>
      <UnverifiedNote />
      {counts === null ? (
        <div className="loading">Loading event counts…</div>
      ) : (
        <>
          <div className="counts">
            {Object.entries(counts).map(([type, count]) => {
              const meta = getEventTypeMeta(type);
              return (
                <div key={type} className={`count ${meta.family}`}>
                  <span className="count-label">
                    <i className={`vocab-dot ${meta.family}`} aria-hidden="true" />
                    {meta.label}
                  </span>
                  <span className="count-value">{count}</span>
                </div>
              );
            })}
          </div>
          <div className="foot-note">
            Same labels and family colors as the Events timeline:
            <span className="families">
              {KNOWN_EVENT_FAMILIES.filter((family) => Object.keys(counts).some((type) => getEventTypeMeta(type).family === family)).map((family) => (
                <span key={family}>
                  <i className={`vocab-dot ${family}`} aria-hidden="true" />
                  {EVENT_FAMILY_LABEL[family]}
                </span>
              ))}
            </span>
          </div>
        </>
      )}
    </div>
  );
};

export default EventCountsCard;
