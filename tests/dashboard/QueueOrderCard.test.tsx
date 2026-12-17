/** @jest-environment jsdom */

import { ConfigProvider, ErrorProvider, GlobalErrorBanner, QueueOrderCard } from '../../dashboard/src/index.js';
import { generateQueueItemResponseData, TEST_DASHBOARD_CONFIG } from '../helpers/index.js';

import '@testing-library/jest-dom/jest-globals';
import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { render, screen } from '@testing-library/react';
import { StatusCodes } from 'http-status-codes';

const ERROR_MESSAGE = 'Queue order unavailable';

const renderCard = () =>
  render(
    <ConfigProvider config={TEST_DASHBOARD_CONFIG}>
      <ErrorProvider>
        <GlobalErrorBanner />
        <QueueOrderCard paused={false} schedulerStale={false} lastSchedulerTickAt={null} />
      </ErrorProvider>
    </ConfigProvider>,
  );

const jsonResponse = (data: unknown) => Promise.resolve({ ok: true, status: StatusCodes.OK, json: () => Promise.resolve(data) } as Response);

describe('QueueOrderCard', () => {
  afterEach(() => {
    globalThis.fetch = undefined as unknown as typeof fetch;
  });

  it('renders the items from the queue order endpoint', async () => {
    globalThis.fetch = jest.fn(() => jsonResponse({ data: [generateQueueItemResponseData()] })) as unknown as typeof fetch;

    renderCard();

    expect(await screen.findByText('Queue Order — 1 item')).toBeInTheDocument();
    expect(globalThis.fetch).toHaveBeenCalledWith('/api/queue/order', undefined);
  });

  it('links a resolved status pill to its source comment', async () => {
    const sourceUrl = 'https://github.com/owner/repo/pull/1#issuecomment-1';
    globalThis.fetch = jest.fn(() =>
      jsonResponse({
        data: [
          generateQueueItemResponseData({
            status: 'resolved',
            resolution: 'skipped',
            source_comment_url: sourceUrl,
            activity_status: { state: 'skipped', link_url: sourceUrl, source_badge: null },
          }),
        ],
      }),
    ) as unknown as typeof fetch;

    renderCard();

    const link = await screen.findByRole('link', { name: 'Skipped' });
    expect(link).toHaveAttribute('href', sourceUrl);
  });

  it('reports a fetch failure in the global banner', async () => {
    globalThis.fetch = jest.fn(() =>
      Promise.resolve({ ok: false, status: StatusCodes.INTERNAL_SERVER_ERROR, json: () => Promise.resolve({ error: ERROR_MESSAGE }) } as Response),
    ) as unknown as typeof fetch;

    renderCard();

    expect(await screen.findByText(`Queue order: ${ERROR_MESSAGE}`)).toBeInTheDocument();
  });
});
