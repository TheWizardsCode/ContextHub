/**
 * src/sync/refs.ts — last-synced-ref and remote-ref bookkeeping for sync.
 *
 * Concern: naming and materialising the local refs a sync reads (including
 * the dedicated `refs/worklog/remotes/…` namespace for worklog refs),
 * fetching the remote worklog ref, and persisting the last-synced-ref state
 * file that bounds the author-identity gate's commit scan.
 *
 * Extracted verbatim from `src/sync.ts` (WL-0MVP9R3PU004EGYE, child 4 of 6 of
 * the WL-0MVGKGMU400631VZ `src/sync.ts` decomposition). The five public
 * helpers are re-exported from the barrel; `fetchRemote`, `refExists` and
 * `fetchTargetRef` are owned here as module-internal plumbing, exported so
 * later extraction children can import them directly — they are NOT added to
 * the `./sync.js` public surface.
 */

import * as fs from 'fs';
import * as path from 'path';
import { execAsync, gitExecAsync, escapeShellArg, boundedGitExecAsync, GitTimeoutError } from './git-exec.js';
import type { GitTarget } from './types.js';

/**
 * Path of the last-synced-ref state file (mirrors the last-sync-time
 * pattern). Persists the remote tracking ref tip after each successful
 * non-dry-run sync so the next sync only inspects commits since that point.
 */
export function getLastSyncedRefPath(dataFilePath: string): string {
  return path.join(path.dirname(dataFilePath), 'last-synced-ref');
}

/**
 * Read the last-known sync point (remote tracking ref tip). Returns undefined
 * when the state file is absent, empty, or unreadable — the gate then scans
 * the whole remote ref history.
 */
