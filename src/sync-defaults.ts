/**
 * src/sync-defaults.ts — default git remote and refs the sync pushes to.
 *
 * Concern: the single place the default sync target is declared, so a caller
 * that omits an explicit remote/branch behaves identically everywhere.
 */

export const DEFAULT_GIT_REMOTE = 'origin';
export const DEFAULT_GIT_BRANCH = 'refs/worklog/data';

/**
 * Default wall-clock bound for a worklog ref fetch (5 minutes).
 *
 * This is a *stall* bound, not a throughput ceiling: a genuinely slow but
 * progressing fetch of a large JSONL is not killed while it keeps moving within
 * the bound. Operators on very slow links can raise it via the
 * `syncFetchTimeoutMs` config field or `WL_SYNC_FETCH_TIMEOUT_MS`.
 */
export const DEFAULT_SYNC_FETCH_TIMEOUT_MS = 300_000;

/**
 * Default wall-clock bound for a worklog ref push (20 minutes).
 *
 * Like the fetch bound this is a *stall* bound, not a throughput ceiling, but
 * it is deliberately generous: a legitimate full-snapshot push of the whole
 * JSONL was observed taking ~620 s (10 m 20 s), so 20 minutes leaves ~2× head
 * room before a stalled connection is cut short. Without it a push whose SSH
 * connection stops draining waits forever. Operators on very slow links can
 * raise it via the `syncPushTimeoutMs` config field or
 * `WL_SYNC_PUSH_TIMEOUT_MS` (WL-0MXI98ZQY000D5VK).
 */
export const DEFAULT_SYNC_PUSH_TIMEOUT_MS = 1_200_000;
