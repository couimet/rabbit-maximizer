// Keep alphabetically sorted by key.
export enum SchedulerState {
  live = 'live',
  stale = 'stale',
  warming = 'warming',
}

/**
 * A backend that has not ticked yet is warming, not stale. The scheduler
 * writes its heartbeat in a finally block, so the warming phase is short.
 */
export const classifySchedulerState = (lastTickAt: Date | undefined, now: Date, staleAfterMs: number): SchedulerState => {
  if (lastTickAt === undefined) {
    return SchedulerState.warming;
  }
  return now.getTime() - lastTickAt.getTime() > staleAfterMs ? SchedulerState.stale : SchedulerState.live;
};
