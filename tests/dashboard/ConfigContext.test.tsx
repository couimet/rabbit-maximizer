/** @jest-environment jsdom */

import { ConfigProvider, toDashboardConfig, useDashboardConfig } from '../../dashboard/src/index.js';
import type { PublicConfigResponse } from '../../src/types/index.js';
import { MS_PER_SECOND } from '../../src/utils/index.js';
import { TEST_DASHBOARD_CONFIG } from '../helpers/index.js';

import '@testing-library/jest-dom/jest-globals';
import { describe, expect, it } from '@jest/globals';
import { render, renderHook, screen } from '@testing-library/react';

const POLL_INTERVAL_SEC = 12;
const STARTUP_POLL_INTERVAL_SEC = 2;
const ACTIVITY_PAGE_SIZE = 25;
const RELATIVE_TIME_REFRESH_SEC = 45;
const ACTIVITY_DEFAULT_DURATION = '1w';
const CONFIG_RESPONSE: PublicConfigResponse = {
  dashboardActivityDefaultDuration: ACTIVITY_DEFAULT_DURATION,
  dashboardActivityPageSize: ACTIVITY_PAGE_SIZE,
  dashboardPollIntervalSec: POLL_INTERVAL_SEC,
  dashboardRelativeTimeRefreshSec: RELATIVE_TIME_REFRESH_SEC,
  dashboardStartupPollIntervalSec: STARTUP_POLL_INTERVAL_SEC,
  pauseNotificationInitialDelaySec: 1800,
  pauseNotificationRepeatIntervalSec: 900,
  schedulerStaleThresholdMs: 40_000,
};
const EXPECTED_DASHBOARD_CONFIG = {
  pollIntervalMs: POLL_INTERVAL_SEC * MS_PER_SECOND,
  startupPollIntervalMs: STARTUP_POLL_INTERVAL_SEC * MS_PER_SECOND,
  activityPageSize: ACTIVITY_PAGE_SIZE,
  relativeTimeRefreshMs: RELATIVE_TIME_REFRESH_SEC * MS_PER_SECOND,
  activityDefaultDuration: ACTIVITY_DEFAULT_DURATION,
};

const Probe = () => {
  const config = useDashboardConfig();
  return (
    <div>{`${config.pollIntervalMs}/${config.startupPollIntervalMs}/${config.activityPageSize}/${config.relativeTimeRefreshMs}/${config.activityDefaultDuration}`}</div>
  );
};

const TEST_LABEL = `${TEST_DASHBOARD_CONFIG.pollIntervalMs}/${TEST_DASHBOARD_CONFIG.startupPollIntervalMs}/${TEST_DASHBOARD_CONFIG.activityPageSize}/${TEST_DASHBOARD_CONFIG.relativeTimeRefreshMs}/${TEST_DASHBOARD_CONFIG.activityDefaultDuration}`;

describe('toDashboardConfig', () => {
  it('converts the public config response to dashboard timings', () => {
    expect(toDashboardConfig(CONFIG_RESPONSE)).toStrictEqual(EXPECTED_DASHBOARD_CONFIG);
  });
});

describe('ConfigProvider', () => {
  it('provides the dashboard config to its children', () => {
    render(
      <ConfigProvider config={TEST_DASHBOARD_CONFIG}>
        <Probe />
      </ConfigProvider>,
    );

    expect(screen.getByText(TEST_LABEL)).toBeInTheDocument();
  });

  it('throws when useDashboardConfig runs outside a ConfigProvider', () => {
    expect(() => renderHook(() => useDashboardConfig())).toThrow('useDashboardConfig must be used inside ConfigProvider');
  });
});
