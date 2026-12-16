import type { QueueItemResponse } from '../../../src/types/index.js';
import { fetchQueueOrder } from '../api.js';
import { useDashboardConfig, useErrorContext } from '../context/index.js';

import { QueueOrder, UnverifiedNote } from './index.js';

import { useCallback, useEffect, useRef, useState } from 'react';

const QueueOrderCard = ({ paused, schedulerStale, lastSchedulerTickAt }: { paused: boolean; schedulerStale: boolean; lastSchedulerTickAt: string | null }) => {
  const [items, setItems] = useState<QueueItemResponse[] | null>(null);
  const [lastUpdatedAt, setLastUpdatedAt] = useState<Date | null>(null);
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
    fetchQueueOrder()
      .then((res) => {
        /* c8 ignore next 1 — cleanup guard: the component unmounted before the answer */
        if (!mountedRef.current) return;
        dismissError('queue-order');
        setItems(res.data);
        setLastUpdatedAt(new Date());
      })
      .catch((err: Error) => {
        /* c8 ignore next 1 — cleanup guard: the component unmounted before the answer */
        if (!mountedRef.current) return;
        reportError('queue-order', 'Queue order', err.message);
      });
  }, [dismissError, reportError]);

  useEffect(() => {
    fetchData();
    const intervalId = setInterval(fetchData, pollIntervalMs);
    return () => clearInterval(intervalId);
  }, [fetchData, pollIntervalMs]);

  return (
    <div className="section-card">
      <UnverifiedNote />
      <QueueOrder
        items={items}
        onMoveComplete={fetchData}
        headingLevel="h3"
        paused={paused}
        schedulerStale={schedulerStale}
        lastUpdatedAt={lastUpdatedAt}
        lastSchedulerTickAt={lastSchedulerTickAt}
      />
    </div>
  );
};

export default QueueOrderCard;
