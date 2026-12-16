import type { StartupStatus } from './types/index.js';
import { TYPES } from './inversify-types.js';
import { StartupPhase } from './StartupPhase.js';

import type { Logger } from '@couimet/logger-contract';
import { inject, injectable } from 'inversify';

/**
 * In-memory boot phase of the process, read by the dashboard and the image
 * health check. Ready is terminal: a failure after the first successful scan
 * never moves the phase back, and a failure before it clears on the next
 * successful scan.
 */
@injectable()
export class BootPhase {
  private phase: StartupPhase = StartupPhase.starting;
  private detail: string | null = null;

  /* c8 ignore start — decorator emit branches */
  constructor(@inject(TYPES.Logger) private readonly log: Logger) {}
  /* c8 ignore stop */

  snapshot(): StartupStatus {
    return { phase: this.phase, detail: this.detail };
  }

  /** Records that a scan settled without an error; skipped scans count. */
  scanSettled(): void {
    if (this.phase === StartupPhase.ready) {
      return;
    }
    this.phase = StartupPhase.ready;
    this.detail = null;
    this.log.info({ fn: 'BootPhase.scanSettled' }, 'Boot phase ready: the first scan settled');
  }

  /** Records a scan error. A later successful scan clears it. */
  scanFailed(error: unknown): void {
    if (this.phase === StartupPhase.ready) {
      return;
    }
    const isFirstFailure = this.phase !== StartupPhase.failed;
    this.phase = StartupPhase.failed;
    this.detail = error instanceof Error ? error.message : String(error);
    if (isFirstFailure) {
      this.log.error({ fn: 'BootPhase.scanFailed', error }, 'Boot phase failed: the first scan raised an error');
    }
  }
}
