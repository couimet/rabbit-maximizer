import { findPhrase } from '../utils/index.js';

export const hasRateLimitMarker = (body: string, phrases: readonly string[]): boolean => findPhrase(body, phrases) !== undefined;
