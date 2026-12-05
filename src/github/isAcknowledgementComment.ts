import { findPhrase } from '../utils/index.js';

import { REVIEW_BOT_LOGIN, SubmittedComment } from './index.js';

export const isAcknowledgementComment = (comment: SubmittedComment, phrases: readonly string[]): boolean =>
  comment.userLogin === REVIEW_BOT_LOGIN && comment.body !== undefined && findPhrase(comment.body, phrases) !== undefined;
