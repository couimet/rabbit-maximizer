/** @jest-environment jsdom */

import { ConfigProvider, ErrorProvider, EventCountsCard, GlobalErrorBanner } from '../../dashboard/src/index.js';
import { TEST_DASHBOARD_CONFIG } from '../helpers/index.js';

import '@testing-library/jest-dom/jest-globals';
import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { fireEvent, render, screen } from '@testing-library/react';
import { StatusCodes } from 'http-status-codes';

const EVENT_COUNTS = { detected: 8, enqueued: 7, retriggered: 3, failed: 1 };
const ERROR_MESSAGE = 'Counts unavailable';

const renderCard = () =>
  render(
    <ConfigProvider config={TEST_DASHBOARD_CONFIG}>
      <ErrorProvider>
        <GlobalErrorBanner />
        <EventCountsCard />
      </ErrorProvider>
    </ConfigProvider>,
  );

const jsonResponse = (data: unknown) => Promise.resolve({ ok: true, status: StatusCodes.OK, json: () => Promise.resolve(data) } as Response);

describe('EventCountsCard', () => {
  afterEach(() => {
    globalThis.fetch = undefined as unknown as typeof fetch;
  });

  it('shows a placeholder until the counts answer', () => {
    globalThis.fetch = jest.fn(() => new Promise(() => {})) as unknown as typeof fetch;

    renderCard();

    expect(screen.getByText('Loading event counts…')).toBeInTheDocument();
  });

  it('renders the mapped counts with the vocabulary labels', async () => {
    globalThis.fetch = jest.fn(() => jsonResponse(EVENT_COUNTS)) as unknown as typeof fetch;

    renderCard();

    expect(await screen.findByText(String(EVENT_COUNTS.detected))).toBeInTheDocument();
    expect(screen.getByText('Review-limit detected')).toBeInTheDocument();
    expect(screen.getByText('Same labels and family colors as the Events timeline:')).toBeInTheDocument();
  });

  it('requests the selected duration when the range changes', async () => {
    globalThis.fetch = jest.fn(() => jsonResponse(EVENT_COUNTS)) as unknown as typeof fetch;
    renderCard();
    await screen.findByText(String(EVENT_COUNTS.detected));

    fireEvent.change(screen.getByRole('combobox', { name: 'Events time range' }), { target: { value: '2d' } });

    expect(globalThis.fetch).toHaveBeenCalledWith('/api/event-counts?duration=2d', undefined);
  });

  it('reports a fetch failure in the global banner', async () => {
    globalThis.fetch = jest.fn(() =>
      Promise.resolve({ ok: false, status: StatusCodes.INTERNAL_SERVER_ERROR, json: () => Promise.resolve({ error: ERROR_MESSAGE }) } as Response),
    ) as unknown as typeof fetch;

    renderCard();

    expect(await screen.findByText(`Events: ${ERROR_MESSAGE}`)).toBeInTheDocument();
  });
});
