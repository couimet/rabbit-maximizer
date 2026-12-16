/** @jest-environment jsdom */

import { ConfigProvider, ErrorProvider, GlobalErrorBanner, StartupProvider, SummaryStats, TimezoneProvider } from '../../dashboard/src/index.js';
import { generateQueueItemResponseData, TEST_DASHBOARD_CONFIG } from '../helpers/index.js';

import '@testing-library/jest-dom/jest-globals';
import { getUniqueString } from '@couimet/dynamic-testing';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { StatusCodes } from 'http-status-codes';
import { type ReactElement } from 'react';

const EVENT_COUNTS = { detected: 8, enqueued: 7, retriggered: 3, failed: 1 };
const ACTIVITY_LIST_RESPONSE = { data: [], total: 0, page: 1, pageSize: 50 };
const PAUSE_ERROR_MESSAGE = 'Pause failed';
const QUEUE_ORDER_ERROR_MESSAGE = 'Queue order unavailable';
const FIRST_MATCH_INDEX = 0;

const recentTick = () => new Date(Date.now() - 5_000).toISOString();

const renderSummaryStats = (ui?: ReactElement, withStartup = false) =>
  render(
    <ConfigProvider config={TEST_DASHBOARD_CONFIG}>
      <TimezoneProvider>
        <ErrorProvider>
          <GlobalErrorBanner />
          {withStartup ? <StartupProvider>{ui ?? <SummaryStats />}</StartupProvider> : (ui ?? <SummaryStats />)}
        </ErrorProvider>
      </TimezoneProvider>
    </ConfigProvider>,
  );

const jsonResponse = (data: unknown) => Promise.resolve({ ok: true, status: StatusCodes.OK, json: () => Promise.resolve(data) } as Response);

const mockApi = (overrides: Record<string, () => Promise<Response>> = {}) => {
  globalThis.fetch = jest.fn((input: RequestInfo | URL) => {
    const url = String(input);
    const override = Object.keys(overrides).find((prefix) => url.startsWith(prefix));
    if (override) return overrides[override]();
    if (url.startsWith('/api/scheduler-state')) {
      return jsonResponse({ lastSchedulerTickAt: recentTick(), nextReviewAvailableAt: null, paused: false, schedulerState: 'live' });
    }
    if (url.startsWith('/api/queue/order')) return jsonResponse({ data: [] });
    if (url.startsWith('/api/activity-list')) return jsonResponse(ACTIVITY_LIST_RESPONSE);
    if (url.startsWith('/api/event-counts')) return jsonResponse(EVENT_COUNTS);
    if (url.startsWith('/api/tracked-prs')) return jsonResponse({ data: [] });
    if (url === '/api/startup') return jsonResponse({ phase: 'ready', detail: null });
    return jsonResponse({});
  }) as unknown as typeof fetch;
};

