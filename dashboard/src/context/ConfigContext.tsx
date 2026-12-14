import type { PublicConfigResponse } from '../../../src/types/index.js';
import { type Duration, MS_PER_SECOND } from '../../../src/utils/index.js';

import { createContext, type ReactNode, useContext } from 'react';

export interface DashboardConfig {
  readonly pollIntervalMs: number;
  readonly startupPollIntervalMs: number;
  readonly activityPageSize: number;
  readonly relativeTimeRefreshMs: number;
  readonly activityDefaultDuration: Duration;
}

const ConfigContext = createContext<DashboardConfig | null>(null);

export const toDashboardConfig = (response: PublicConfigResponse): DashboardConfig => ({
  pollIntervalMs: response.dashboardPollIntervalSec * MS_PER_SECOND,
  startupPollIntervalMs: response.dashboardStartupPollIntervalSec * MS_PER_SECOND,
  activityPageSize: response.dashboardActivityPageSize,
  relativeTimeRefreshMs: response.dashboardRelativeTimeRefreshSec * MS_PER_SECOND,
  activityDefaultDuration: response.dashboardActivityDefaultDuration,
});

export const ConfigProvider = ({ config, children }: { config: DashboardConfig; children: ReactNode }) => (
  <ConfigContext.Provider value={config}>{children}</ConfigContext.Provider>
);

export const useDashboardConfig = (): DashboardConfig => {
  const config = useContext(ConfigContext);
  if (config === null) {
    throw new Error('useDashboardConfig must be used inside ConfigProvider');
  }
  return config;
};
