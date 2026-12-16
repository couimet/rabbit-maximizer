import type {
  ActivityListItemResponse,
  EventCountsResponse,
  EventEntryResponse,
  PublicConfigResponse,
  QueueItemResponse,
  SchedulerStateResponse,
  StartupStatusResponse,
  SummaryResponse,
  TrackedPrsResponse,
} from '../../src/types/index.js';

import { buildQueryString } from './queryParams.js';

export interface PaginatedResponse<T> {
  data: T[];
  total: number;
  page: number;
  pageSize: number;
}

const API_BASE = '/api';

const fetchJson = async <T>(url: string, init?: RequestInit): Promise<T> => {
  const res = await fetch(url, init);
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error((body as { error?: string }).error ?? `HTTP ${res.status}`);
  }
  if (res.status === 204) return undefined as T;
  return res.json();
};

export const fetchSummary = (duration?: string): Promise<SummaryResponse> => {
  const params = buildQueryString({ duration });
  return fetchJson<SummaryResponse>(`${API_BASE}/summary${params}`);
};

export const fetchConfig = (): Promise<PublicConfigResponse> => fetchJson<PublicConfigResponse>(`${API_BASE}/config`);

export const fetchSchedulerState = (): Promise<SchedulerStateResponse> => fetchJson<SchedulerStateResponse>(`${API_BASE}/scheduler-state`);

export const fetchStartupStatus = (): Promise<StartupStatusResponse> => fetchJson<StartupStatusResponse>(`${API_BASE}/startup`);

export const fetchEventCounts = (duration?: string): Promise<EventCountsResponse> => {
  const params = buildQueryString({ duration });
  return fetchJson<EventCountsResponse>(`${API_BASE}/event-counts${params}`);
};

export const fetchTrackedPrs = (): Promise<TrackedPrsResponse> => fetchJson<TrackedPrsResponse>(`${API_BASE}/tracked-prs`);

export const fetchQueue = (page: number, pageSize: number): Promise<PaginatedResponse<QueueItemResponse>> =>
  fetchJson<PaginatedResponse<QueueItemResponse>>(`${API_BASE}/queue${buildQueryString({ page, pageSize })}`);

export const fetchActivityList = (since: Date, page: number, pageSize: number): Promise<PaginatedResponse<ActivityListItemResponse>> =>
  fetchJson<PaginatedResponse<ActivityListItemResponse>>(`${API_BASE}/activity-list${buildQueryString({ since, page, pageSize })}`);

export const fetchEvents = (page: number, pageSize: number, runId: string | undefined): Promise<PaginatedResponse<EventEntryResponse>> =>
  fetchJson<PaginatedResponse<EventEntryResponse>>(`${API_BASE}/events${buildQueryString({ page, pageSize, runId })}`);

export const fetchQueueOrder = (): Promise<{ data: QueueItemResponse[] }> => fetchJson<{ data: QueueItemResponse[] }>(`${API_BASE}/queue/order`);

export const moveQueueItems = (queueItemUuids: string[], direction: 'up' | 'down'): Promise<{ data: QueueItemResponse[] }> =>
  fetchJson<{ data: QueueItemResponse[] }>(`${API_BASE}/queue/order/move`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ queueItemUuids, direction }),
  });

export const moveToTop = (queueItemUuid: string): Promise<void> =>
  fetchJson<void>(`${API_BASE}/queue/order/move-to-top`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ queueItemUuid }),
  });

export const retriggerNow = (uuid: string, overridePause?: boolean): Promise<void> => {
  const query = overridePause ? '?overridePause=true' : '';
  return fetchJson<void>(`${API_BASE}/queue/${uuid}/retrigger-now${query}`, { method: 'POST' });
};

export const markResolved = (uuid: string): Promise<{ ok: boolean }> =>
  fetchJson<{ ok: boolean }>(`${API_BASE}/queue/${uuid}/mark-reviewed`, { method: 'POST' });

export const requeue = (uuid: string): Promise<{ ok: boolean }> => fetchJson<{ ok: boolean }>(`${API_BASE}/queue/${uuid}/requeue`, { method: 'POST' });

export const setPaused = (paused: boolean): Promise<{ paused: boolean }> =>
  fetchJson<{ paused: boolean }>(`${API_BASE}/pause`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ paused }),
  });
