import type { Resolution } from '../Resolution.js';

import type { CreateSkippedData } from './CreateSkippedData.js';

export interface CreateResolvedQueueItemData extends CreateSkippedData {
  readonly coderabbitRunId: string | undefined;
  readonly resolution: Resolution;
}
