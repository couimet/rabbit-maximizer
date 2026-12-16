import { hasOwnRetriggerMarker } from './hasOwnRetriggerMarker.js';
import { hasRateLimitMarker } from './hasRateLimitMarker.js';

export const isRateLimitComment = (body: string | null | undefined, phrases: readonly string[]): boolean =>
  body ? hasRateLimitMarker(body, phrases) && !hasOwnRetriggerMarker(body) : false;
