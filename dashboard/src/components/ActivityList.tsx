import type { ActivityListItemResponse } from '../../../src/types/index.js';
import { type Duration, formatRelativeTime, resolveDurationSince } from '../../../src/utils/index.js';
import { safeDeriveActivityStatus } from '../activityState.js';
import { fetchActivityList, markResolved, requeue } from '../api.js';
import { useDashboardConfig, useErrorContext } from '../context/index.js';
import { prUrl, repoUrl } from '../githubUrl.js';

import { ConfirmDialog, DurationSelect, formatElapsed, STATE_CLASS, STATE_LABEL, UnverifiedNote } from './index.js';

import { useCallback, useEffect, useRef, useState } from 'react';

/* c8 ignore next 2 — both branches tested but V8 coverage cannot track arrow-function ternaries in React render paths */
const formatActivityTime = (item: ActivityListItemResponse): string => (item.last_activity_at != null ? formatRelativeTime(item.last_activity_at) : '—');

const isRequeueable = (item: ActivityListItemResponse): boolean =>
  item.status === 'resolved' && (item.resolution === 'permanently_refused' || item.resolution === 'excluded');

const ActivityList = ({ schedulerStale, lastSchedulerTickAt }: { schedulerStale: boolean; lastSchedulerTickAt: string | null }) => {
  const [items, setItems] = useState<ActivityListItemResponse[]>([]);
  const [page, setPage] = useState(1);
  const [total, setTotal] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const { reportError, dismissError } = useErrorContext();
  const { pollIntervalMs, activityPageSize, relativeTimeRefreshMs, activityDefaultDuration } = useDashboardConfig();
  const [duration, setDuration] = useState<Duration>(activityDefaultDuration);
  const [confirmRequeueUuid, setConfirmRequeueUuid] = useState<string | null>(null);
  const [, setTick] = useState(0);

  const mountedRef = useRef(false);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const lastUpdatedRef = useRef<Date | null>(null);
  const requestIdRef = useRef(0);

  const fetchData = useCallback(
    (pageNum: number, append: boolean) => {
      requestIdRef.current += 1;
      const requestId = requestIdRef.current;
      setLoading(true);
      fetchActivityList(resolveDurationSince(duration), pageNum, activityPageSize)
        .then((res) => {
          /* c8 ignore next 2 — cleanup guards: unmount and stale request detection */
          if (!mountedRef.current) return;
          if (requestId !== requestIdRef.current) return;
          lastUpdatedRef.current = new Date();
          dismissError('activity-list');
          setTotal(res.total);
          if (append) {
            setItems((prev) => [...prev, ...res.data]);
          } else {
            setItems(res.data);
          }
          setLoading(false);
        })
        .catch((err: Error) => {
          /* c8 ignore next 2 — cleanup guards: unmount and stale request detection */
          if (!mountedRef.current) return;
          if (requestId !== requestIdRef.current) return;
          reportError('activity-list', 'Activity list', err.message);
          setLoading(false);
        });
    },
    [duration, reportError, dismissError, activityPageSize],
  );

  useEffect(() => {
    setPage(1);
    setItems([]);
    fetchData(1, false);
    const intervalId = setInterval(() => fetchData(1, false), pollIntervalMs);
    return () => clearInterval(intervalId);
  }, [fetchData, pollIntervalMs]);

  // Relative-time re-render tick — cosmetic DOM refresh for "2h ago" display
  useEffect(() => {
    const intervalId = setInterval(() => setTick((t) => t + 1), relativeTimeRefreshMs);
    return () => clearInterval(intervalId);
  }, [relativeTimeRefreshMs]);

  const handleLoadMore = () => {
    const nextPage = page + 1;
    setPage(nextPage);
    fetchData(nextPage, true);
  };

  const handleMarkResolved = (uuid: string) => {
    setItems((prev) => prev.filter((i) => i.uuid !== uuid));
    /* c8 ignore next — safety fallback: total is always set when items are displayed */
    setTotal((t) => (t !== null ? t - 1 : null));
    markResolved(uuid).catch((err: Error) => {
      reportError('activity-list-mark-resolved', 'Activity list', err.message);
      fetchData(1, false);
    });
  };

  const handleRequeue = (uuid: string) => {
    setItems((prev) => prev.map((i) => (i.uuid === uuid ? { ...i, status: 'pending', resolution: null } : i)));
    requeue(uuid).catch((err: Error) => {
      reportError('activity-list-requeue', 'Activity list', err.message);
      fetchData(1, false);
    });
  };

  const hasMore = total !== null && items.length < total;

  const renderStatusPill = (item: ActivityListItemResponse) => {
    const { state, linkUrl } = safeDeriveActivityStatus(item);
    const label = STATE_LABEL[state];
    const className = `status-pill ${STATE_CLASS[state]}`;
    if (linkUrl) {
      return (
        <a href={linkUrl} className={className} target="_blank" rel="noopener noreferrer">
          {label}
        </a>
      );
    }
    return <span className={className}>{label}</span>;
  };

  return (
    <div className="section-card">
      <h3>
        Activity List — <DurationSelect value={duration} onChange={setDuration} aria-label="Activity time range" />
      </h3>

      <UnverifiedNote />
      {schedulerStale && (
        <div className="scheduler-stale-banner">
          <div>Scheduler may be down — no heartbeat for {formatElapsed(lastSchedulerTickAt) ?? 'unknown'}</div>
          {lastUpdatedRef.current !== null && <div>Data refreshed {formatRelativeTime(lastUpdatedRef.current.toISOString())}</div>}
        </div>
      )}
      {loading && items.length === 0 ? (
        <div className="loading">Loading activity list…</div>
      ) : items.length === 0 ? (
        <p>No activity in this time window.</p>
      ) : (
        <>
          <table className="data-table activity-table">
            <thead>
              <tr>
                <th>Repo / PR</th>
                <th>Last activity</th>
                <th>Status</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {items.map((item) => (
                <tr key={item.uuid}>
                  <td>
                    <a className="repo-link" href={repoUrl(item.repo_full_name)} target="_blank" rel="noopener noreferrer">
                      {item.repo_full_name}
                    </a>
                    <span className="link-sep" aria-hidden="true" />
                    <a href={item.retrigger_comment_url ?? prUrl(item.repo_full_name, item.pr_number)} target="_blank" rel="noreferrer">
                      {item.pr_title} (#{item.pr_number})
                    </a>{' '}
                    by {item.author_login}
                    {item.run_id && <span className="run-token">{`run=${item.run_id}`}</span>}
                  </td>
                  <td>{formatActivityTime(item)}</td>
                  <td>{renderStatusPill(item)}</td>
                  <td>
                    {item.status !== 'resolved' && (
                      <button
                        className="mark-reviewed-button"
                        onClick={() => handleMarkResolved(item.uuid)}
                        title={schedulerStale ? 'Unavailable while scheduler is down' : 'Mark as resolved'}
                        disabled={schedulerStale}
                      >
                        ✓
                      </button>
                    )}
                    {isRequeueable(item) && (
                      <button
                        className="requeue-button"
                        onClick={() => setConfirmRequeueUuid(item.uuid)}
                        aria-label="Re-queue PR"
                        title="Re-queue this permanently-refused or excluded PR"
                      >
                        ↻
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>

          {hasMore && (
            <div className="load-more-container">
              <button className="load-more-button" onClick={handleLoadMore} disabled={loading}>
                {loading ? 'Loading…' : `Load more (${total! - items.length} remaining)`}
              </button>
            </div>
          )}
        </>
      )}
      {confirmRequeueUuid !== null && (
        <ConfirmDialog
          message="Re-queue this PR? Re-queue only after the refusal cause or the ignore rule is cleared; the scheduler requests another review on a later tick."
          confirmLabel="Re-queue"
          onConfirm={() => {
            handleRequeue(confirmRequeueUuid);
            setConfirmRequeueUuid(null);
          }}
          onCancel={() => setConfirmRequeueUuid(null)}
        />
      )}
    </div>
  );
};

export default ActivityList;
