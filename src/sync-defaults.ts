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
