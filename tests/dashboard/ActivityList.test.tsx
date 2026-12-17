/** @jest-environment jsdom */

import { ActivityList, ConfigProvider, ErrorProvider, GlobalErrorBanner } from '../../dashboard/src/index.js';
import { MS_PER_DAY } from '../../src/utils/index.js';
import { generateQueueItemResponseData, generateReviewRef, TEST_DASHBOARD_CONFIG } from '../helpers/index.js';

import '@testing-library/jest-dom/jest-globals';
import { getUuid } from '@couimet/dynamic-testing';
import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { StatusCodes } from 'http-status-codes';
import { type ReactElement, StrictMode } from 'react';

const EMPTY_TOTAL = 0;
const FIRST_PAGE = 1;
const PAGE_SIZE = 50;
const RUN_ID = getUuid();
const SOURCE_COMMENT_URL = 'https://github.com/owner/repo/pull/1#issuecomment-1';
const ACTIVITY_LIST_RESPONSE = { data: [], total: EMPTY_TOTAL, page: FIRST_PAGE, pageSize: PAGE_SIZE };

const mockActivityListEndpoint = (data: Record<string, unknown> = ACTIVITY_LIST_RESPONSE) => {
  globalThis.fetch = jest.fn((url: string) => {
    if (typeof url === 'string' && url.includes('/activity-list')) {
      return Promise.resolve({ ok: true, status: StatusCodes.OK, json: () => Promise.resolve(data) } as Response);
    }
    return Promise.reject(new Error('Unexpected fetch: ' + url));
  }) as unknown as typeof fetch;
};

/** @testFixture */
const makeItem = (over: Record<string, unknown> = {}) =>
  generateQueueItemResponseData({
    status: 'retriggered',
    retrigger_comment_url: generateReviewRef().commentUrl,
    review_count: 0,
    retrigger_count: 0,
    last_activity_at: new Date().toISOString(),
    ...over,
  } as Record<string, unknown>);

/** @testFixture */
const mockRequeueEndpoint = (items: Record<string, unknown>[], requeueResult: () => Promise<Response>) => {
  globalThis.fetch = jest.fn((url: string) => {
    if (typeof url === 'string' && url.includes('/activity-list')) {
      return Promise.resolve({
        ok: true,
        status: StatusCodes.OK,
        json: () => Promise.resolve({ data: items, total: items.length, page: FIRST_PAGE, pageSize: PAGE_SIZE }),
      } as Response);
    }
    if (typeof url === 'string' && url.includes('/requeue')) {
      return requeueResult();
    }
    return Promise.reject(new Error('Unexpected fetch: ' + url));
  }) as unknown as typeof fetch;
};

const renderActivityList = (ui?: ReactElement) =>
  render(
    <ConfigProvider config={TEST_DASHBOARD_CONFIG}>
      <ErrorProvider>
        <GlobalErrorBanner />
        {ui ?? <ActivityList schedulerStale={false} lastSchedulerTickAt={null} />}
      </ErrorProvider>
    </ConfigProvider>,
  );

