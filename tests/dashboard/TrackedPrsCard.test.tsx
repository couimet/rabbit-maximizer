/** @jest-environment jsdom */

import { ConfigProvider, ErrorProvider, GlobalErrorBanner, TrackedPrsCard } from '../../dashboard/src/index.js';
import { TEST_DASHBOARD_CONFIG } from '../helpers/index.js';

import '@testing-library/jest-dom/jest-globals';
import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { render, screen } from '@testing-library/react';
import { StatusCodes } from 'http-status-codes';

const ERROR_MESSAGE = 'Tracked PRs unavailable';
const TRACKED_PR = {
  repo_full_name: 'owner/repo',
  pr_number: 12,
  title: 'Fix the thing',
  author_login: 'dev',
  matched_ignore_rule: null,
  last_review_state: null,
  last_coderabbit_review_at: null,
};

const renderCard = () =>
  render(
    <ConfigProvider config={TEST_DASHBOARD_CONFIG}>
      <ErrorProvider>
        <GlobalErrorBanner />
        <TrackedPrsCard />
      </ErrorProvider>
    </ConfigProvider>,
  );

const jsonResponse = (data: unknown) => Promise.resolve({ ok: true, status: StatusCodes.OK, json: () => Promise.resolve(data) } as Response);

describe('TrackedPrsCard', () => {
  afterEach(() => {
    globalThis.fetch = undefined as unknown as typeof fetch;
  });

  it('shows a placeholder until the list answers', () => {
    globalThis.fetch = jest.fn(() => new Promise(() => {})) as unknown as typeof fetch;

    renderCard();

    expect(screen.getByText('Loading tracked PRs...')).toBeInTheDocument();
  });

  it('renders the tracked PRs from their own endpoint', async () => {
    globalThis.fetch = jest.fn(() => jsonResponse({ data: [TRACKED_PR] })) as unknown as typeof fetch;

    renderCard();

    expect(await screen.findByText('Tracked PRs — 1')).toBeInTheDocument();
    expect(screen.getByText('Fix the thing (#12)')).toBeInTheDocument();
  });

  it('reports a fetch failure in the global banner', async () => {
    globalThis.fetch = jest.fn(() =>
      Promise.resolve({ ok: false, status: StatusCodes.INTERNAL_SERVER_ERROR, json: () => Promise.resolve({ error: ERROR_MESSAGE }) } as Response),
    ) as unknown as typeof fetch;

    renderCard();

    expect(await screen.findByText(`Tracked PRs: ${ERROR_MESSAGE}`)).toBeInTheDocument();
  });
});
