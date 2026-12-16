/** @jest-environment jsdom */

import '@testing-library/jest-dom/jest-globals';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { act, screen } from '@testing-library/react';

const CONFIG_RESPONSE = {
  dashboardActivityDefaultDuration: '2d',
  dashboardActivityPageSize: 50,
  dashboardPollIntervalSec: 30,
  dashboardRelativeTimeRefreshSec: 60,
  dashboardStartupPollIntervalSec: 1,
  pauseNotificationInitialDelaySec: 1800,
  pauseNotificationRepeatIntervalSec: 900,
  schedulerStaleThresholdMs: 40_000,
};

describe('main', () => {
  beforeEach(() => {
    jest.resetModules();
    document.body.innerHTML = '<div id="root"></div>';
  });

  afterEach(() => {
    globalThis.fetch = undefined as unknown as typeof fetch;
  });

  it('renders the app into the root element', async () => {
    globalThis.fetch = jest.fn((url: string) => {
      if (url === '/api/config') {
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(CONFIG_RESPONSE) } as Response);
      }
      return new Promise(() => {});
    }) as unknown as typeof fetch;

    await act(async () => {
      await import('../../dashboard/src/main.js');
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(screen.getByText('Rabbit Maximizer')).toBeInTheDocument();
  });

  it('renders an error when the config request fails', async () => {
    const configError = new Error('offline');
    globalThis.fetch = jest.fn(() => Promise.reject(configError)) as unknown as typeof fetch;
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    await act(async () => {
      await import('../../dashboard/src/main.js');
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(screen.getByRole('alert')).toHaveTextContent('Failed to load dashboard configuration.');
    expect(consoleErrorSpy).toHaveBeenCalledWith('Failed to load dashboard configuration', configError);
  });
});
