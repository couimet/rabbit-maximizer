/** @jest-environment jsdom */

import { ConfigProvider, StartupBanner, StartupProvider, UnverifiedNote } from '../../dashboard/src/index.js';
import { TEST_DASHBOARD_CONFIG } from '../helpers/index.js';

import '@testing-library/jest-dom/jest-globals';
import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { render, screen, waitFor } from '@testing-library/react';

const renderBanner = (phase: string, detail: string | null) => {
  globalThis.fetch = jest.fn(() =>
    Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ phase, detail }) } as Response),
  ) as unknown as typeof fetch;

  render(
    <ConfigProvider config={TEST_DASHBOARD_CONFIG}>
      <StartupProvider>
        <StartupBanner />
        <UnverifiedNote />
      </StartupProvider>
    </ConfigProvider>,
  );
};

describe('StartupBanner', () => {
  afterEach(() => {
    globalThis.fetch = undefined as unknown as typeof fetch;
  });

  it('shows the warming message and the unverified note while the phase is starting', async () => {
    renderBanner('starting', null);

    expect(await screen.findByText('Rabbit Maximizer is warming up.')).toBeInTheDocument();
    expect(screen.getByText('The first GitHub scan is running. Data below comes from an earlier run until it finishes.')).toBeInTheDocument();
    expect(screen.getByText('Unverified: the backend has not finished its first scan.')).toBeInTheDocument();
  });

  it('shows the failure detail when the first scan failed', async () => {
    renderBanner('failed', 'GitHub API unreachable');

    expect(await screen.findByText('The first scan failed.')).toBeInTheDocument();
    expect(screen.getByText('GitHub API unreachable')).toBeInTheDocument();
    expect(screen.getByText('The backend retries on the poll interval. Data below comes from an earlier run.')).toBeInTheDocument();
  });

  it('falls back to a placeholder detail when the failure carries none', async () => {
    renderBanner('failed', null);

    expect(await screen.findByText('No detail was recorded.')).toBeInTheDocument();
  });

  it('renders nothing once the phase is ready', async () => {
    renderBanner('ready', null);

    await waitFor(() => expect(globalThis.fetch).toHaveBeenCalledWith('/api/startup', undefined));
    expect(screen.queryByText('Rabbit Maximizer is warming up.')).not.toBeInTheDocument();
    expect(screen.queryByText('Unverified: the backend has not finished its first scan.')).not.toBeInTheDocument();
  });
});
