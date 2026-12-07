export enum PollProgress {
  idle = 'idle',
  inFlight = 'in-flight',
  stale = 'stale',
}

export const classifyPollProgress = (startedAt: Date | undefined, completedAt: Date | undefined, now: Date, staleAfterMs: number): PollProgress => {
  if (startedAt === undefined) {
    return PollProgress.idle;
  }
  if (completedAt !== undefined && completedAt.getTime() >= startedAt.getTime()) {
    return PollProgress.idle;
  }
  return now.getTime() - startedAt.getTime() < staleAfterMs ? PollProgress.inFlight : PollProgress.stale;
};
