import { findPhrase } from '../utils/index.js';

export const isApprovalReviewSignal = (body: string, phrases: readonly string[]): boolean => findPhrase(body, phrases) !== undefined;