describe('ActivityList', () => {
  afterEach(() => {
    jest.useRealTimers();
    localStorage.clear();
  });

  describe('loading', () => {
    it('shows loading text while fetch is in-flight', () => {
      globalThis.fetch = jest.fn(() => new Promise(() => {})) as unknown as typeof fetch;
      renderActivityList();
      expect(screen.getByText('Loading activity list…')).toBeInTheDocument();
    });
  });

  describe('data', () => {
    it('renders activity list items in the table', async () => {
      const item = makeItem();
      mockActivityListEndpoint({ data: [item], total: 1, page: 1, pageSize: PAGE_SIZE });
      renderActivityList();

      await waitFor(() => expect(screen.getByText(item.pr_title + ' (#' + item.pr_number + ')')).toBeInTheDocument());
      expect(screen.getByText('by ' + item.author_login)).toBeInTheDocument();
    });

    it('keeps API row order and shows each row last_activity_at', async () => {
      jest.useFakeTimers();
      const fixedNow = new Date('2026-07-01T12:00:00.000Z');
      jest.setSystemTime(fixedNow);
      const olderItem = makeItem({ pr_number: 111, last_activity_at: '2026-07-01T10:00:00.000Z' });
      const newerItem = makeItem({ pr_number: 222, last_activity_at: '2026-07-01T11:55:00.000Z' });
      mockActivityListEndpoint({ data: [olderItem, newerItem], total: 2, page: FIRST_PAGE, pageSize: PAGE_SIZE });
      renderActivityList();

      await waitFor(() => expect(screen.getByText(olderItem.pr_title + ' (#' + olderItem.pr_number + ')')).toBeInTheDocument());

      const rows = screen.getAllByRole('row');
      expect(rows).toHaveLength(3);
      expect(within(rows[1]).getByText(olderItem.pr_title + ' (#' + olderItem.pr_number + ')')).toBeInTheDocument();
      expect(within(rows[1]).getByText('2h ago')).toBeInTheDocument();
      expect(within(rows[2]).getByText(newerItem.pr_title + ' (#' + newerItem.pr_number + ')')).toBeInTheDocument();
      expect(within(rows[2]).getByText('5m ago')).toBeInTheDocument();
    });

    it('shows empty message when no items exist', async () => {
      mockActivityListEndpoint();
      renderActivityList();

      await waitFor(() => expect(screen.getByText('No activity in this time window.')).toBeInTheDocument());
    });

    it('links PR number to retrigger_comment_url when available', async () => {
      const item = makeItem();
      mockActivityListEndpoint({ data: [item], total: 1, page: 1, pageSize: PAGE_SIZE });
      renderActivityList();

      await waitFor(() => expect(screen.getByText(item.pr_title + ' (#' + item.pr_number + ')')).toBeInTheDocument());
      const link = screen.getByText(item.pr_title + ' (#' + item.pr_number + ')').closest('a');
      expect(link).toHaveAttribute('href', item.retrigger_comment_url);
    });

    it('links PR number to generic PR URL when retrigger_comment_url is absent', async () => {
      const item = makeItem({ retrigger_comment_url: undefined });
      mockActivityListEndpoint({ data: [item], total: 1, page: 1, pageSize: PAGE_SIZE });
      renderActivityList();

      await waitFor(() => expect(screen.getByText(item.pr_title + ' (#' + item.pr_number + ')')).toBeInTheDocument());
      const link = screen.getByText(item.pr_title + ' (#' + item.pr_number + ')').closest('a');
      expect(link).toHaveAttribute('href', `https://github.com/${item.repo_full_name}/pull/${item.pr_number}`);
    });

    it('renders the repo as its own link to the repository', async () => {
      const item = makeItem();
      mockActivityListEndpoint({ data: [item], total: 1, page: 1, pageSize: PAGE_SIZE });
      renderActivityList();

      await waitFor(() => expect(screen.getByText(item.pr_title + ' (#' + item.pr_number + ')')).toBeInTheDocument());
      const repoLink = screen.getByRole('link', { name: item.repo_full_name });
      expect(repoLink).toHaveAttribute('href', `https://github.com/${item.repo_full_name}`);
      expect(repoLink).toHaveAttribute('target', '_blank');
    });

    it('shows the run token next to the PR link when the item carries a run id', async () => {
      const item = makeItem({ run_id: RUN_ID });
      mockActivityListEndpoint({ data: [item], total: 1, page: 1, pageSize: PAGE_SIZE });
      renderActivityList();

      await waitFor(() => expect(screen.getByText(`run=${RUN_ID}`)).toBeInTheDocument());
    });

    it('omits the run token when the item has no run id', async () => {
      const item = makeItem({ run_id: null });
      mockActivityListEndpoint({ data: [item], total: 1, page: 1, pageSize: PAGE_SIZE });
      renderActivityList();

      await waitFor(() => expect(screen.getByText('by ' + item.author_login)).toBeInTheDocument());
      expect(screen.queryByText(/^run=/)).not.toBeInTheDocument();
    });

    it('shows CodeRabbit: completed analysis pill when the server status is review_completed', async () => {
      const item = makeItem({
        status: 'resolved',
        resolution: 'review_completed',
        activity_status: { state: 'review_completed', link_url: null, source_badge: null },
      });
      mockActivityListEndpoint({ data: [item], total: 1, page: 1, pageSize: PAGE_SIZE });
      renderActivityList();

      await waitFor(() => expect(screen.getByText('CodeRabbit: completed analysis')).toBeInTheDocument());
    });

    it('shows CodeRabbit: completed analysis pill when status is resolved and resolution is absent', async () => {
      const item = makeItem({
        status: 'resolved',
        activity_status: { state: 'review_completed', link_url: null, source_badge: null },
      });
      mockActivityListEndpoint({ data: [item], total: 1, page: 1, pageSize: PAGE_SIZE });
      renderActivityList();

      await waitFor(() => expect(screen.getByText('CodeRabbit: completed analysis')).toBeInTheDocument());
    });

    it('shows Unknown pill for the server unknown status', async () => {
      const item = makeItem({ status: 'resolved', resolution: 'custom_reason', activity_status: { state: 'unknown', link_url: null, source_badge: null } });
      mockActivityListEndpoint({ data: [item], total: 1, page: 1, pageSize: PAGE_SIZE });
      renderActivityList();

      await waitFor(() => expect(screen.getByText('Unknown')).toBeInTheDocument());
    });

    it('shows PR merged pill when a resolved item has pr_state merged with stale_comment resolution', async () => {
      const item = makeItem({
        status: 'resolved',
        resolution: 'stale_comment',
        pr_state: 'merged',
        activity_status: { state: 'pr_merged', link_url: null, source_badge: null },
      });
      mockActivityListEndpoint({ data: [item], total: 1, page: 1, pageSize: PAGE_SIZE });
      renderActivityList();

      await waitFor(() => expect(screen.getByText('PR merged')).toBeInTheDocument());
    });

    it('shows Stale comment pill when a resolved item has stale_comment resolution and the PR is not merged', async () => {
      const item = makeItem({
        status: 'resolved',
        resolution: 'stale_comment',
        pr_state: 'open',
        activity_status: { state: 'stale_comment', link_url: null, source_badge: null },
      });
      mockActivityListEndpoint({ data: [item], total: 1, page: 1, pageSize: PAGE_SIZE });
      renderActivityList();

      await waitFor(() => expect(screen.getByText('Stale comment')).toBeInTheDocument());
    });

    it('shows Queued pill for a pending item and keeps the source comment link', async () => {
      const item = makeItem({
        status: 'pending',
        activity_status: { state: 'pending', link_url: SOURCE_COMMENT_URL, source_badge: { kind: 'rate_limit' } },
      });
      mockActivityListEndpoint({ data: [item], total: 1, page: 1, pageSize: PAGE_SIZE });
      renderActivityList();

      const link = await screen.findByRole('link', { name: 'Queued' });
      expect(link).toHaveAttribute('href', SOURCE_COMMENT_URL);
      expect(screen.queryByText('CodeRabbit review-limited')).not.toBeInTheDocument();
    });

    it('shows Awaiting CodeRabbit review pill without an acknowledgement', async () => {
      const item = makeItem({
        status: 'retriggered',
        activity_status: { state: 'awaiting_review', link_url: SOURCE_COMMENT_URL, source_badge: { kind: 'rate_limit' } },
      });
      mockActivityListEndpoint({ data: [item], total: 1, page: 1, pageSize: PAGE_SIZE });
      renderActivityList();

      await waitFor(() => expect(screen.getByText('Awaiting CodeRabbit review')).toBeInTheDocument());
    });

    it('shows CodeRabbit: review in progress pill after an acknowledgement', async () => {
      const item = makeItem({
        status: 'retriggered',
        activity_status: { state: 'review_in_progress', link_url: SOURCE_COMMENT_URL, source_badge: { kind: 'skip' } },
      });
      mockActivityListEndpoint({ data: [item], total: 1, page: 1, pageSize: PAGE_SIZE });
      renderActivityList();

      await waitFor(() => expect(screen.getByText('CodeRabbit: review in progress')).toBeInTheDocument());
    });

    it('shows the source badge text for every source kind', async () => {
      const items = [
        makeItem({
          pr_number: 111,
          status: 'pending',
          activity_status: { state: 'pending', link_url: SOURCE_COMMENT_URL, source_badge: { kind: 'rate_limit' } },
        }),
        makeItem({
          pr_number: 112,
          status: 'pending',
          activity_status: { state: 'pending', link_url: SOURCE_COMMENT_URL, source_badge: { kind: 'skip' } },
        }),
        makeItem({
          pr_number: 113,
          status: 'pending',
          activity_status: { state: 'pending', link_url: SOURCE_COMMENT_URL, source_badge: { kind: 'refused' } },
        }),
        makeItem({
          pr_number: 114,
          status: 'pending',
          activity_status: { state: 'pending', link_url: SOURCE_COMMENT_URL, source_badge: { kind: 'head_drift' } },
        }),
        makeItem({
          pr_number: 115,
          status: 'pending',
          activity_status: { state: 'pending', link_url: SOURCE_COMMENT_URL, source_badge: { kind: 'comment_gone' } },
        }),
        makeItem({
          pr_number: 116,
          status: 'pending',
          activity_status: { state: 'pending', link_url: SOURCE_COMMENT_URL, source_badge: { kind: 'unknown' } },
        }),
      ];
      mockActivityListEndpoint({ data: items, total: items.length, page: FIRST_PAGE, pageSize: PAGE_SIZE });
      renderActivityList();

      await waitFor(() => expect(screen.getAllByText('rate limit')).toHaveLength(1));
      expect(screen.getByText('skip')).toBeInTheDocument();
      expect(screen.getByText('refused')).toBeInTheDocument();
      expect(screen.getByText('head drift')).toBeInTheDocument();
      expect(screen.getByText('comment gone')).toBeInTheDocument();
      expect(screen.getByText('unknown')).toBeInTheDocument();
    });

    it('appends the remaining cooldown to a pending source badge', async () => {
      jest.useFakeTimers();
      const fixedNow = new Date('2026-07-01T12:00:00.000Z');
      jest.setSystemTime(fixedNow);
      const cooldownUntil = new Date(fixedNow.getTime() + 41 * 60_000 + 30_000).toISOString();
      const item = makeItem({
        status: 'pending',
        activity_status: { state: 'pending', link_url: SOURCE_COMMENT_URL, source_badge: { kind: 'rate_limit', cooldown_until: cooldownUntil } },
      });
      mockActivityListEndpoint({ data: [item], total: 1, page: FIRST_PAGE, pageSize: PAGE_SIZE });
      renderActivityList();

      await waitFor(() => expect(screen.getByText('rate limit · 41m')).toBeInTheDocument());
    });

    it('shows no source badge on a resolved row', async () => {
      const item = makeItem({
        status: 'resolved',
        resolution: 'skipped',
        activity_status: { state: 'skipped', link_url: SOURCE_COMMENT_URL, source_badge: null },
      });
      mockActivityListEndpoint({ data: [item], total: 1, page: FIRST_PAGE, pageSize: PAGE_SIZE });
      renderActivityList();

      await waitFor(() => expect(screen.getByText('Skipped')).toBeInTheDocument());
      expect(document.querySelector('.source-badge')).toBeNull();
    });
  });

  describe('load more', () => {
    it('shows load more button when there are more items', async () => {
      const item = makeItem();
      mockActivityListEndpoint({ data: [item], total: 60, page: 1, pageSize: PAGE_SIZE });
      renderActivityList();

      await waitFor(() => expect(screen.getByText('Load more (59 remaining)')).toBeInTheDocument());
    });

    it('does not show load more button when all items loaded', async () => {
      const item = makeItem();
      mockActivityListEndpoint({ data: [item], total: 1, page: 1, pageSize: PAGE_SIZE });
      renderActivityList();

      await waitFor(() => expect(screen.getByText(item.pr_title + ' (#' + item.pr_number + ')')).toBeInTheDocument());
      expect(screen.queryByText(/Load more/)).not.toBeInTheDocument();
    });

    it('appends items when load more is clicked', async () => {
      const item1 = makeItem({ pr_number: 111 });
      const item2 = makeItem({ pr_number: 222 });
      const page2Data = { data: [item2], total: 60, page: 2, pageSize: PAGE_SIZE };

      globalThis.fetch = jest.fn((url: string) => {
        if (typeof url === 'string' && url.includes('/activity-list')) {
          if (url.includes('page=2')) {
            return Promise.resolve({ ok: true, status: StatusCodes.OK, json: () => Promise.resolve(page2Data) } as Response);
          }
          return Promise.resolve({
            ok: true,
            status: StatusCodes.OK,
            json: () => Promise.resolve({ data: [item1], total: 60, page: 1, pageSize: PAGE_SIZE }),
          } as Response);
        }
        return Promise.reject(new Error('Unexpected fetch'));
      }) as unknown as typeof fetch;

      renderActivityList();

      await waitFor(() => expect(screen.getByText(item1.pr_title + ' (#' + item1.pr_number + ')')).toBeInTheDocument());
      fireEvent.click(screen.getByText('Load more (59 remaining)'));

      await waitFor(() => expect(screen.getByText(item2.pr_title + ' (#' + item2.pr_number + ')')).toBeInTheDocument());
      expect(screen.getByText(item1.pr_title + ' (#' + item1.pr_number + ')')).toBeInTheDocument();
    });
  });

  describe('no show resolved toggle', () => {
    it('does not include show resolved checkbox', async () => {
      mockActivityListEndpoint();
      renderActivityList();

      await waitFor(() => expect(screen.getByText('No activity in this time window.')).toBeInTheDocument());
      expect(screen.queryByLabelText('Show resolved')).not.toBeInTheDocument();
    });
  });

  describe('error', () => {
    it('shows error message when fetch fails and no data is loaded', async () => {
      globalThis.fetch = jest.fn(() => Promise.reject(new Error('Network error'))) as unknown as typeof fetch;
      renderActivityList();

      await waitFor(() => expect(screen.getByText('Activity list: Network error')).toBeInTheDocument());
    });

    it('shows error message when duration change triggers a failed fetch with no existing data', async () => {
      const item = makeItem();
      mockActivityListEndpoint({ data: [item], total: 1, page: 1, pageSize: PAGE_SIZE });
      renderActivityList();

      await waitFor(() => expect(screen.getByText(item.pr_title + ' (#' + item.pr_number + ')')).toBeInTheDocument());

      globalThis.fetch = jest.fn(() => Promise.reject(new Error('Refresh failed'))) as unknown as typeof fetch;

      fireEvent.change(screen.getByRole('combobox', { name: 'Activity time range' }), { target: { value: '24h' } });

      await waitFor(() => expect(screen.getByText('Activity list: Refresh failed')).toBeInTheDocument());
    });
  });

  describe('time range picker', () => {
    it('renders with default 2d duration', async () => {
      mockActivityListEndpoint();
      renderActivityList();

      await waitFor(() => {
        const select = screen.getByRole('combobox', { name: 'Activity time range' }) as HTMLSelectElement;
        expect(select.value).toBe('2d');
      });
    });

    it('uses the configured default duration and page size', async () => {
      jest.useFakeTimers();
      const fixedNow = new Date('2026-07-01T12:00:00.000Z');
      jest.setSystemTime(fixedNow);
      const configuredPageSize = 25;
      mockActivityListEndpoint();

      render(
        <ConfigProvider config={{ ...TEST_DASHBOARD_CONFIG, activityDefaultDuration: '1w', activityPageSize: configuredPageSize }}>
          <ErrorProvider>
            <GlobalErrorBanner />
            <ActivityList schedulerStale={false} lastSchedulerTickAt={null} />
          </ErrorProvider>
        </ConfigProvider>,
      );

      const expectedSince = new Date(fixedNow.getTime() - 7 * MS_PER_DAY).toISOString();
      await waitFor(() => {
        const select = screen.getByRole('combobox', { name: 'Activity time range' }) as HTMLSelectElement;
        expect(select.value).toBe('1w');
      });
      expect(globalThis.fetch).toHaveBeenCalledWith(
        `/api/activity-list?since=${encodeURIComponent(expectedSince)}&page=1&pageSize=${configuredPageSize}`,
        undefined,
      );
    });
  });

  describe('edge cases', () => {
    it('shows em dash when last_activity_at is missing', async () => {
      const item = makeItem({ status: 'retriggered', last_activity_at: null });
      mockActivityListEndpoint({ data: [item], total: 1, page: 1, pageSize: PAGE_SIZE });
      renderActivityList();

      await waitFor(() => expect(screen.getByText('—')).toBeInTheDocument());
    });

    it('shows refresh error banner when poll fails with existing data', async () => {
      jest.useFakeTimers();
      const item = makeItem();

      let callCount = 0;
      globalThis.fetch = jest.fn((url: string) => {
        if (typeof url === 'string' && url.includes('/activity-list')) {
          callCount++;
          if (callCount === 1) {
            return Promise.resolve({
              ok: true,
              status: StatusCodes.OK,
              json: () => Promise.resolve({ data: [item], total: 1, page: 1, pageSize: PAGE_SIZE }),
            } as Response);
          }
          return Promise.reject(new Error('Poll failed'));
        }
        return Promise.reject(new Error('Unexpected fetch'));
      }) as unknown as typeof fetch;

      renderActivityList();

      await waitFor(() => expect(screen.getByText(item.pr_title + ' (#' + item.pr_number + ')')).toBeInTheDocument());

      act(() => {
        jest.advanceTimersByTime(60_000);
      });

      await waitFor(() => expect(screen.getByText('Activity list: Poll failed')).toBeInTheDocument());
      expect(screen.getByText(item.pr_title + ' (#' + item.pr_number + ')')).toBeInTheDocument();
    });
  });

  describe('mark resolved', () => {
    it('optimistically removes item from the list on click', async () => {
      const item = makeItem();
      globalThis.fetch = jest.fn((url: string, _init?: RequestInit) => {
        if (typeof url === 'string' && url.includes('/activity-list')) {
          return Promise.resolve({
            ok: true,
            status: StatusCodes.OK,
            json: () => Promise.resolve({ data: [item], total: 1, page: 1, pageSize: 50 }),
          } as Response);
        }
        if (typeof url === 'string' && url.includes('/mark-reviewed')) {
          return Promise.resolve({ ok: true, status: StatusCodes.OK, json: () => Promise.resolve({ ok: true }) } as Response);
        }
        return Promise.reject(new Error('Unexpected fetch'));
      }) as unknown as typeof fetch;

      renderActivityList();

      await waitFor(() => expect(screen.getByText(item.pr_title + ' (#' + item.pr_number + ')')).toBeInTheDocument());

      fireEvent.click(screen.getByTitle('Mark as resolved'));

      await waitFor(() => expect(screen.queryByText(item.pr_title + ' (#' + item.pr_number + ')')).not.toBeInTheDocument());
    });

    it('restores items on mark-resolved API failure', async () => {
      const item = makeItem();
      globalThis.fetch = jest.fn((url: string, _init?: RequestInit) => {
        if (typeof url === 'string' && url.includes('/activity-list')) {
          return Promise.resolve({
            ok: true,
            status: StatusCodes.OK,
            json: () => Promise.resolve({ data: [item], total: 1, page: 1, pageSize: 50 }),
          } as Response);
        }
        if (typeof url === 'string' && url.includes('/mark-reviewed')) {
          return Promise.reject(new Error('API error'));
        }
        return Promise.reject(new Error('Unexpected fetch'));
      }) as unknown as typeof fetch;

      renderActivityList();

      await waitFor(() => expect(screen.getByText(item.pr_title + ' (#' + item.pr_number + ')')).toBeInTheDocument());

      fireEvent.click(screen.getByTitle('Mark as resolved'));

      await waitFor(() => expect(screen.getByText(item.pr_title + ' (#' + item.pr_number + ')')).toBeInTheDocument());
    });
  });

  describe('requeue', () => {
    it('shows the re-queue control on an item resolved as a permanent refusal', async () => {
      const item = makeItem({
        status: 'resolved',
        resolution: 'permanently_refused',
        activity_status: { state: 'permanently_refused', link_url: SOURCE_COMMENT_URL, source_badge: null },
      });
      mockActivityListEndpoint({ data: [item], total: 1, page: FIRST_PAGE, pageSize: PAGE_SIZE });
      renderActivityList();

      await waitFor(() => expect(screen.getByText('CodeRabbit refused permanently')).toBeInTheDocument());
      expect(screen.getByLabelText('Re-queue PR')).toBeInTheDocument();
      expect(screen.queryByTitle('Mark as resolved')).not.toBeInTheDocument();
    });

    it('shows the re-queue control on an item resolved as excluded', async () => {
      const item = makeItem({
        status: 'resolved',
        resolution: 'excluded',
        activity_status: { state: 'excluded', link_url: SOURCE_COMMENT_URL, source_badge: null },
      });
      mockActivityListEndpoint({ data: [item], total: 1, page: FIRST_PAGE, pageSize: PAGE_SIZE });
      renderActivityList();

      await waitFor(() => expect(screen.getByText('Excluded by ignore rule')).toBeInTheDocument());
      expect(screen.getByLabelText('Re-queue PR')).toBeInTheDocument();
      expect(screen.queryByTitle('Mark as resolved')).not.toBeInTheDocument();
    });

    it('omits the re-queue control when the item resolved any other way', async () => {
      const item = makeItem({
        status: 'resolved',
        resolution: 'review_completed',
        activity_status: { state: 'review_completed', link_url: null, source_badge: null },
      });
      mockActivityListEndpoint({ data: [item], total: 1, page: FIRST_PAGE, pageSize: PAGE_SIZE });
      renderActivityList();

      await waitFor(() => expect(screen.getByText('CodeRabbit: completed analysis')).toBeInTheDocument());
      expect(screen.queryByLabelText('Re-queue PR')).not.toBeInTheDocument();
    });

    it('asks for confirmation and sends nothing when the operator cancels', async () => {
      const item = makeItem({
        status: 'resolved',
        resolution: 'permanently_refused',
        activity_status: { state: 'permanently_refused', link_url: SOURCE_COMMENT_URL, source_badge: null },
      });
      mockActivityListEndpoint({ data: [item], total: 1, page: FIRST_PAGE, pageSize: PAGE_SIZE });
      renderActivityList();

      await waitFor(() => expect(screen.getByText('CodeRabbit refused permanently')).toBeInTheDocument());
      fireEvent.click(screen.getByLabelText('Re-queue PR'));

      expect(
        screen.getByText(
          'Re-queue this PR? Re-queue only after the refusal cause or the ignore rule is cleared; the scheduler requests another review on a later tick.',
        ),
      ).toBeInTheDocument();

      fireEvent.click(screen.getByText('Cancel'));

      expect(screen.queryByText(/refusal cause/)).not.toBeInTheDocument();
      expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    });

    it('posts the re-queue and returns the row to pending', async () => {
      const item = makeItem({
        status: 'resolved',
        resolution: 'permanently_refused',
        activity_status: { state: 'permanently_refused', link_url: SOURCE_COMMENT_URL, source_badge: null },
      });
      const otherItem = makeItem({ status: 'retriggered' });
      mockRequeueEndpoint([item, otherItem], () =>
        Promise.resolve({ ok: true, status: StatusCodes.OK, json: () => Promise.resolve({ ok: true }) } as Response),
      );
      renderActivityList();

      await waitFor(() => expect(screen.getByText('CodeRabbit refused permanently')).toBeInTheDocument());
      fireEvent.click(screen.getByLabelText('Re-queue PR'));
      fireEvent.click(screen.getByText('Re-queue'));

      await waitFor(() => expect(globalThis.fetch).toHaveBeenCalledWith(`/api/queue/${item.uuid as string}/requeue`, { method: 'POST' }));
      await waitFor(() => expect(screen.getAllByTitle('Mark as resolved')).toHaveLength(2));
      expect(screen.queryByText('CodeRabbit refused permanently')).not.toBeInTheDocument();
      expect(screen.queryByLabelText('Re-queue PR')).not.toBeInTheDocument();
    });

    it('reports the failure and refetches the row when the re-queue call fails', async () => {
      const item = makeItem({
        status: 'resolved',
        resolution: 'permanently_refused',
        activity_status: { state: 'permanently_refused', link_url: SOURCE_COMMENT_URL, source_badge: null },
      });
      mockRequeueEndpoint([item], () => Promise.reject(new Error('API error')));
      renderActivityList();

      await waitFor(() => expect(screen.getByText('CodeRabbit refused permanently')).toBeInTheDocument());
      fireEvent.click(screen.getByLabelText('Re-queue PR'));
      fireEvent.click(screen.getByText('Re-queue'));

      await waitFor(() => expect(screen.getByText('Activity list: API error')).toBeInTheDocument());
      await waitFor(() => expect(screen.getByText('CodeRabbit refused permanently')).toBeInTheDocument());
    });
  });

  describe('cleanup', () => {
    it('loads data after StrictMode double-invoke', async () => {
      mockActivityListEndpoint();
      renderActivityList(
        <StrictMode>
          <ActivityList schedulerStale={false} lastSchedulerTickAt={null} />
        </StrictMode>,
      );
      await waitFor(() => expect(screen.getByText('No activity in this time window.')).toBeInTheDocument());
    });

    it('cleans up intervals on unmount', () => {
      mockActivityListEndpoint();
      const { unmount } = renderActivityList();
      unmount();
    });
  });

  describe('stale banner', () => {
    it('shows stale banner when schedulerStale is true and items are present', async () => {
      const item = makeItem();
      mockActivityListEndpoint({ data: [item], total: 1, page: 1, pageSize: PAGE_SIZE });
      const tickAt = new Date().toISOString();
      renderActivityList(<ActivityList schedulerStale={true} lastSchedulerTickAt={tickAt} />);

      await waitFor(() => expect(screen.getByText(item.pr_title + ' (#' + item.pr_number + ')')).toBeInTheDocument());
      expect(screen.getByText(/Scheduler may be down/)).toBeInTheDocument();
      expect(screen.getByText(/no heartbeat for/)).toBeInTheDocument();
    });

    it('shows "Data refreshed" line when lastUpdatedRef is set', async () => {
      const item = makeItem();
      mockActivityListEndpoint({ data: [item], total: 1, page: 1, pageSize: PAGE_SIZE });
      renderActivityList(<ActivityList schedulerStale={true} lastSchedulerTickAt={new Date().toISOString()} />);

      await waitFor(() => expect(screen.getByText(item.pr_title + ' (#' + item.pr_number + ')')).toBeInTheDocument());
      expect(screen.getByText(/Scheduler may be down/)).toBeInTheDocument();
      expect(screen.getByText(/Data refreshed/)).toBeInTheDocument();
    });

    it('shows "unknown" in stale banner when lastSchedulerTickAt is null', async () => {
      const item = makeItem();
      mockActivityListEndpoint({ data: [item], total: 1, page: 1, pageSize: PAGE_SIZE });
      renderActivityList(<ActivityList schedulerStale={true} lastSchedulerTickAt={null} />);

      await waitFor(() => expect(screen.getByText(/no heartbeat for unknown/)).toBeInTheDocument());
    });

    it('does not show stale banner when schedulerStale is false', async () => {
      const item = makeItem();
      mockActivityListEndpoint({ data: [item], total: 1, page: 1, pageSize: PAGE_SIZE });
      renderActivityList();

      await waitFor(() => expect(screen.getByText(item.pr_title + ' (#' + item.pr_number + ')')).toBeInTheDocument());
      expect(screen.queryByText(/Scheduler may be down/)).not.toBeInTheDocument();
    });

    it('shows stale banner when items are empty and schedulerStale is true', async () => {
      mockActivityListEndpoint();
      renderActivityList(<ActivityList schedulerStale={true} lastSchedulerTickAt={new Date().toISOString()} />);

      await waitFor(() => expect(screen.getByText('No activity in this time window.')).toBeInTheDocument());
      expect(screen.getByText(/Scheduler may be down/)).toBeInTheDocument();
    });

    it('shows stale banner during loading when schedulerStale is true', async () => {
      let resolvePromise!: (value: unknown) => void;
      const promise = new Promise((resolve) => {
        resolvePromise = resolve;
      });
      globalThis.fetch = jest.fn((url: string) => {
        if (typeof url === 'string' && url.includes('/activity-list')) {
          return Promise.resolve({ ok: true, status: StatusCodes.OK, json: () => promise } as Response);
        }
        return Promise.reject(new Error('Unexpected fetch: ' + url));
      }) as unknown as typeof fetch;

      renderActivityList(<ActivityList schedulerStale={true} lastSchedulerTickAt={new Date().toISOString()} />);

      await waitFor(() => expect(screen.getByText('Loading activity list…')).toBeInTheDocument());
      expect(screen.getByText(/Scheduler may be down/)).toBeInTheDocument();

      await act(() => {
        resolvePromise({ data: [], total: EMPTY_TOTAL, page: FIRST_PAGE, pageSize: PAGE_SIZE });
      });
    });
  });

  describe('mark resolved disabled when stale', () => {
    it('disables "Mark as resolved" button when schedulerStale is true', async () => {
      const item = makeItem();
      mockActivityListEndpoint({ data: [item], total: 1, page: 1, pageSize: PAGE_SIZE });
      renderActivityList(<ActivityList schedulerStale={true} lastSchedulerTickAt={new Date().toISOString()} />);

      await waitFor(() => expect(screen.getByText(item.pr_title + ' (#' + item.pr_number + ')')).toBeInTheDocument());
      const button = screen.getByTitle('Unavailable while scheduler is down');
      expect(button).toBeDisabled();
    });

    it('does not disable "Mark as resolved" button when schedulerStale is false', async () => {
      const item = makeItem();
      mockActivityListEndpoint({ data: [item], total: 1, page: 1, pageSize: PAGE_SIZE });
      renderActivityList();

      await waitFor(() => expect(screen.getByText(item.pr_title + ' (#' + item.pr_number + ')')).toBeInTheDocument());
      const button = screen.getByTitle('Mark as resolved');
      expect(button).not.toBeDisabled();
    });
  });
});