export function readLastSyncedRef(dataFilePath: string): string | undefined {
  try {
    const raw = fs.readFileSync(getLastSyncedRefPath(dataFilePath), 'utf8').trim();
    return raw || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Persist the last-known sync point after a successful non-dry-run sync.
 */
export function writeLastSyncedRef(dataFilePath: string, refSha: string): void {
  try {
    fs.writeFileSync(getLastSyncedRefPath(dataFilePath), `${refSha}\n`, 'utf8');
  } catch {
    // Non-critical state file; a failed write only means the next sync scans
    // more history than necessary (the gate still runs).
  }
}

/**
 * Resolve the tip SHA of the remote tracking ref (used to persist
 * last-synced-ref). Returns undefined when the ref cannot be resolved.
 */
export async function getRemoteTrackingRefSha(remoteTrackingRef: string): Promise<string | undefined> {
  try {
    const { stdout } = await gitExecAsync(`git rev-parse ${escapeShellArg(remoteTrackingRef)}`);
    return stdout.trim() || undefined;
  } catch {
    return undefined;
  }
}

/** Wall-clock bound for the local ancestry probe (a local `merge-base`). */
const ANCESTRY_CHECK_TIMEOUT_MS = 10_000;

/**
 * Verdict of {@link isAncestorOf}.
 *
 * - `ancestor` — `descendantRef` still contains `ancestorRef` in its history.
 * - `not-ancestor` — the chain was rewritten (force push / foreign snapshot).
 * - `unknown` — the refs could not be resolved (missing state, bad object,
 *   timeout); callers must fail open rather than assume the worst.
 */
export type AncestryVerdict = 'ancestor' | 'not-ancestor' | 'unknown';

/**
 * Is `ancestorRef` an ancestor of `descendantRef`?
 *
 * Used by the delta-tip divergence check (WL-0MXF5GLUX000E8HY AC4b): a delta
 * tip cannot be compared by record counts (it is a partial subset by
 * construction), so genuine divergence on a delta tip is detected from the
 * remote chain no longer descending from the ref we last synced. One local git
 * call — no history walk, no JSONL parse — so it stays cheap on every sync.
 *
 * The command is bounded even though it is a local call: it runs inside the
 * sync's mutation lock, so a pathological repository must not hold the lock
 * indefinitely. A timeout (or any unresolvable object) yields `unknown`, which
 * callers treat as "no judgement" — a sync must never force a full snapshot it
 * cannot justify.
 */
export async function isAncestorOf(
  ancestorRef: string,
  descendantRef: string
): Promise<AncestryVerdict> {
  try {
    await boundedGitExecAsync(
      `git merge-base --is-ancestor ${escapeShellArg(ancestorRef)} ${escapeShellArg(descendantRef)}`,
      { timeoutMs: ANCESTRY_CHECK_TIMEOUT_MS }
    );
    return 'ancestor';
  } catch (err) {
    if (err instanceof GitTimeoutError) return 'unknown';
    // `git merge-base --is-ancestor` exits 0 (ancestor), 1 (not an ancestor)
    // and >1 when a ref cannot be resolved (e.g. 128 for a bad object).
    const code = (err as { code?: number | null }).code;
    return code === 1 ? 'not-ancestor' : 'unknown';
  }
}

async function fetchRemote(remote: string): Promise<void> {
  await boundedGitExecAsync(`git fetch ${escapeShellArg(remote)}`);
}

export function getRemoteTrackingRef(remote: string, branchOrRef: string): string {
  // For a named branch like "worklog-data", track it as refs/remotes/origin/worklog-data.
  // For an explicit ref like "refs/worklog/data", DO NOT track it under refs/remotes/...
  // because that namespace is reserved for remote-tracking branches and can collide with
  // real branches like "worklog/data" and/or reject non-fast-forward updates.
  //
  // Instead, keep a local-only tracking ref under refs/worklog/remotes/<remote>/...
  if (branchOrRef.startsWith('refs/')) {
    const suffix = branchOrRef.slice('refs/'.length);
    return `refs/worklog/remotes/${remote}/${suffix}`;
  }

  return `refs/remotes/${remote}/${branchOrRef}`;
}

// Exposed for unit tests.
export const _testOnly_getRemoteTrackingRef = getRemoteTrackingRef;

async function refExists(ref: string): Promise<boolean> {
  try {
    await execAsync(`git show-ref --verify --quiet ${escapeShellArg(ref)}`);
    return true;
  } catch {
    return false;
  }
}

export async function fetchTargetRef(target: GitTarget): Promise<{ hasRemote: boolean; remoteTrackingRef: string }> {
  const remoteTrackingRef = getRemoteTrackingRef(target.remote, target.branch);

  if (target.branch.startsWith('refs/')) {
    // Default git fetch refspec does not include custom refs/*, so fetch it explicitly.
    // If it doesn't exist yet, treat as "no remote".
    try {
      await boundedGitExecAsync(
        // Force-update the local tracking ref so stale/colliding local refs don't block sync.
        `git fetch ${escapeShellArg(target.remote)} ${escapeShellArg(`+${target.branch}:${remoteTrackingRef}`)}`
      );
    } catch (err) {
      // A bounded-fetch timeout must reach the CLI unchanged: converting it to
      // `hasRemote:false` would hide the stall and let sync carry on against a
      // stale ref (WL-0MXB2H10H006BYTQ AC3).
      if (err instanceof GitTimeoutError) throw err;
      // Avoid silently treating fetch failures as "ref missing"; that can lead to overwriting
      // an existing remote data ref from an orphan branch.
      let remoteExists = false;
      try {
        const { stdout } = await boundedGitExecAsync(
          `git ls-remote --exit-code ${escapeShellArg(target.remote)} ${escapeShellArg(target.branch)}`
        );
        remoteExists = !!stdout.trim();
      } catch (lsErr) {
        if (lsErr instanceof GitTimeoutError) throw lsErr;
        remoteExists = false;
      }

      if (remoteExists) {
        throw new Error(`Failed to fetch existing remote ref ${target.branch} from ${target.remote}`);
      }

      return { hasRemote: false, remoteTrackingRef };
    }

    const hasRemote = await refExists(remoteTrackingRef);
    if (!hasRemote) {
      // If the remote ref exists but we can't materialize a local tracking ref,
      // treat it as an error to avoid overwriting the remote from an orphan branch.
      let remoteExists = false;
      try {
        const { stdout } = await boundedGitExecAsync(
          `git ls-remote --exit-code ${escapeShellArg(target.remote)} ${escapeShellArg(target.branch)}`
        );
        remoteExists = !!stdout.trim();
      } catch (lsErr) {
        if (lsErr instanceof GitTimeoutError) throw lsErr;
        remoteExists = false;
      }

      if (remoteExists) {
        throw new Error(`Failed to create local tracking ref for ${target.branch} from ${target.remote}`);
      }
    }

    return { hasRemote, remoteTrackingRef };
  }

  // Standard branch fetch. This will populate refs/remotes/<remote>/<branch>.
  await boundedGitExecAsync(`git fetch ${escapeShellArg(target.remote)} ${escapeShellArg(target.branch)}`);
  return { hasRemote: await refExists(remoteTrackingRef), remoteTrackingRef };
}
