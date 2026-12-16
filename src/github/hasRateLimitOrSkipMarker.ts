import { findPhrase } from '../utils/index.js';

export const hasRateLimitOrSkipMarker = (body: string | null | undefined, phrases: readonly string[]): boolean =>
  body ? findPhrase(body, phrases) !== undefined : false;
