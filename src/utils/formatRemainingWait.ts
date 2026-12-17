import { HOURS_PER_DAY, MINUTES_PER_HOUR, MS_PER_MINUTE } from './durations.js';

export const formatRemainingWait = (iso: string): string | null => {
  const diffMs = new Date(iso).getTime() - Date.now();
  if (diffMs <= 0) return null;
  const totalMin = Math.floor(diffMs / MS_PER_MINUTE);
  if (totalMin < MINUTES_PER_HOUR) return `${totalMin}m`;
  const hrs = Math.floor(totalMin / MINUTES_PER_HOUR);
  const mins = totalMin % MINUTES_PER_HOUR;
  if (hrs < HOURS_PER_DAY) return mins > 0 ? `${hrs}h ${mins}m` : `${hrs}h`;
  const days = Math.floor(hrs / HOURS_PER_DAY);
  return `${days}d ${hrs % HOURS_PER_DAY}h`;
};
