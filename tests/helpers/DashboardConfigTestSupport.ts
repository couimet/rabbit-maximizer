import type { DashboardConfig } from '../../dashboard/src/index.js';

export const TEST_DASHBOARD_CONFIG: DashboardConfig = {
  pollIntervalMs: 30_000,
  startupPollIntervalMs: 1_000,
  activityPageSize: 50,
  relativeTimeRefreshMs: 60_000,
  activityDefaultDuration: '2d',
};
