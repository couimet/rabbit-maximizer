import type { StartupPhase } from '../StartupPhase.js';

export interface StartupStatus {
  readonly phase: StartupPhase;
  /** The failure message while the phase is failed; null in every other phase. */
  readonly detail: string | null;
}
