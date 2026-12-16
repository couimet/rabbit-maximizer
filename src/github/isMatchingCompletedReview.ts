import { isCompletedReview, REVIEW_BOT_LOGIN, SubmittedReview } from './index.js';

export const isMatchingCompletedReview = (review: SubmittedReview, since: Date, phrases: readonly string[]): boolean =>
  review.userLogin === REVIEW_BOT_LOGIN &&
  review.body !== undefined &&
  review.submittedAt !== undefined &&
  isCompletedReview(review.body, phrases) &&
  new Date(review.submittedAt) > since;