describe('SummaryStats', () => {
  beforeEach(() => {
    mockApi();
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

  afterEach(() => {
    localStorage.clear();
    globalThis.fetch = undefined as unknown as typeof fetch;
  });

  it('renders the countdown once the scheduler state answers', async () => {
    renderSummaryStats();

    expect(await screen.findByText('Available now')).toBeInTheDocument();
    expect(screen.getByText('Next review')).toBeInTheDocument();
  });

  it('shows a placeholder while the scheduler state fetch is in flight', () => {
    globalThis.fetch = jest.fn(() => new Promise(() => {})) as unknown as typeof fetch;

    renderSummaryStats();

    expect(screen.getByText('Loading scheduler state…')).toBeInTheDocument();
  });

  it('renders the stale banner when the scheduler state is stale', async () => {
    mockApi({
      '/api/scheduler-state': () => jsonResponse({ lastSchedulerTickAt: recentTick(), nextReviewAvailableAt: null, paused: false, schedulerState: 'stale' }),
    });

    renderSummaryStats();

    expect(await screen.findByText('Retry now')).toBeInTheDocument();
    expect(screen.getAllByText(/Scheduler may be down/)[FIRST_MATCH_INDEX]).toBeInTheDocument();
  });

  it('renders no stale banner for the warming and live states', async () => {
    mockApi({
      '/api/scheduler-state': () => jsonResponse({ lastSchedulerTickAt: null, nextReviewAvailableAt: null, paused: false, schedulerState: 'warming' }),
    });

    renderSummaryStats();

    expect(await screen.findByText('Available now')).toBeInTheDocument();
    expect(screen.queryByText(/Scheduler may be down/)).not.toBeInTheDocument();
  });

  it('falls back to an unknown time when a stale state carries no heartbeat', async () => {
    mockApi({
      '/api/scheduler-state': () => jsonResponse({ lastSchedulerTickAt: null, nextReviewAvailableAt: null, paused: false, schedulerState: 'stale' }),
    });

    renderSummaryStats();

    expect(await screen.findByText(/Scheduler may be down — no heartbeat for an unknown time/)).toBeInTheDocument();
  });

  it('renders the queue order from its own endpoint', async () => {
    mockApi({ '/api/queue/order': () => jsonResponse({ data: [generateQueueItemResponseData()] }) });

    renderSummaryStats();

    expect(await screen.findByText('Queue Order — 1 item')).toBeInTheDocument();
  });

  it('reports a queue order fetch failure in the global error banner', async () => {
    mockApi({
      '/api/queue/order': () =>
        Promise.resolve({
          ok: false,
          status: StatusCodes.INTERNAL_SERVER_ERROR,
          json: () => Promise.resolve({ error: QUEUE_ORDER_ERROR_MESSAGE }),
        } as Response),
    });

    renderSummaryStats();

    expect(await screen.findByText(`Queue order: ${QUEUE_ORDER_ERROR_MESSAGE}`)).toBeInTheDocument();
  });

  it('renders the event counts with the vocabulary labels and the family footnote', async () => {
    renderSummaryStats();

    expect(await screen.findByText(String(EVENT_COUNTS.detected))).toBeInTheDocument();
    expect(screen.getByText('Review-limit detected')).toBeInTheDocument();
    expect(screen.getByText('Same labels and family colors as the Events timeline:')).toBeInTheDocument();
  });

  it('refetches the event counts when the duration changes', async () => {
    renderSummaryStats();
    await screen.findByText(String(EVENT_COUNTS.detected));

    const requestedUrls: string[] = [];
    globalThis.fetch = jest.fn((input: RequestInfo | URL) => {
      requestedUrls.push(String(input));
      return jsonResponse({ detected: 42, enqueued: 0, retriggered: 0, failed: 0 });
    }) as unknown as typeof fetch;

    fireEvent.change(screen.getByRole('combobox', { name: 'Events time range' }), { target: { value: '2d' } });

    expect(await screen.findByText('42')).toBeInTheDocument();
    expect(requestedUrls).toContain('/api/event-counts?duration=2d');
  });

  it('renders the tracked PRs from their own endpoint', async () => {
    mockApi({
      '/api/tracked-prs': () =>
        jsonResponse({
          data: [
            {
              repo_full_name: 'owner/repo',
              pr_number: 1,
              title: 'Fix it',
              author_login: 'dev',
              matched_ignore_rule: null,
              last_review_state: null,
              last_coderabbit_review_at: null,
            },
          ],
        }),
    });

    renderSummaryStats();

    expect(await screen.findByText('Tracked PRs — 1')).toBeInTheDocument();
  });

  it('toggles pause and refetches the scheduler state', async () => {
    let paused = false;
    mockApi({
      '/api/scheduler-state': () => jsonResponse({ lastSchedulerTickAt: recentTick(), nextReviewAvailableAt: null, paused, schedulerState: 'live' }),
      '/api/pause': () => {
        paused = true;
        return jsonResponse({ paused: true });
      },
    });

    renderSummaryStats();
    fireEvent.click(await screen.findByText('Pause'));

    expect(await screen.findByText('Resume')).toBeInTheDocument();
    expect(globalThis.fetch).toHaveBeenCalledWith('/api/pause', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paused: true }),
    });
  });

  it('reports a pause toggle failure', async () => {
    mockApi({
      '/api/pause': () =>
        Promise.resolve({ ok: false, status: StatusCodes.INTERNAL_SERVER_ERROR, json: () => Promise.resolve({ error: PAUSE_ERROR_MESSAGE }) } as Response),
    });

    renderSummaryStats();
    fireEvent.click(await screen.findByText('Pause'));

    expect(await screen.findByText(`Summary: ${PAUSE_ERROR_MESSAGE}`)).toBeInTheDocument();
    expect(screen.getByText('Pause')).toBeInTheDocument();
  });

  it('marks the sections unverified while the startup phase is starting', async () => {
    mockApi({ '/api/startup': () => jsonResponse({ phase: 'starting', detail: null }) });

    renderSummaryStats(<SummaryStats />, true);

    await waitFor(() => expect(screen.getAllByText('Unverified: the backend has not finished its first scan.')[FIRST_MATCH_INDEX]).toBeInTheDocument());
  });

  it('orders the sections from top to bottom', async () => {
    mockApi();
    renderSummaryStats();
    await screen.findByText('Available now');

    const headings = screen.getAllByRole('heading').map((node) => node.firstChild?.textContent);

    expect(headings).toStrictEqual(['Summary', 'Queue Order — ', 'Activity List — ', 'Events — ', 'Tracked PRs — ']);
  });

  it('renders the countdown text when the cooldown is in the future', async () => {
    const target = new Date(Date.now() + 90_000);
    mockApi({
      '/api/scheduler-state': () =>
        jsonResponse({ lastSchedulerTickAt: recentTick(), nextReviewAvailableAt: target.toISOString(), paused: false, schedulerState: 'live' }),
    });

    renderSummaryStats();

    expect(await screen.findByText('Next review')).toBeInTheDocument();
    expect(screen.queryByText('Available now')).not.toBeInTheDocument();
  });

  it('keeps the last known scheduler state when a later poll fails', async () => {
    let callCount = 0;
    mockApi({
      '/api/scheduler-state': () => {
        callCount += 1;
        if (callCount === 1) {
          return jsonResponse({ lastSchedulerTickAt: recentTick(), nextReviewAvailableAt: null, paused: true, schedulerState: 'live' });
        }
        return Promise.resolve({ ok: false, status: StatusCodes.INTERNAL_SERVER_ERROR, json: () => Promise.resolve({ error: getUniqueString() }) } as Response);
      },
    });

    renderSummaryStats();
    const resumeButton = await screen.findByText('Resume');

    fireEvent.click(resumeButton);

    await waitFor(() => expect(screen.getByText(/Scheduler: /)).toBeInTheDocument());
  });
});
