/** @jest-environment jsdom */

import { App } from '../../dashboard/src/index.js';
import { TEST_DASHBOARD_CONFIG } from '../helpers/index.js';

import '@testing-library/jest-dom/jest-globals';
import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { StatusCodes } from 'http-status-codes';

const emptyEvents = { data: [], total: 0, page: 1, pageSize: 50 };
const emptyQueueOrder = { data: [] };

describe('App', () => {
  beforeEach(() => {
    localStorage.clear();
    const responses: Record<string, unknown> = {
      '/api/scheduler-state': {
        lastSchedulerTickAt: new Date().toISOString(),
        nextReviewAvailableAt: null,
        paused: false,
        schedulerState: 'live',
      },
      '/api/events': emptyEvents,
      '/api/activity-list': emptyEvents,
      '/api/queue/order': emptyQueueOrder,
      '/api/event-counts': { detected: 0, enqueued: 0, retriggered: 0, failed: 0 },
      '/api/tracked-prs': { data: [] },
      '/api/startup': { phase: 'ready', detail: null },
      '/api/config': {
        dashboardActivityDefaultDuration: '2d',
        dashboardActivityPageSize: 50,
        dashboardPollIntervalSec: 30,
        dashboardRelativeTimeRefreshSec: 60,
        dashboardStartupPollIntervalSec: 1,
        pauseNotificationInitialDelaySec: 1800,
        pauseNotificationRepeatIntervalSec: 900,
        schedulerStaleThresholdMs: 40_000,
      },
    };
    globalThis.fetch = jest.fn((url: string) =>
      Promise.resolve({
        ok: true,
        status: StatusCodes.OK,
        json: () => Promise.resolve(responses[Object.keys(responses).find((prefix) => url.startsWith(prefix)) ?? url] ?? {}),
      } as Response),
    ) as unknown as typeof fetch;

    Object.defineProperty(globalThis, 'Notification', {
      writable: true,
      configurable: true,
      value: Object.assign(
        jest.fn(() => ({ close: jest.fn() })),
        {
          requestPermission: jest.fn(() => Promise.resolve('denied' as const)),
          permission: 'default',
        },
      ),
    });
  });

  it('renders the logo and title', async () => {
    render(<App config={TEST_DASHBOARD_CONFIG} />);
    expect(screen.getByAltText('Rabbit Maximizer')).toBeInTheDocument();
    expect(screen.getByText('Rabbit Maximizer')).toBeInTheDocument();
    await screen.findByText('No items in queue.');
  });

  it('renders two tab buttons', async () => {
    render(<App config={TEST_DASHBOARD_CONFIG} />);
    expect(screen.getByRole('tab', { name: 'Summary' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Events' })).toBeInTheDocument();
    await screen.findByText('No items in queue.');
  });

  it('renders the footer with GitHub link', async () => {
    render(<App config={TEST_DASHBOARD_CONFIG} />);
    const link = screen.getByText('github.com/couimet/rabbit-maximizer');
    expect(link).toBeInTheDocument();
    expect(link).toHaveAttribute('href', 'https://github.com/couimet/rabbit-maximizer');
    await screen.findByText('No items in queue.');
  });

  it('shows Summary tab content by default', async () => {
    render(<App config={TEST_DASHBOARD_CONFIG} />);
    await waitFor(() => expect(screen.getByText('No items in queue.')).toBeInTheDocument());
  });

  it('switches to Events tab and shows empty state', async () => {
    render(<App config={TEST_DASHBOARD_CONFIG} />);
    fireEvent.click(screen.getByText('Events'));
    await waitFor(() => expect(screen.getByText('No events.')).toBeInTheDocument());
  });

  it('switches back to Summary after visiting another tab', async () => {
    render(<App config={TEST_DASHBOARD_CONFIG} />);
    fireEvent.click(screen.getByText('Events'));
    await waitFor(() => expect(screen.getByText('No events.')).toBeInTheDocument());

    fireEvent.click(screen.getByText('Summary'));
    await waitFor(() => expect(screen.getByText('No items in queue.')).toBeInTheDocument());
  });

  describe('timezone selector', () => {
    it('renders timezone selector with UTC option', async () => {
      render(<App config={TEST_DASHBOARD_CONFIG} />);
      expect(screen.getByText('Timezone:')).toBeInTheDocument();
      expect(screen.getByRole('combobox', { name: 'Timezone:' })).toBeInTheDocument();
      expect(screen.getByText('UTC')).toBeInTheDocument();
      await screen.findByText('No items in queue.');
    });

    it('shows Local option when browser timezone differs from UTC', async () => {
      const localTz = Intl.DateTimeFormat().resolvedOptions().timeZone;
      render(<App config={TEST_DASHBOARD_CONFIG} />);
      if (localTz !== 'UTC') {
        expect(screen.getByText(/^Local \(/)).toBeInTheDocument();
      }
      await screen.findByText('No items in queue.');
    });

    it('shows Local option when detectLocalTimezone returns non-UTC', async () => {
      jest.spyOn(Intl, 'DateTimeFormat').mockReturnValue({
        resolvedOptions: () => ({ timeZone: 'America/New_York' }),
      } as Intl.DateTimeFormat);
      render(<App config={TEST_DASHBOARD_CONFIG} />);
      expect(screen.getByText('Local (America/New_York)')).toBeInTheDocument();
      await screen.findByText('No items in queue.');
    });

    it('persists selection to localStorage', async () => {
      render(<App config={TEST_DASHBOARD_CONFIG} />);
      const select = screen.getByRole('combobox', { name: 'Timezone:' }) as HTMLSelectElement;
      const options = Array.from(select.options).map((opt) => opt.value);
      const newValue = options.find((opt) => opt !== select.value) ?? options[0];
      fireEvent.change(select, { target: { value: newValue } });
      expect(localStorage.getItem('rm-timezone')).toBe(newValue);
      await screen.findByText('No items in queue.');
    });
  });
});
