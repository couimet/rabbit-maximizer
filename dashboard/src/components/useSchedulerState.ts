import type { SchedulerStateResponse } from '../../../src/types/index.js';
import { fetchSchedulerState } from '../api.js';
import { useDashboardConfig, useErrorContext } from '../context/index.js';

import { useCallback, useEffect, useRef, useState } from 'react';

export const useSchedulerState = (): { schedulerState: SchedulerStateResponse | null; refetch: () => void } => {
  const [schedulerState, setSchedulerState] = useState<SchedulerStateResponse | null>(null);
  const { reportError, dismissError } = useErrorContext();
  const { pollIntervalMs } = useDashboardConfig();
  const mountedRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const refetch = useCallback(() => {
    fetchSchedulerState()
      .then((res) => {
        /* c8 ignore next 1 — cleanup guard: the component unmounted before the answer */
        if (!mountedRef.current) return;
        dismissError('scheduler-state');
        setSchedulerState(res);
      })
      .catch((err: Error) => {
        /* c8 ignore next 1 — cleanup guard: the component unmounted before the answer */
        if (!mountedRef.current) return;
        reportError('scheduler-state', 'Scheduler', err.message);
      });
  }, [dismissError, reportError]);

  useEffect(() => {
    refetch();
    const intervalId = setInterval(refetch, pollIntervalMs);
    return () => clearInterval(intervalId);
  }, [refetch, pollIntervalMs]);

  return { schedulerState, refetch };
};
