# Business Rules

Rabbit Maximizer finds PRs where CodeRabbit's review was rate-limited or skipped, waits out CodeRabbit's cooldowns, and re-requests the full review. This document states the product's business rules in pure domain terms. Status vocabulary follows [Queue Status](queue-status.md). For authoritative behavior, read the source files referenced at the top of each section.

## Table of Contents

1. [Queue lifecycle](#br-1)
2. [Detection](#2-detection)
3. [Enqueue](#3-enqueue)
4. [Scheduler selection and skip reasons](#4-scheduler-selection-and-skip-reasons)
5. [Trigger paths](#5-trigger-paths)
6. [Review detector and edit detection](#6-review-detector-and-edit-detection)
7. [Queue order and dashboard retrigger](#7-queue-order-and-dashboard-retrigger)
8. [Pruning](#br-8)
9. [System state, pause, and account guard](#9-system-state-pause-and-account-guard)
10. [Fewer-than-10-stars behavior](#10-fewer-than-10-stars-behavior)
11. [Configuration reference](#br-11)
12. [Invariants](#br-12)

<a id="br-1"></a>

## 1. Queue lifecycle

Source: [`QueueStatus`](../src/QueueStatus.ts), [`Resolution`](../src/Resolution.ts), [`queueRepository`](../src/db/queueRepository.ts).

An item is created when a CodeRabbit rate-limit or skip comment is detected. The status vocabulary, state diagram, and resolution reasons live in [Queue Status](queue-status.md), the source of truth for the lifecycle.

Only `pending` and `retriggered` items are active: they appear in the queue order and are subject to scheduling, review detection, and pruning. `resolved` items are terminal.

## 2. Detection

Sources: [`detectorPoll`](../src/detectorPoll.ts), [`prScanner`](../src/prScanner.ts), [`DirectCommentChecker`](../src/DirectCommentChecker.ts), [`HeadDriftRecoverer`](../src/HeadDriftRecoverer.ts), [`coderabbitGitHubClient`](../src/github/coderabbitGitHubClient.ts), [`CoderabbitCommentClassifier`](../src/github/CoderabbitCommentClassifier.ts), [`CoderabbitMarkers`](../src/github/CoderabbitMarkers.ts), [`findPhrase`](../src/utils/findPhrase.ts).

Detection runs on a fixed poll interval (`POLL_INTERVAL_SEC`). Each tick walks: PR scan, stale-PR recovery, direct comment check, head-drift sweep, comment search, acknowledgement polling of every open PR that waits for a reply, then records the earliest next review availability. The tick records its start in `system_state` under `last_poll_started_at` before its first GitHub call and records its completion under `last_poll_completed_at` in a finally block, so every early return settles the marker.

<a id="br-2-1"></a>

### PR tracking

- The scanner runs at most once per `PR_SCANNER_INTERVAL_SEC` since the last completed scan.
- It searches GitHub for open PRs matching `REPO_FILTER` (`owner/*` resolves to every accessible repo of the owner; `owner/repo` to a single repo) and registers each PR with its title, author, and head sha.
- The head commit time is fetched only when the head sha changed since the last scan — one commit fetch per push.
- PRs previously registered as open that no longer appear in the search are re-checked individually and marked merged or closed.

<a id="br-2-2"></a>

### Comment discovery

Two complementary paths feed the same detection handler:

- **Search path** — GitHub search over the monitored repos for open PRs whose comments mention the rate-limit phrases CodeRabbit uses in its comments ("review limit" or "rate limit") or the on-request skip phrase ("review available"). The full body of every hit is fetched before classification, because the search index returns truncated bodies. The freshness latch (below) suppresses already-seen comments before they reach the detection handler.
- **Direct check path** — for every PR known to the scanner plus recovered PRs, list the PR's comments directly and consider only comments authored by the CodeRabbit bot. This bypasses search-index delay. The number of directly checked PRs per tick is capped by `MAX_DIRECT_CHECK_PRS` (default 125); the direct check logs an error that states how many PRs the cap hid, and coverage for those PRs falls back to the search path.

<a id="br-2-3"></a>

### Comment classification

CodeRabbit's comment bodies carry hidden markers that drive classification, in this precedence order:

1. Refusal phrase → `review_refused` — CodeRabbit refuses the review for a permanent cause, such as a missing review seat. The phrase list is configurable (`CODERABBIT_PHRASES_REFUSAL`).
2. Skip marker → `review_skipped` — CodeRabbit did not review, and a full-review request can change that (`CODERABBIT_PHRASES_SKIP`).
3. Pause marker → `review_skipped` — CodeRabbit paused automatic reviews after a set number of commits, and a full-review request resumes the work (`CODERABBIT_PHRASES_PAUSE`).
4. Completion signals → `review_approved` (no-actionable-comments signal) or `review_changes_suggested` (actionable-comments signal) — a verdict was rendered (`CODERABBIT_PHRASES_APPROVAL`, `CODERABBIT_PHRASES_CHANGES_SUGGESTED`).
5. Rate-limit marker → `review_limited` — CodeRabbit refused due to its review quota, usually stating a wait time ("Please wait X minutes and Y seconds before requesting another review") (`CODERABBIT_PHRASES_RATE_LIMIT`).
6. None of the above → `unknown`.

Every phrase list is configurable, so a wording change needs no release. The refusal check runs first, because a refusal comment carries the skip marker too. Without that order the refusal reads as a skip, and a skip always looks retriggerable. The pause check runs before the completion check, because CodeRabbit reports the last run inside its pause comment and posts no review object for that run. The report is not a verdict. The pause check runs after the skip check and before the rate-limit check.

Classification outcome at detection:

| Comment classification                           | Detection outcome                                              |
| ------------------------------------------------ | -------------------------------------------------------------- |
| `review_limited`                                 | Forwarded; contributes to the earliest-next-review computation |
| `review_limited` with the maximizer's own marker | Skipped — never self-retrigger                                 |
| `review_skipped`                                 | Forwarded                                                      |
| `review_refused`                                 | Forwarded — resolved as terminal at enqueue                    |
| `review_approved` / `review_changes_suggested`   | Forwarded (handled as a verdict at enqueue)                    |
| `unknown`                                        | Skipped — never acted on                                       |

<a id="br-2-4"></a>

### Freshness latch

Every comment the maximizer processes — detection, dismissal, and edit detection alike — latches a last-seen marker. A comment whose update time is no newer than the last-seen marker is treated as already seen and is not processed again. The latch is what stops both the direct check and the search path from re-detecting a comment on every tick.

When a comment on a reopenable resolved item changes after the resolution, the cooldown and recent-resolved guards do not block the reopen. The enqueue runs before the transaction latches the comment, so the queue chooses the outcome before the comment becomes seen. The reopened item carries the fresh `cooldown_until`, so the scheduler waits until the cooldown ends.

<a id="br-2-5"></a>

### Run ID observation

CodeRabbit stamps each comment with a Run ID that changes on every run. The maximizer records the Run ID with each detection and observes first-seen, changed, and cleared transitions as evidence. Run ID observation is diagnosis only — it never overrides the update-time freshness decision.

<a id="br-2-6"></a>

### Additional poll duties

- Comments on PRs the scanner has not yet registered are ignored until the scanner registers the PR.
- After the maximizer posts a request, the poll loop watches for CodeRabbit's acknowledgement reply on every open PR whose request is still outstanding, and records it when found. Each PR is checked on its own, so one failing check leaves the remaining PRs checked.
- From every detected rate-limit comment, the earliest next review availability is computed as comment update time plus the stated wait (`REVIEW_LIMIT_FALLBACK_WAIT_SEC` when no wait is stated). The recorded availability only ever moves later, never earlier.
- When GitHub's API quota is exhausted (403/429 with zero quota remaining), the poll loop suppresses all ticks until the quota reset time.

<a id="br-2-7"></a>

### Ignore rules

The operator can leave pull requests out of monitoring with two rule lists: `IGNORE_AUTHORS` matches the PR author's login, and `IGNORE_TITLES` matches the PR title. Each entry is an unanchored regular expression, so a rule matches anywhere in the value. Author rules are tested before title rules, and the first match wins. The default author rule ignores `dependabot[bot]`. CodeRabbit refuses a bot-authored pull request that has no review seat, so the rule keeps those pull requests out of the queue.

The rules are re-matched at every detection: author rules against the pull request's current row and title rules against the detected comment's title, and the rules store nothing on that row. A removed rule therefore lets a later comment reopen the item with no cleanup, and a retitle stops a title rule from matching on the next detection. A comment dismissed as already reviewed still resolves the PR's active item when a rule matches. Two cases differ. An ignored comment that is also a permanent refusal still marks the PR refused, and only the dashboard re-queue clears that mark (BR-7-5). An ignored comment that carries a review verdict records that review, so the PR does not look unreviewed after the operator removes the rule.

<a id="br-2-8"></a>

### Head-drift recovery

The comment paths see only the comments CodeRabbit writes. A push that CodeRabbit leaves unanswered writes nothing, so the head moves and no comment reports it. The poll tick runs a bounded sweep that finds that state and returns the PR to the queue.

The sweep selects an open PR when all of these hold: the PR is not permanently refused, a review was requested at least once, the head is newer than the last recorded review (`reviewed_head_sha` differs from `head_sha`, or no review recorded a head), the push is newer than the last review request, the push is older than `HEAD_DRIFT_GRACE_SEC`, and no active item exists. The grace window measures from the later of the head commit time and the first observation of the head sha, so a re-push of an old commit still waits out the window.

For each candidate, the sweep first applies the ignore rules (BR-2-7) and drops a match without enqueuing. Before the review lookup, it asks GitHub for the live PR state; a merged or closed PR updates the local row and never enters the queue, because the local state can lag the scanner interval. It then asks the GitHub reviews API for a completed review that covers the head. A review that covers the head is recorded (`recordReview`) and nothing is enqueued. When no review covers the head, the sweep enqueues a pending item whose source url is the PR url and whose source comment id is synthetic and negative, which is the convention the deleted-comment recovery uses (BR-5-5). The scheduler posts the retrigger under the existing holds (BR-5-6).

The sweep never posts a request itself. It records one `head_drift_recovered` event when it creates the item, so the timeline explains why the PR re-entered the queue. The sweep runs after the direct comment check, so a pause enqueue from the same tick already holds the PR.

## 3. Enqueue

Sources: [`EnqueueService`](../src/EnqueueService.ts), [`queueRepository`](../src/db/queueRepository.ts).

Every detected comment flows through one handler that decides, in order: dismissal, ignore rule, classification branch, then enqueue.

<a id="br-3-1"></a>

### Already-reviewed dismissal

A completed review only dismisses comments from runs it already saw. CodeRabbit edits its comment in place per push, so an edit newer than the recorded verdict is a new run and must flow through the normal branches. When a completed review is already recorded for the PR and the comment's update time is not newer than that recorded review's update time, the comment is dismissed as already reviewed. The dismissal still advances the freshness latch, or the direct check would re-detect the comment on every scan.

<a id="br-3-2"></a>

### Exclusion

When an ignore rule matches the PR's author login or current title (BR-2-7), the handler resolves the PR's active item as `excluded` and enqueues nothing. The exclusion runs inside the same transaction as the comment upsert, so the freshness latch advances and the direct check does not re-detect the comment on every scan. It runs before the classification branches, so a rule the operator wrote by hand wins over the classification of the comment that arrived.

A comment that is also a permanent refusal still records the PR's refusal mark before the exclusion returns. The item resolves as `excluded`, but the mark keeps the PR out of the deleted-comment recovery path (BR-5-5) after the operator removes the rule.

A comment that carries a review verdict records that review before the exclusion returns, so the PR does not look unreviewed once the operator removes the rule.

The exclusion records one event naming the matched field and the pattern, so the dashboard can show why a PR was left out. A match on a PR that holds no active item records nothing and logs only, except an ignored refusal: it creates a resolved `excluded` item so the dashboard re-queue can still clear the refusal mark (BR-7-5).

Removing the rule does not restore the item by itself. The comment can reopen the item through the enqueue path once it changes (BR-3-4), the startup ignore-rule sweep resolves items whose rule arrived after they were enqueued (BR-6-3), and the dashboard re-queue returns an excluded item to pending (BR-7-5). A PR that carries the permanent refusal mark never enqueues or reopens an item, so an ignored refusal leaves its `excluded` state through the dashboard re-queue alone.

<a id="br-3-3"></a>

### Classification branches

| Comment classification                         | Enqueue behavior                                                                                                                        |
| ---------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `review_limited`                               | Enqueue with a per-item cooldown: the comment's update time plus its stated wait (`REVIEW_LIMIT_FALLBACK_WAIT_SEC` when none is stated) |
| `review_skipped`                               | Enqueue with no cooldown — the skip is cleared by a full-review request, which is the only path to a review                             |
| `review_refused`                               | Never enqueue — resolve the PR's active item as `permanently_refused` and mark the PR as refused                                        |
| `review_approved` / `review_changes_suggested` | Never enqueue — record the completed review (verdict, comment, and head sha at review time)                                             |
| `unknown`                                      | Never reaches this point (filtered at detection)                                                                                        |

A refusal resolves instead of enqueuing, because no review request can clear it. The PR is marked refused in the same step, which is what holds it out of the deleted-comment recovery path (BR-5-5). A refusal that arrives when the PR has no active item still marks the PR refused and creates a resolved `permanently_refused` item, so the dashboard re-queue can restore the PR. When a row with the same `source_comment_id` already exists, the refusal path reuses that row as `permanently_refused` instead of inserting a second row.

A comment that carries no verdict never enqueues once a recorded review covers the current head (`reviewed_head_sha` equals `head_sha`). The recorded review fulfils every request for that head, so a second request only adds noise. Verdict comments skip this guard, because recording the verdict is their work.

<a id="br-3-4"></a>

### Deduplication

The enqueue decision depends on the existing item for the same PR and source comment:

| Existing item | Condition                                                                                                                                           | Outcome                                                                                                                                                                                      |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `retriggered` | Same source comment, same run ID                                                                                                                    | No-op — already retriggered                                                                                                                                                                  |
| `retriggered` | Same source comment, incoming run ID absent                                                                                                         | No-op — stored run ID preserved                                                                                                                                                              |
| `retriggered` | Same source comment, `review_skipped` comment re-edited by a push, PR head not yet reviewed, and trigger older than `REVIEW_DETECTION_LOOKBACK_SEC` | Reopen as `pending` — the scheduler re-triggers a full review; adopting the edit in place deadlocks the item because the re-edit is a skip, not a review                                     |
| `retriggered` | Same source comment, incoming run ID known and differing from (or absent in) the stored run ID (and the reopen above did not apply)                 | Adopt in place — update `source_comment_run_id` and refresh `retriggered_at`; the in-flight run fulfills the outstanding trigger; no new item, no new retrigger comment                      |
| `retriggered` | Different source comment                                                                                                                            | Recycle — the item adopts the new source comment (and its run ID) in place; no new item is created                                                                                           |
| `resolved`    | Same source comment, resolved within the last 5 minutes, no reopenable edit                                                                         | No-op — recently-resolved loop guard                                                                                                                                                         |
| `resolved`    | Same source comment, still inside the cooldown window, no reopenable edit                                                                           | No-op                                                                                                                                                                                        |
| `resolved`    | Reopenable resolution (`review_completed`, `failed`, `skipped`, `excluded`, `stale_comment`) and the comment was updated after the resolution       | Reopen as `pending` even when a resolved guard matches; attempts and skip bookkeeping reset; `source_comment_run_id` and `cooldown_until` updated; the item keeps or rejoins the queue order |
| `resolved`    | Resolution `stale_comment` and the source comment becomes `review_refused`                                                                          | No reopen — the refusal path keeps its terminal behavior and reuses the existing row as `permanently_refused`                                                                                |
| `resolved`    | Resolution `permanently_refused`, whatever the comment state                                                                                        | No-op — a permanent refusal never reopens; only the dashboard re-queue action returns the item to `pending`                                                                                  |
| `resolved`    | Comment not updated since the resolution                                                                                                            | No-op                                                                                                                                                                                        |
| `pending`     | Any (creation conflict)                                                                                                                             | No-op — already queued                                                                                                                                                                       |
| None          | —                                                                                                                                                   | Create a `pending` item and append it to the end of the queue order                                                                                                                          |

New items join the queue order at the end (behind every positioned item, in creation order).

A PR that carries the permanent refusal mark enqueues nothing. The handler returns before the rows above, so an edited source comment cannot reopen an item and a new rate-limit or skip comment cannot create one. Only the dashboard re-queue clears the mark (BR-7-5).

## 4. Scheduler selection and skip reasons

Sources: [`scheduler`](../src/scheduler.ts), [`computeSchedulerBackoff`](../src/utils/computeSchedulerBackoff.ts), [`queueRepository`](../src/db/queueRepository.ts), [`systemStateRepository`](../src/db/systemStateRepository.ts).

The scheduler runs on `SCHEDULER_TICK_INTERVAL_SEC` and triggers at most one item per tick. Each tick applies the gates in order:

1. Prune terminal PRs.
2. Resolve stale retriggered items — any item still `retriggered` after `SCHEDULER_MAX_RETRIGGER_AGE_SEC` resolves as `failed`.
3. Pause — while the scheduler is paused, the tick stops before any selection or trigger.
4. Awaiting-acknowledgement hold — while the oldest outstanding request on an open PR is younger than `SCHEDULER_RETRIGGER_SPACING_SEC`, the tick stops. This is the global spacing rule: no new request while a prior request may still be being processed.
5. Account cooldown — while the recorded next-review-available time is in the future, the tick stops.
6. Detection-poll hold — while a detection poll started and has not completed, the tick stops before selection. The hold ends after `SCHEDULER_STALE_SCAN_MULTIPLIER` times the poll interval, so a poll that died cannot stop the scheduler.
7. Select and trigger one item.

<a id="br-4-1"></a>

### Per-candidate selection

Candidates come from the effective order (pending and retriggered), restricted to `pending`, in queue order. For each candidate in order:

| Candidate condition                                     | Action                                                 |
| ------------------------------------------------------- | ------------------------------------------------------ |
| Per-item cooldown still running                         | Skip (`cooldown`); the skip is recorded with a counter |
| Created less than `SCHEDULER_RETRIGGER_SPACING_SEC` ago | Skip (`settling`); the skip is recorded with a counter |
| PR merged                                               | Resolve `pr_merged`                                    |
| PR closed without merge                                 | Resolve `pr_closed_without_merge`                      |
| Otherwise                                               | Select and trigger                                     |

A skip is only recorded if the item is still `pending` — a concurrently resolved item is not re-skipped.

A single tick fetches at most `SCHEDULER_MAX_PR_STATE_FETCHES_PER_TICK` candidate PR states (default 5). Once a tick has made that many state fetches without finding an open PR, the scan stops and the remaining candidates are reconsidered on the next tick. Cooldown and settling skips do not count toward the cap, so a run of cooled-down items at the front of the queue cannot starve the scan.

<a id="br-4-2"></a>

### Attempts and backoff

- Attempts increment on every trigger outcome, success and failure alike, so the item always reaches the cap.
- When attempts reach `MAX_RETRIGGER_ATTEMPTS` the item resolves as `failed` — including when every trigger succeeded, capping total retriggers to prevent indefinite loops.
- On failure: `RETRIGGER_ITEM_NOT_PENDING` races are skipped; a rescheduled item is moved to its replacement source comment; a stale-comment skip resolves as `stale_comment`; `RETRIGGER_HEAD_ALREADY_REVIEWED` resolves as `review_completed`, because the recorded review already did the work; terminal HTTP (404/410) resolves as `failed`; anything else backs off — the item parks as `retriggered` with an incremented attempt count and is left to the review detector or the stale-retriggered timeout, never re-selected by the scheduler.
- The backoff schedule is exponential: base times 2 to the attempt power, capped at the maximum (`SCHEDULER_RETRY_BACKOFF_BASE_SEC`, `SCHEDULER_RETRY_BACKOFF_MAX_SEC`).

The last scheduler tick time is recorded after every tick; the dashboard uses it to flag a stale scheduler.

## 5. Trigger paths

Sources: [`ReviewTrigger`](../src/ReviewTrigger.ts), [`StalePrRecoverer`](../src/StalePrRecoverer.ts), [`coderabbitGitHubClient`](../src/github/coderabbitGitHubClient.ts), [`buildCommentBody`](../src/github/buildCommentBody.ts).

Only `pending` items can be triggered. Both the scheduler and the dashboard call the same trigger; they differ only in the trigger source recorded on the posted comment (scheduler triggers include a diagnosis line; dashboard triggers do not).

<a id="br-5-1"></a>

### The posted request

The trigger posts one comment containing the full-review command (`@coderabbitai full review`) plus metadata: a generated run id, the trigger source, and — for scheduler triggers — the diagnosis (source comment state, stated wait). It is posted as a reply to the source comment when one exists and is still actionable, or with no reply target when the source comment is gone.

One run id is generated per posted request, so every retrigger of the same item gets its own. It is printed in the comment footer as `run=<uuid>`, and the same value is recorded on the retriggered event and on the queue item, so a run id copied from a comment identifies both the event and the item behind it. This run id is unrelated to the CodeRabbit Run ID the poll loop observes on CodeRabbit's own comments.

<a id="br-5-2"></a>

### Source comment decision

The trigger first refetches the source comment that caused the enqueue:

| Source comment state                                                  | Action                                                                                |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| Still a rate-limit comment (no own marker)                            | Post the retrigger replying to it                                                     |
| Now classified `review_skipped` or `review_refused`                   | Post the retrigger replying to it — a skip or a refusal becomes a full-review request |
| Gone (404/410) and no newer rate-limit comment on the PR              | Post the retrigger with no reply target                                               |
| Gone (404/410) and a newer rate-limit comment exists                  | Reschedule the item onto the newer comment                                            |
| Replaced by a newer rate-limit comment                                | Reschedule the item onto the replacement                                              |
| No longer a rate-limit comment and no newer rate-limit comment exists | Resolve `stale_comment` — nothing left to request against                             |
| Replacement comment deleted between listing and fetch                 | Backoff and retry later                                                               |

The Gone (404/410) rows govern both paths that refetch a source comment. The trigger reschedules or posts without a reply target as the table says, and the edit-detection path of BR-6-1 reads the same terminal status as a gone comment and falls through to the reviews-API fallback.

The `review_refused` row serves the operator re-queue: an item returned to `pending` still points at the refused comment, so the trigger must accept that classification. Without the row the item would resolve as `stale_comment` instead of posting.

<a id="br-5-3"></a>

### Cooldown after posting

Every posted request starts an account cooldown of `CODERABBIT_ACCOUNT_COOLDOWN_SEC`: the next-review-available time is set to the later of its current value and now plus the cooldown. The PR's request count and last-request time are updated.

<a id="br-5-4"></a>

### Rescheduling onto a replacement comment

When the source comment was replaced, the item adopts the replacement's comment id and URL, its attempt count increments, and the next-review-available time extends to the replacement's update time plus its stated wait (`REVIEW_LIMIT_FALLBACK_WAIT_SEC` when none) plus `REVIEW_LIMIT_BUFFER_SEC`.

<a id="br-5-5"></a>

### Recovery from a deleted comment

The recovery covers PRs that had a request posted but never received a review or acknowledgement. A PR enters the set only when it has no active item, was not resolved in the last 5 minutes, and holds no recorded review for the current head. The recovery feeds a synthetic rate-limit comment through detection, so the PR re-enters the queue and receives a retrigger with no reply target. This restores PRs whose rate-limit comment was deleted. The synthetic comment carries an invented id that no GitHub comment holds, so the edit detector reads the terminal status of its fetch as a gone comment and the item keeps resolving through the reviews-API fallback rather than failing on every tick.

The recovery compares times with `julianday()`, because Prisma writes datetimes as `2026-10-24T04:01:59.109+00:00` and a text compare against `datetime('now')` never matches that shape. The same holds for the resolved-in-the-last-5-minutes guard: a text compare leaves the guard open, so the recovery re-queues the same PR a few seconds after each resolution.

A PR marked as permanently refused is excluded from that query until the operator re-queues it. Without the exclusion the recovery path would return the PR to the queue a few minutes after the refusal resolved it, and the loop would restart.

A PR that an ignore rule matches is dropped from the recovered set before the synthetic comment is built. The recovery path builds its own comment, so the exclusion cannot come from the detection funnel; without this guard the recovery would re-queue a PR the operator left out of monitoring.

<a id="br-5-6"></a>

### Retrigger for a head-drift item

A head-drift item (BR-2-8) carries no real source comment: its source id is synthetic and negative. The trigger refetches that id, GitHub answers 404, and the item posts its retrigger with no reply target, exactly as the deleted-comment recovery does (BR-5-5). The item records no source comment type, so the review detector accepts the newest completed review in the lookback window (BR-6-2) instead of requiring a head or run match.

Every scheduler retrigger first asks whether a recorded review covers the current head. When one does, the trigger posts nothing and returns `RETRIGGER_HEAD_ALREADY_REVIEWED`, and the scheduler resolves the item as `review_completed`. The check runs before the source-comment fetch, so a stale queue entry costs no GitHub call. A dashboard retrigger skips the check, because the operator may want a second review of the same head.

## 6. Review detector and edit detection

Sources: [`ReviewDetector`](../src/ReviewDetector.ts), [`EditDetector`](../src/EditDetector.ts), [`coderabbitGitHubClient`](../src/github/coderabbitGitHubClient.ts).

The review detector watches `retriggered` items on `POLL_INTERVAL_SEC` and resolves them when CodeRabbit completes its review. An item whose PR is already merged or closed resolves immediately.

<a id="br-6-1"></a>

### Edit detection

CodeRabbit edits its comment in place per run. The detector refetches the source comment and acts only when the fresh update time is newer than the last sighting:

| Fresh comment classification                                                            | Action                                                                                                   |
| --------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| Verdict (`review_approved` / `review_changes_suggested`)                                | Resolve `review_completed`; record the review (comment, verdict, head sha at review time)                |
| `review_refused`                                                                        | Resolve `permanently_refused`; mark the PR as refused                                                    |
| `review_skipped` with an unchanged run                                                  | Falls through to the reviews-API fallback; resolves `skipped` only when no review matches                |
| `review_skipped` with a new run, head not yet reviewed and trigger stale                | Reopen as `pending` so the scheduler re-triggers; adopting the re-edit in place would deadlock the item  |
| `review_skipped` with a new run, head already reviewed, head unknown, or trigger recent | Adopt the run in place (update `source_comment_run_id`, restart the retrigger clock); stay `retriggered` |
| Gone — GitHub answers 404 or 410 for the source comment                                 | No resolution — fall through to the reviews-API fallback, scoped by the source comment's stored type     |
| Still a rate-limit comment, or not edited since the last sighting                       | No resolution — fall through to the reviews-API fallback                                                 |

<a id="br-6-2"></a>

### Reviews-API fallback

When edit detection cannot resolve the item, the detector looks back `REVIEW_DETECTION_LOOKBACK_SEC` from the retrigger time and consults the GitHub reviews API for a completed review by the CodeRabbit bot. The API returns reviews oldest-first, so the detector scans every page and keeps the newest accepted review. A review is accepted in tier order, scoped by the source comment's classification: commit matching is primary for the `review_skipped` flow (where the trigger is the only path to a review), while other flows keep run-only matching so a commit-matched review from another run is not accepted.

For a `review_skipped` source comment:

1. Its commit matches the PR head (`head_sha`, refreshed by the scanner every `PR_SCANNER_INTERVAL_SEC` — the DB head can lag a push by up to that window). A matching head commit is accepted even from a different run, because on small (<10-star) repos a triggered review runs from a walkthrough that never equals the source comment's run.
2. Its body Run ID equals the item's adopted run (`source_comment_run_id`) — accepted when the commit does not match, since a review from an earlier run was generated against an older push.
3. When neither a head nor a run is known (legacy rows), any completed review is accepted.

For any other source comment:

1. Its body Run ID equals the item's adopted run — exclusive: a review from any other run is rejected even if its commit matches.
2. When no run is known, any completed review is accepted.

The `last_coderabbit_review_at` fallback (a recorded review inside the same window also resolves the item as `review_completed`) applies only when no run is known; a known run that produced nothing must stay `retriggered` so the stale-retriggered sweep can fail it after `SCHEDULER_MAX_RETRIGGER_AGE_SEC`. If nothing matches, the item stays `retriggered` and is checked again on a later tick.

A skip edit reaches this fallback too. CodeRabbit pauses its summary comment and can still post a review for the run the retrigger started, so the pause is not proof that no review exists. The detector resolves `skipped` only after the reviews API reports no match, and records the review as `review_completed` when one matches.

<a id="br-6-3"></a>

### Startup and recovery after downtime

The app survives downtime of minutes to days by converging through the existing sequential boot (detection and review-limit polling → review evaluation → scheduler sweep, each awaited with an immediate first tick; see `main.ts`):

- A comment re-edited during downtime carries a new CodeRabbit run ID. The first detection tick re-detects it (its freshness latch has not seen the edit); when the still-`retriggered` item's trigger is stale and its head unreviewed, detection reopens it as `pending` so the scheduler re-triggers, otherwise the enqueue adoption rule above rewrites its run tracking in place, restarting the retrigger clock.
- The first review tick then evaluates the item under the tier order of BR-6-2: a `review_skipped` item resolves on a review whose commit matches the current head even when that review ran before the trigger was posted (a pre-trigger walkthrough), falling back to the adopted run when the commit does not match; other flows still require the adopted run, so a review from a run started before the trigger cannot resolve them.
- The scheduler's stale-retriggered sweep resolves as `failed` only items whose adopted run genuinely produced nothing after `SCHEDULER_MAX_RETRIGGER_AGE_SEC`.
- Before the detectors start, one refusal sweep re-reads the source comment of every active item and feeds each refusal through detection, so an item enqueued before the phrase list existed leaves the queue with the true reason instead of looping (see the exceptions below).
- Before the detectors start, one ignore-rule sweep re-matches the current rules against the current pull request row of every active item and resolves each match as `excluded`, so an item enqueued before the rule existed leaves the queue at boot.
- Before the detectors start, one stale-comment recovery sweep re-evaluates every resolved `stale_comment` item against its stored `coderabbit_comment` row. A stored `review_limited` or `review_skipped` comment updated after the resolution feeds through detection, so the queue reopens the item as `pending` with its `source_comment_run_id` and `cooldown_until` updated and its `queue_order` row kept. A stored comment that becomes `review_refused` never reopens as pending. The sweep recovers edits that arrived inside a resolved guard before the latch fix and were marked seen without moving the item.

No dedicated reconciliation process exists by design, with three deliberate exceptions: the startup refusal sweep, the startup ignore-rule sweep, and the startup stale-comment recovery sweep. Each exists because the normal path has no later evidence to act on: the refusal sweep re-reads the stored comment, the ignore-rule sweep re-reads the pull request row, and the stale-comment sweep re-reads the stored `coderabbit_comment` row whose edit the old latch hid. All sweeps run once, before the first detector tick, so no tick can enqueue a refused or excluded PR between boot and the sweep. Outside them, the same decision logic covers boot after downtime and steady-state operation. Writers that can race the review detector are guarded: the detector resolves only via `markResolvedIfStillRetriggered` (a lost race logs `resolutionLostRace` and skips the resolution), and the scheduler's stale sweep already uses a status-guarded `updateMany`. The pruner's unguarded `markResolved` is deliberate — terminal PR states take precedence over `review_completed` (invariant 9), so its overwrite direction is safe.

## 7. Queue order and dashboard retrigger

Sources: [`queueOrderRepository`](../src/db/queueOrderRepository.ts), [`queueOrderRoutes`](../src/routes/queueOrderRoutes.ts).

<a id="br-7-1"></a>

### Effective order

The effective order contains exactly the `pending` and `retriggered` items, sorted by position and then by creation order. Resolved items never appear. New items append at the end. Positions are renumbered on every move.

<a id="br-7-2"></a>

### Moving items

- Items move by UUID, one position per call, toward the requested boundary (`up` or `down`); multiple items may move together, preserving their relative order; items at the edge do not move.
- Any non-resolved item (pending or retriggered) can be moved to the top; resolved items are rejected.
- Reordering never affects cooldowns — cooldowns are enforced at trigger time by the scheduler, not by position.

<a id="br-7-3"></a>

### Retrigger now

The dashboard can trigger a `pending` item immediately, outside the scheduler's selection:

| State            | Retrigger-now outcome                                                |
| ---------------- | -------------------------------------------------------------------- |
| `pending`        | Trigger posted; the posted request still starts the account cooldown |
| `retriggered`    | Rejected — in retrigger cooldown                                     |
| `resolved`       | Rejected                                                             |
| Scheduler paused | Rejected unless an explicit pause override is supplied               |

Retrigger-now bypasses the scheduler gates (spacing, acknowledgement hold, account cooldown) — it is a manual act — but the posted request sets the same account-cooldown gate as a scheduler trigger.

<a id="br-7-4"></a>

### Mark reviewed

The dashboard can resolve any item as `manual_review` — a human attests the review is complete.

<a id="br-7-5"></a>

### Re-queue a permanently-refused or excluded item

The dashboard can return an item resolved as `permanently_refused` or `excluded` to `pending`. For a permanently-refused item, this is the only way it leaves its resolution. The operator uses it after clearing the refusal cause, such as assigning the CodeRabbit review seat to the bot. For an excluded item, the operator uses it after the ignore rule no longer applies, when the enqueue path will not reopen the item by itself.

| Item state                                        | Re-queue outcome                                                                                                                                   |
| ------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `resolved` as `permanently_refused` or `excluded` | Returned to `pending`: resolution and resolved time cleared, attempt budget reset, the PR's refusal mark cleared, and the queue-order row restored |
| Any other resolution or status                    | Rejected as a conflict                                                                                                                             |
| Unknown UUID                                      | Rejected as not found                                                                                                                              |

The re-queue posts nothing. The item waits for the scheduler like any other `pending` item, so every gate still applies. If CodeRabbit refuses again, the item resolves as `permanently_refused` a second time. An item that still matches an ignore rule resolves as `excluded` again on the next detection.

The attempt budget resets because the cap is what ends retries: an item already at `MAX_RETRIGGER_ATTEMPTS` would resolve as `failed` on its first trigger after the re-queue.

<a id="br-8"></a>

## 8. Pruning

Sources: [`Pruner`](../src/Pruner.ts), [`PruneEvaluator`](../src/PruneEvaluator.ts).

Pruning runs at the start of every scheduler tick. It inspects the active items (pending and retriggered), fetches each PR's state in batches of five concurrent fetches, and resolves:

| PR state                   | Resolution                |
| -------------------------- | ------------------------- |
| Merged                     | `pr_merged`               |
| Closed without merge       | `pr_closed_without_merge` |
| Open, or state unfetchable | Kept — no action          |

Terminal resolutions remove the item from the effective order. Unfetchable state is treated as "still open" and rechecked on a later tick.

## 9. System state, pause, and account guard

Sources: [`systemStateRepository`](../src/db/systemStateRepository.ts), [`setPaused`](../src/routes/setPaused.ts), [`validateGitHubToken`](../src/validateGitHubToken.ts), [`parseGitHubRateLimitError`](../src/github/parseGitHubRateLimitError.ts), [`getSchedulerState`](../src/routes/getSchedulerState.ts), [`getStartup`](../src/routes/getStartup.ts), [`BootPhase`](../src/BootPhase.ts).

<a id="br-9-1"></a>

### Pause

The scheduler can be paused and resumed via the API. While paused, the scheduler stops before any selection or trigger; the only posting that remains possible is the dashboard retrigger with an explicit pause override.

<a id="br-9-2"></a>

### Global availability gate

A single next-review-available time gates every scheduler tick. It is set by detection (only ever later) and by every posted request (now plus the account cooldown), and it naturally expires as time passes. The dashboard displays it only while it is in the future.

<a id="br-9-3"></a>

### Scheduler staleness

The last scheduler tick time is recorded after every tick. The dashboard reads one of three scheduler states: `warming` while no heartbeat exists, `live` while the heartbeat is younger than `SCHEDULER_STALE_TICK_MULTIPLIER` times the tick interval, and `stale` after that. A backend that has not ticked yet therefore reads as warming, not as a broken scheduler. This is a display signal, not a control rule.

<a id="br-9-7"></a>

### Boot phase

The process serves the dashboard before the first GitHub scan settles. The listener starts before the token check and the detectors, and the first poll tick runs without blocking the start call. The process holds its boot phase in memory: `starting` before the first scan settles, `ready` after a scan settles without an error, and `failed` after a scan error. A skipped scan (interval gate or rate limit) counts as settled. A later successful scan clears a failed phase, and `ready` is terminal, so a failure after the first good scan never moves the phase back. `GET /api/startup` reads the phase from memory, so the image health check costs no database read. The dashboard shows a warming banner and marks each section's data unverified until the phase is ready.

<a id="br-9-4"></a>

### Startup token validation

On startup the maximizer verifies the GitHub token authenticates and that the repo filter resolves to at least one accessible repository. Validation failure is advisory — the app still starts, and posting may fail until the token is fixed.

<a id="br-9-5"></a>

### Account guard (GitHub API quota)

GitHub applies its quota to the account. One shared guard, `GitHubRateLimitGate`, stops all GitHub work in every service when GitHub reports a rate limit. GitHub reports two kinds. An exhausted primary quota arrives as a 403 or 429 with zero quota remaining. The guard waits until the reset time those headers name. A secondary (abuse) limit arrives as a 403 or 429. It carries a `retry-after` header or a message that names the limit. When the `retry-after` header holds a non-negative finite number of seconds, the guard waits that number of seconds. Otherwise the guard waits one minute, which is the minimum GitHub documents. A duration that appears only in the message text does not set the wait. A later error never shortens an active window, because the guard records only a later end time. The guard stores the end time in `system_state` under `github_rate_limit_reset_at`. A restart keeps the window that the previous run recorded. The guard also covers the quota read. When that read reports a rate limit, the tick stops before it touches the GitHub API again. Work that needs no GitHub call still runs while the window holds. One example is the local resolution of a merged or closed PR. A rate limit never becomes an item backoff. A dashboard retrigger during the window makes no GitHub call and answers HTTP 429 with the end time. This is the account guard that stops detection — and therefore posting — while the token is rate-limited.

<a id="br-9-6"></a>

### Dashboard surfaces

- Tracked PRs: open PRs never acknowledged by CodeRabbit and with no active item — the "awaiting acknowledgement" view. The acknowledgement watch covers every open PR on this view whose request is still outstanding, because a closed or merged PR never holds that watch. PRs CodeRabbit never touched appear too, sorted by last review time. When a walkthrough-summary comment (`review_stack_entry_start`) appears on such a PR, its comment time is recorded as `last_coderabbit_review_at` — evidence of the walkthrough without classifying it as a verdict. A row whose PR matches an ignore rule shows an "Ignored" badge instead of a review state, with the matched field and pattern in the badge title, so the operator can see why the PR is left out.
- Skipped items: the most recent items the scheduler skipped for cooldown or settling.
- Events: every recorded event, newest first, each entry rendered with the same plain-language reading the probes record. Repo and PR chips narrow the events loaded so far; a run id copied from a posted comment footer can be pasted into the Run box, which refetches the timeline filtered by that run and reports the filtered total. The filter is server-side, so it reaches events beyond the loaded pages.
- Activity list: recent items with their status and last activity. The list orders and filters items by `last_activity_at`, the most recent of `created_at`, `retriggered_at`, `failed_at`, and `resolved_at`. The backend derives `activity_status` for each item, and the dashboard renders it without applying status rules. The pill records the queue operation: `Queued` for a pending item, `Awaiting CodeRabbit review` for a retriggered item without an acknowledgement, `CodeRabbit: review in progress` after an acknowledgement, and the resolution pill for a resolved item. Active rows show one source badge: `rate limit`, `skip`, `refused`, `head drift`, `comment gone`, or `unknown`. Resolved rows show no badge. A pending row with an active `cooldown_until` includes that timestamp in the badge, and the dashboard appends the remaining wait, for example `rate limit · 41m`. The pill links to `source_comment_url`, with `retrigger_comment_url` as the fallback for a retriggered row with no source url. Queue Order renders the same `activity_status` object for its first row. Each item links the repo name to the repository and the title to the PR, and shows the run id of its latest retrigger beside the PR link, so the run a comment names can be matched to the item that posted it.

## 10. Fewer-than-10-stars behavior

Sources: [`EnqueueService`](../src/EnqueueService.ts), [`DirectCommentChecker`](../src/DirectCommentChecker.ts), [`detectorPoll`](../src/detectorPoll.ts), [`extractCoderabbitRunId`](../src/utils/extractCoderabbitRunId.ts), [`schemas/lengths`](../src/schemas/lengths.ts), [`pullRequestRepository`](../src/db/pullRequestRepository.ts).

On repos with fewer than 10 stars, CodeRabbit posts a "Review available on request" comment instead of reviewing. The comment search path also searches the "review available" phrase, so the skip comment is discoverable even on PRs beyond the direct-check cap. The maximizer must turn that comment into a full-review request — without ever pressuring CodeRabbit while it is working.

Rabbit Maximizer never proactively requests a review on an observed push. It lets CodeRabbit detect the push, waits out CodeRabbit's processing, and acts only on the comment CodeRabbit adds or updates for the new head. It must never post a request while CodeRabbit is still processing a new push.

<a id="br-10-1"></a>

### The two holds

- **Acknowledgement hold** — after the maximizer's own request, CodeRabbit replies with an auto-generated acknowledgement ("auto-generated reply by CodeRabbit"). The poll loop watches for that reply on every open PR whose request is still outstanding and records it; until it is seen, the scheduler holds new requests until the request is older than `SCHEDULER_RETRIGGER_SPACING_SEC`. This covers the maximizer's own requests.
- **Push-processing hold (sha-based inference)** — a push produces no acknowledgement: CodeRabbit silently processes it, then adds or updates a comment. Push processing is therefore inferred from the head sha. The maximizer tracks the head sha, the head commit's time, and the sha at the last recorded review (`head_sha`, `head_committed_at`, `reviewed_head_sha`), and keeps an append-only history of every observed sha. A push is a head sha change; a push after a recorded review is `head_sha != reviewed_head_sha`. These signals are the evidence trail. The comment path enforces the rule above: it acts only on the comment CodeRabbit adds or updates for the new head. The head-drift sweep (BR-2-8) is the one bounded exception: it acts on the absence of a comment, and only after the push is older than `HEAD_DRIFT_GRACE_SEC`.

<a id="br-10-2"></a>

### Act only on the comment

Every action in the system starts from a CodeRabbit comment for the current head. Comment bodies are the input contract: classification markers (rate limit, skip, completion signals) and the stated wait time are all read from the comment.

<a id="br-10-3"></a>

### The Run ID as the per-run evidence key

CodeRabbit stamps each comment with a Run ID that changes on every run. The maximizer records the Run ID with every detection and observes transitions (first seen, changed, cleared) as evidence of CodeRabbit runs. Run IDs are capped at 75 characters. The Run ID never drives the freshness decision — a run also bumps the comment's update time, and the update-time comparison is the decision input.

<a id="br-10-4"></a>

### Decision table: comment classification by run freshness

A comment is fresh when the maximizer has not seen it at or after its current update time, and when it is newer than the recorded review (if any). A comment is stale when the maximizer already processed it at or after its current update time.

| Classification             | Fresh run                                                | Stale (already seen)                             |
| -------------------------- | -------------------------------------------------------- | ------------------------------------------------ |
| `review_limited`           | Enqueue with per-item cooldown from the stated wait      | Ignored — latch and dedupe suppress reprocessing |
| `review_skipped`           | Enqueue with no cooldown — full-review request warranted | Ignored                                          |
| `review_refused`           | Resolve as `permanently_refused`; never enqueue          | Ignored                                          |
| `review_approved`          | Record the completed review; never enqueue               | Ignored                                          |
| `review_changes_suggested` | Record the completed review; never enqueue               | Ignored                                          |
| `unknown`                  | Ignored — never acted on                                 | Ignored                                          |

A comment whose update time is not newer than the recorded review is dismissed as already reviewed — an older run's comment must not re-open work that a newer run already completed.

<a id="br-11"></a>

## 11. Configuration reference

All keys are environment variables. Defaults are stated; validation invariants follow.

| Key                                                                              | Meaning                                                                                                           | Default                                                           |
| -------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| `REPO_FILTER`                                                                    | Repos to monitor: `owner/*` (all accessible repos of the owner) or `owner/repo` (single repo)                     | Required                                                          |
| `GITHUB_PAT`                                                                     | GitHub token for search, comment, and posting calls                                                               | Required                                                          |
| `HEAD_DRIFT_GRACE_SEC`                                                           | Wait after a push before the head-drift sweep enqueues the PR                                                     | 900                                                               |
| `POLL_INTERVAL_SEC`                                                              | Detection tick interval                                                                                           | 90                                                                |
| `PR_SCANNER_INTERVAL_SEC`                                                        | Minimum interval between PR scans                                                                                 | 300                                                               |
| `MAX_DIRECT_CHECK_PRS`                                                           | Cap on the number of PRs the direct comment check inspects per scan                                               | 125                                                               |
| `SCHEDULER_TICK_INTERVAL_SEC`                                                    | Scheduler tick interval                                                                                           | 10                                                                |
| `SCHEDULER_RETRIGGER_SPACING_SEC`                                                | Minimum spacing between review requests; also the settling wait for new items and the acknowledgement hold window | 180                                                               |
| `CODERABBIT_ACCOUNT_COOLDOWN_SEC`                                                | Account cooldown after each posted request                                                                        | 3600                                                              |
| `CODERABBIT_PHRASES_ACKNOWLEDGEMENT`                                             | Phrases that mark CodeRabbit's acknowledgement reply; a JSON array or a single phrase                             | `["auto-generated reply by CodeRabbit"]`                          |
| `CODERABBIT_PHRASES_APPROVAL`                                                    | Phrases that mark a completed review with no actionable comments; a JSON array or a single phrase                 | `["No actionable comments were generated in the recent review."]` |
| `CODERABBIT_PHRASES_CHANGES_SUGGESTED`                                           | Phrases that mark a completed review with actionable comments; a JSON array or a single phrase                    | `["Actionable comments posted:"]`                                 |
| `CODERABBIT_PHRASES_PAUSE`                                                       | Phrases that mark CodeRabbit's pause of automatic reviews; a JSON array or a single phrase                        | `["review paused by coderabbit.ai"]`                              |
| `CODERABBIT_PHRASES_RATE_LIMIT`                                                  | Phrases that mark a CodeRabbit review-limit comment; a JSON array or a single phrase                              | `["rate limited by coderabbit.ai"]`                               |
| `CODERABBIT_PHRASES_REFUSAL`                                                     | Phrases that mark a CodeRabbit comment as a permanent refusal; a JSON array or a single phrase                    | `["without an assigned CodeRabbit review seat"]`                  |
| `CODERABBIT_PHRASES_SKIP`                                                        | Phrases that mark a CodeRabbit skipped review; a JSON array or a single phrase                                    | `["skip review by coderabbit.ai"]`                                |
| `CODERABBIT_PHRASES_WALKTHROUGH`                                                 | Phrases that mark a CodeRabbit walkthrough summary; a JSON array or a single phrase                               | `["review_stack_entry_start"]`                                    |
| `IGNORE_AUTHORS`                                                                 | Author logins to leave out of monitoring; unanchored regular expressions, a JSON array or a single pattern        | `["^dependabot\\[bot\\]$"]`                                       |
| `IGNORE_TITLES`                                                                  | PR titles to leave out of monitoring; unanchored regular expressions, a JSON array or a single pattern            | `[]`                                                              |
| `REVIEW_LIMIT_FALLBACK_WAIT_SEC`                                                 | Wait applied when a rate-limit comment states no wait                                                             | 3600                                                              |
| `REVIEW_LIMIT_BUFFER_SEC`                                                        | Extra wait added when rescheduling onto a replacement comment                                                     | 60                                                                |
| `MAX_RETRIGGER_ATTEMPTS`                                                         | Attempt cap per item; the item resolves as failed at the cap                                                      | 10                                                                |
| `SCHEDULER_MAX_RETRIGGER_AGE_SEC`                                                | Age at which a retriggered item resolves as failed                                                                | 259200                                                            |
| `SCHEDULER_MAX_PR_STATE_FETCHES_PER_TICK`                                        | Max candidate PR-state lookups per tick while scanning for the next due item                                      | 5                                                                 |
| `SCHEDULER_RETRY_BACKOFF_BASE_SEC`                                               | Base of the exponential failure backoff                                                                           | 60                                                                |
| `SCHEDULER_RETRY_BACKOFF_MAX_SEC`                                                | Cap of the exponential failure backoff                                                                            | 3600                                                              |
| `REVIEW_DETECTION_LOOKBACK_SEC`                                                  | Lookback window for the reviews-API fallback                                                                      | 7200                                                              |
| `SCHEDULER_STALE_SCAN_MULTIPLIER`                                                | Multiplier for the poll interval that bounds the wait for an in-flight detection poll                             | 4                                                                 |
| `SCHEDULER_STALE_TICK_MULTIPLIER`                                                | Multiplier for the dashboard staleness signal                                                                     | 4                                                                 |
| `DETECTION_MODE`                                                                 | `poll` or `webhook`; the app runs the poll detector                                                               | `poll`                                                            |
| `WEBHOOK_SECRET`, `TUNNEL_URL`                                                   | Required when `DETECTION_MODE=webhook`                                                                            | Unset                                                             |
| `WEB_PORT`                                                                       | Dashboard API port                                                                                                | 3000                                                              |
| `GITHUB_API_TIMEOUT_SEC`                                                         | GitHub API call timeout                                                                                           | 10                                                                |
| `DATABASE_URL`                                                                   | Database location                                                                                                 | `file:./data/rabbit-maximizer.db`                                 |
| `PAUSE_NOTIFICATION_INITIAL_DELAY_SEC`, `PAUSE_NOTIFICATION_REPEAT_INTERVAL_SEC` | Pause-notification timing (dashboard configuration)                                                               | 1800, 900                                                         |
| `DASHBOARD_ACTIVITY_DEFAULT_DURATION`                                            | Default time range shown in the activity list                                                                     | `2d`                                                              |
| `DASHBOARD_ACTIVITY_PAGE_SIZE`                                                   | Number of activity list items requested per page                                                                  | 50                                                                |
| `DASHBOARD_POLL_INTERVAL_SEC`                                                    | Interval between dashboard data refreshes                                                                         | 30                                                                |
| `DASHBOARD_RELATIVE_TIME_REFRESH_SEC`                                            | Interval between relative-time label refreshes                                                                    | 60                                                                |
| `DASHBOARD_STARTUP_POLL_INTERVAL_SEC`                                            | Interval between dashboard startup status checks                                                                  | 1                                                                 |

Validation invariants: backoff max must be at least backoff base; retrigger spacing must be at least the poll interval and strictly less than the account cooldown; the review-detection lookback must be at most twice the account cooldown; webhook mode requires both the webhook secret and the tunnel URL; every entry of `IGNORE_AUTHORS` and `IGNORE_TITLES` must be non-empty and must compile as a regular expression.

<a id="br-12"></a>

## 12. Invariants

These rules must never be violated. Every change to the product must preserve them.

1. Rabbit Maximizer never proactively requests a review on an observed push. It lets CodeRabbit detect the push, waits out CodeRabbit's processing, and acts only on the comment CodeRabbit adds or updates for the new head. It must never post a request while CodeRabbit is still processing a new push. The head-drift sweep (BR-2-8) is the one exception: it enqueues only after the push is older than `HEAD_DRIFT_GRACE_SEC`, and it never posts a request itself.
2. No review request is ever posted while a prior request on an open PR is unacknowledged and younger than the retrigger spacing window.
3. No review request is ever posted inside the account cooldown.
4. A comment already seen at or after its current update time is never processed again.
5. A comment not newer than the recorded review never re-enqueues — an older run's comment cannot reopen completed work.
6. Comments carrying the maximizer's own marker are never acted on.
7. `unknown` comments are never acted on.
8. An item is never triggered more than `MAX_RETRIGGER_ATTEMPTS` times; at the cap it resolves as `failed`.
9. Terminal PR states always resolve the item: merged, closed without merge, deleted or otherwise unavailable (404/410), and stale retriggered items.
10. A paused scheduler never posts, except the dashboard retrigger with an explicit pause override.
11. When GitHub's API quota is exhausted, all polling stops until the quota reset time.
12. Resolved items never appear in the queue order and can never be reordered or retriggered.
13. The maximizer never posts a review request except in direct response to a detected CodeRabbit comment (or a recovery synthesized from a deleted comment or from a head no comment covers, BR-2-8).
14. A review from a run other than the item's adopted run never resolves the item, except when the source comment is `review_skipped` and the review's commit matches the PR head. When no run is known, a `review_skipped` item resolves only on a review matching the PR head; any other source comment resolves on the newest completed review.
15. A PR CodeRabbit permanently refused is never requested again until an operator re-queues it: its item never reopens, and the recovery path excludes it.
16. A PR an ignore rule matches never holds an active queue item: detection resolves its item as `excluded` instead of enqueuing, the recovery path drops it before the synthetic comment, and the startup sweep resolves any item that predates the rule.
