/**
 * Barrel for standalone domain types, constants, and utilities at the src/ root.
 * These files have no circular dependencies on each other through this barrel,
 * so ESM initialization is safe.
 *
 * Every symbol here is browser-safe, because the dashboard imports this barrel.
 * A symbol that needs a Node capability or pulls a server-only dependency goes
 * to server-domain.ts instead.
 *
 * Files with internal dependencies (config, container, express, etc.) belong in
 * services.ts or are imported directly from their source files.
 */
export { ActivityState } from './ActivityState.js';
export { CodeRabbitCommentType } from './CodeRabbitCommentType.js';
export { CommentDetectionMethod } from './CommentDetectionMethod.js';
export { DismissalReason } from './DismissalReason.js';
export { EventType } from './EventType.js';
export { EXECUTION_CONTEXT_ATTRIBUTES } from './executionContextAttributes.js';
export { FallbackReason } from './FallbackReason.js';
export { IgnoreRuleField } from './IgnoreRuleField.js';
export { isProduction } from './isProduction.js';
export { getPrStateFromGitHubValue, PrState, type PrStateValue } from './PrState.js';
export { QueueStatus } from './QueueStatus.js';
export { RabbitResult } from './RabbitResult.js';
export { Resolution } from './Resolution.js';
export { ReviewDetectionMethod } from './ReviewDetectionMethod.js';
export { SchedulerStatus } from './SchedulerStatus.js';
export { SkipReason } from './SkipReason.js';
export { SourceBadgeKind } from './SourceBadgeKind.js';
export { StartupPhase } from './StartupPhase.js';
export { TickGuardReason } from './TickGuardReason.js';
export { TriggerSource } from './TriggerSource.js';
