import { findPhrase } from '../utils/index.js';

export const isCompletedReview = (body: string, phrases: readonly string[]): boolean => findPhrase(body, phrases) !== undefined;
