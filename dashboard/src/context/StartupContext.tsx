import type { StartupStatusResponse } from '../../../src/types/index.js';
import { fetchStartupStatus } from '../api.js';

import { useDashboardConfig } from './ConfigContext.js';

import { createContext, type ReactNode, useContext, useEffect, useState } from 'react';

const SETTLED_STATUS: StartupStatusResponse = { phase: 'ready', detail: null };

const StartupContext = createContext<StartupStatusResponse>(SETTLED_STATUS);

export const StartupProvider = ({ children }: { children: ReactNode }) => {
  const [status, setStatus] = useState<StartupStatusResponse>(SETTLED_STATUS);
  const { startupPollIntervalMs: pollIntervalMs } = useDashboardConfig();

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const poll = (): void => {
      fetchStartupStatus()
        .then((next) => {
          if (cancelled) return;
          setStatus(next);
          if (next.phase === 'starting') {
            timer = setTimeout(poll, pollIntervalMs);
          }
        })
        .catch(() => {
          // The backend answers the route as soon as it listens; a failed poll
          // means it is still unreachable, so the banner stays up and we retry.
          if (cancelled) return;
          timer = setTimeout(poll, pollIntervalMs);
        });
    };

    poll();
    return () => {
      cancelled = true;
      if (timer !== null) clearTimeout(timer);
    };
  }, [pollIntervalMs]);

  return <StartupContext.Provider value={status}>{children}</StartupContext.Provider>;
};

export const useStartupPhase = (): StartupStatusResponse => useContext(StartupContext);
