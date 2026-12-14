/** @jest-environment jsdom */

import { ConfigProvider, StartupProvider, useStartupPhase } from '../../dashboard/src/index.js';
import { TEST_DASHBOARD_CONFIG } from '../helpers/index.js';

import '@testing-library/jest-dom/jest-globals';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { act, render, screen } from '@testing-library/react';

const POLL_INTERVAL_MS = 1_000;
const RETRY_DELAY_MS = 1_000;

const Probe = () => {
  const { phase, detail } = useStartupPhase();
  return <div>{`${phase}:${detail ?? 'none'}`}</div>;
};

const okResponse = (body: unknown) => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) } as Response);

describe('StartupProvider', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
    globalThis.fetch = undefined as unknown as typeof fetch;
  });

  it('polls every second while starting and stops once ready', async () => {
    let callCount = 0;
    globalThis.fetch = jest.fn(() => {
      callCount += 1;
      return okResponse(callCount === 1 ? { phase: 'starting', detail: null } : { phase: 'ready', detail: null });
    }) as unknown as typeof fetch;

    render(
      <ConfigProvider config={TEST_DASHBOARD_CONFIG}>
        <StartupProvider>
          <Probe />
        </StartupProvider>
      </ConfigProvider>,
    );
    await act(async () => {
      await jest.advanceTimersByTimeAsync(0);
    });
    expect(screen.getByText('starting:none')).toBeInTheDocument();

    await act(async () => {
      await jest.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    });
    expect(screen.getByText('ready:none')).toBeInTheDocument();

    await act(async () => {
      await jest.advanceTimersByTimeAsync(POLL_INTERVAL_MS * 3);
    });
    expect(callCount).toBe(2);
  });

  it('stops polling once the phase is failed', async () => {
    let callCount = 0;
    globalThis.fetch = jest.fn(() => {
      callCount += 1;
      return okResponse({ phase: 'failed', detail: 'scan error' });
    }) as unknown as typeof fetch;

    render(
      <ConfigProvider config={TEST_DASHBOARD_CONFIG}>
        <StartupProvider>
          <Probe />
        </StartupProvider>
      </ConfigProvider>,
    );
    await act(async () => {
      await jest.advanceTimersByTimeAsync(0);
    });
    expect(screen.getByText('failed:scan error')).toBeInTheDocument();

    await act(async () => {
      await jest.advanceTimersByTimeAsync(POLL_INTERVAL_MS * 3);
    });
    expect(callCount).toBe(1);
  });

  it('retries after a failed poll', async () => {
    let callCount = 0;
    globalThis.fetch = jest.fn(() => {
      callCount += 1;
      if (callCount === 1) {
        return Promise.reject(new Error('connection refused'));
      }
      return okResponse({ phase: 'ready', detail: null });
    }) as unknown as typeof fetch;

    render(
      <ConfigProvider config={TEST_DASHBOARD_CONFIG}>
        <StartupProvider>
          <Probe />
        </StartupProvider>
      </ConfigProvider>,
    );
    await act(async () => {
      await jest.advanceTimersByTimeAsync(0);
    });
    expect(screen.getByText('ready:none')).toBeInTheDocument();
    expect(callCount).toBe(1);

    await act(async () => {
      await jest.advanceTimersByTimeAsync(RETRY_DELAY_MS);
    });
    expect(callCount).toBe(2);
  });

  it('stops polling when the provider unmounts', async () => {
    let callCount = 0;
    globalThis.fetch = jest.fn(() => {
      callCount += 1;
      return okResponse({ phase: 'starting', detail: null });
    }) as unknown as typeof fetch;

    const { unmount } = render(
      <ConfigProvider config={TEST_DASHBOARD_CONFIG}>
        <StartupProvider>
          <Probe />
        </StartupProvider>
      </ConfigProvider>,
    );
    await act(async () => {
      await jest.advanceTimersByTimeAsync(0);
    });
    unmount();

    await act(async () => {
      await jest.advanceTimersByTimeAsync(POLL_INTERVAL_MS * 3);
    });
    expect(callCount).toBe(1);
  });

  it('ignores a response that arrives after unmount', async () => {
    let resolveFetch: (value: Response) => void = () => {};
    globalThis.fetch = jest.fn(
      () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        }),
    ) as unknown as typeof fetch;

    const { unmount } = render(
      <ConfigProvider config={TEST_DASHBOARD_CONFIG}>
        <StartupProvider>
          <Probe />
        </StartupProvider>
      </ConfigProvider>,
    );
    unmount();

    resolveFetch({ ok: true, status: 200, json: () => Promise.resolve({ phase: 'starting', detail: null }) } as Response);
    await act(async () => {
      await jest.advanceTimersByTimeAsync(0);
    });

    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });

  it('ignores a rejection that arrives after unmount', async () => {
    let rejectFetch: (reason: Error) => void = () => {};
    globalThis.fetch = jest.fn(
      () =>
        new Promise<Response>((_resolve, reject) => {
          rejectFetch = reject;
        }),
    ) as unknown as typeof fetch;

    const { unmount } = render(
      <ConfigProvider config={TEST_DASHBOARD_CONFIG}>
        <StartupProvider>
          <Probe />
        </StartupProvider>
      </ConfigProvider>,
    );
    unmount();

    rejectFetch(new Error('connection refused'));
    await act(async () => {
      await jest.advanceTimersByTimeAsync(0);
    });

    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });
});
