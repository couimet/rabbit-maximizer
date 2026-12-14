import type { TrackedPrResponse } from '../../../src/types/index.js';
import { fetchTrackedPrs } from '../api.js';
import { useDashboardConfig, useErrorContext } from '../context/index.js';

import { TrackedPrs, UnverifiedNote } from './index.js';

import { useCallback, useEffect, useRef, useState } from 'react';

const TrackedPrsCard = () => {
  const [items, setItems] = useState<TrackedPrResponse[] | null>(null);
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
    fetchTrackedPrs()
      .then((res) => {
        /* c8 ignore next 1 — cleanup guard: the component unmounted before the answer */
        if (!mountedRef.current) return;
        dismissError('tracked-prs');
        setItems(res.data);
      })
      .catch((err: Error) => {
        /* c8 ignore next 1 — cleanup guard: the component unmounted before the answer */
        if (!mountedRef.current) return;
        reportError('tracked-prs', 'Tracked PRs', err.message);
      });
  }, [dismissError, reportError]);

  useEffect(() => {
    fetchData();
    const intervalId = setInterval(fetchData, pollIntervalMs);
    return () => clearInterval(intervalId);
  }, [fetchData, pollIntervalMs]);

  return (
    <>
      <UnverifiedNote />
      <TrackedPrs items={items} headingLevel="h3" />
    </>
  );
};

export default TrackedPrsCard;
