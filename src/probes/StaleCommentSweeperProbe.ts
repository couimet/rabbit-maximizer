import type { Logger } from '@couimet/logger-contract';

export class StaleCommentSweeperProbe {
  constructor(private readonly log: Logger) {}

  sweepStarted(count: number): void {
    this.log.info({ fn: 'StaleCommentSweeperProbe.sweepStarted', count }, 'Sweeping resolved stale-comment items for swallowed edits');
  }

  itemFailed(repo: string, pr: number, sourceCommentId: number, error: unknown): void {
    this.log.warn(
      { fn: 'StaleCommentSweeperProbe.itemFailed', repo, pr, sourceCommentId, error },
      'Failed to sweep one stale-comment item; skipping it and continuing',
    );
  }

  completed(checked: number, processed: number): void {
    this.log.info({ fn: 'StaleCommentSweeperProbe.completed', checked, processed }, 'Stale-comment recovery sweep completed');
  }
}
