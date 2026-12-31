/**
 * packages/herdr/src/dispatcher-claim-sweep.ts — the automated sweep for
 * stranded dispatcher claims and pending claim releases
 * (SA-0MXQ493DA006RB9E AC1/AC4).
 *
 * Two jobs, in order:
 *
 *  1. Execute pending-release entries recorded by an aborted dispatch whose
 *     CAS rollback failed (retried once, then recorded — AC1). An entry
 *     superseded by a newer claim-attempt record is dropped without touching
 *     the item.
 *  2. Release dispatcher-family claims that have NO dispatch record (neither
 *     claim-attempt evidence nor a success dispatch marker for the claim's
 *     tier), NO matching live pane and NO live claim-lock holder — the
 *     2026-12-16 stranded-claim class (AC4). Every release is CAS-guarded by
 *     the rollback seam on the observed claim assignee; a failed release is
 *     itself recorded as a pending-release entry for the next pass.
 *
 * Fail-closed: an unavailable item list, pane list or lock probe performs no
 * release at all (the sweep never guesses "no panes" from an error).
 */

import {
  isDispatcherAssignee,
  dispatcherKindForClaim,
} from './assignee-identities.js';
import { extractWorkItemIdsFromText } from './pane-label.js';
import { readDowntimeLogEntries } from './downtime-log-entries.js';
import type { ClaimHolderVerdict } from './claim-lock.js';
import {
  claimHasDispatchRecord,
  isClaimAttemptInFlight,
  pendingReleaseSuperseded,
  readClaimAttemptEntries,
  readPendingClaimReleases,
  releaseClaimWithPendingFallback,
  rewritePendingClaimReleases,
  type ClaimReleaseDeps,
  type DowntimeClaimAttemptEntry,
  type PendingClaimReleaseEntry,
} from './dispatcher-claim-lifecycle.js';
import type {
  DowntimeClaimExpected,
  RunningPanesResult,
} from './downtime-worker.types.js';

/** One work item carrying a dispatcher claim, as listed by the sweep seam. */
export interface DispatcherClaimItem {
  id: string;
  title?: string;
  status?: string;
  stage?: string;
  assignee?: string;
}

/** Injectable sweep seams (all backed by production deps in the worker). */
export interface DispatcherClaimSweepDeps extends ClaimReleaseDeps {
  listDispatcherClaimItems(cwd: string): Promise<DispatcherClaimItem[] | null>;
  getRunningDowntimePanes?: (cwd: string) => Promise<RunningPanesResult>;
  hasLiveClaimHolder?: (
    itemIds: string[],
    cwd: string,
  ) => Promise<Map<string, ClaimHolderVerdict> | null>;
}

/** Result of one sweep pass. */
export interface DispatcherClaimSweepResult {
  ok: boolean;
  reason?: 'items-unavailable' | 'pane-list-unavailable' | 'lock-probe-unavailable';
  considered: number;
  released: string[];
  pendingReleased: string[];
  skipped: number;
  failed: { itemId: string; pendingRecorded: boolean }[];
}

/** The CAS rollback expectation for one swept claim. */
function rollbackExpectationFor(item: DispatcherClaimItem): DowntimeClaimExpected {
  const assignee = item.assignee ?? '';
  if ((item.status ?? '').toLowerCase() === 'in_progress') {
    return {
      status: 'open',
      ...(item.stage !== undefined ? { stage: item.stage } : {}),
      assignee,
    };
  }
  // Non-in-progress (e.g. a status-neutral audit claim on completed/in_review):
  // use the status-neutral assignee-clear branch of the rollback seam.
  return { status: 'completed', stage: 'in_review', assignee };
}

/**
 * Run one sweep pass over one worklog root. Never throws: I/O and seam errors
 * resolve as a fail-closed `ok: false` result with the failing boundary named.
 */
export async function runDispatcherClaimSweep(
  deps: DispatcherClaimSweepDeps,
  cwd: string,
): Promise<DispatcherClaimSweepResult> {
  const result: DispatcherClaimSweepResult = {
    ok: true,
    considered: 0,
    released: [],
    pendingReleased: [],
    skipped: 0,
    failed: [],
  };

  const dispatchEntries = await readDowntimeLogEntries(cwd);
  let attemptEntries: DowntimeClaimAttemptEntry[] = [];
  try {
    attemptEntries = await readClaimAttemptEntries(cwd);
  } catch {
    attemptEntries = [];
  }

  // ── 1. Execute pending-release entries ──────────────────────────────
  let pending: PendingClaimReleaseEntry[] = [];
  try {
    pending = await readPendingClaimReleases(cwd);
  } catch {
    pending = [];
  }
  if (pending.length > 0) {
    const unresolved: PendingClaimReleaseEntry[] = [];
    let changed = false;
    for (const entry of pending) {
      if (pendingReleaseSuperseded(attemptEntries, entry)) {
        changed = true;
        continue;
      }
      let released = false;
      const expected: DowntimeClaimExpected = {
        ...(entry.status !== undefined ? { status: entry.status } : {}),
        ...(entry.stage !== undefined ? { stage: entry.stage } : {}),
        assignee: entry.assignee,
      };
      for (let attempt = 0; attempt < 2 && !released; attempt += 1) {
        try {
          released = await deps.rollbackClaim(entry.itemId, expected, cwd);
        } catch {
          released = false;
        }
      }
      if (released) {
        result.pendingReleased.push(entry.itemId);
        changed = true;
      } else {
        unresolved.push(entry);
        result.failed.push({ itemId: entry.itemId, pendingRecorded: true });
      }
    }
    if (changed || unresolved.length !== pending.length) {
      await rewritePendingClaimReleases(cwd, dedupePending(unresolved));
    }
  }

  // ── 2. List dispatcher-claimed items ────────────────────────────────
  let items: DispatcherClaimItem[] | null;
  try {
    items = await deps.listDispatcherClaimItems(cwd);
  } catch {
    items = null;
  }
  if (items === null) {
    result.ok = false;
    result.reason = 'items-unavailable';
    return result;
  }
  const candidates = items.filter(
    (item) =>
      typeof item?.id === 'string' &&
      item.id.length > 0 &&
      typeof item.assignee === 'string' &&
      isDispatcherAssignee(item.assignee),
  );
  result.considered = candidates.length;
  if (candidates.length === 0) return result;

  // ── 3. Live pane evidence (fail-closed on unavailable) ──────────────
  if (typeof deps.getRunningDowntimePanes !== 'function') {
    result.ok = false;
    result.reason = 'pane-list-unavailable';
    return result;
  }
  let running: RunningPanesResult;
  try {
    running = await deps.getRunningDowntimePanes(cwd);
  } catch {
    running = { ok: false };
  }
  if (!running || running.ok !== true) {
    result.ok = false;
    result.reason = 'pane-list-unavailable';
    return result;
  }
  const paneItemIds = new Set<string>();
  for (const record of running.records ?? []) {
    for (const id of extractWorkItemIdsFromText(record.label ?? '')) paneItemIds.add(id);
  }

  // Filter out claimed items that already have a live/dispatch signal.
  const needLockProbe: DispatcherClaimItem[] = [];
  for (const item of candidates) {
    if (isClaimAttemptInFlight(item.id)) {
      result.skipped += 1;
      continue;
    }
    if (paneItemIds.has(item.id)) {
      result.skipped += 1;
      continue;
    }
    if (claimHasDispatchRecord(dispatchEntries, attemptEntries, item, item.assignee as string)) {
      result.skipped += 1;
      continue;
    }
    needLockProbe.push(item);
  }
  if (needLockProbe.length === 0) return result;

  // ── 4. Live claim-lock probe (batched, fail-closed) ─────────────────
  if (typeof deps.hasLiveClaimHolder !== 'function') {
    result.ok = false;
    result.reason = 'lock-probe-unavailable';
    return result;
  }
  let holders: Map<string, ClaimHolderVerdict> | null;
  try {
    holders = await deps.hasLiveClaimHolder(
      needLockProbe.map((item) => item.id),
      cwd,
    );
  } catch {
    holders = null;
  }
  if (!(holders instanceof Map)) {
    result.ok = false;
    result.reason = 'lock-probe-unavailable';
    return result;
  }

  for (const item of needLockProbe) {
    const verdict = holders.get(item.id);
    // Missing verdict = ambiguous evidence: keep the claim (fail-closed).
    if (verdict === undefined || verdict.held) {
      result.skipped += 1;
      continue;
    }
    const assignee = item.assignee as string;
    const release = await releaseClaimWithPendingFallback(deps, {
      itemId: item.id,
      expected: rollbackExpectationFor(item),
      cwd,
      ...(dispatcherKindForClaim(assignee) !== null
        ? { kind: dispatcherKindForClaim(assignee) as NonNullable<ReturnType<typeof dispatcherKindForClaim>> }
        : {}),
      reason: 'no-dispatch-record',
    });
    if (release.released) {
      result.released.push(item.id);
    } else {
      result.failed.push({ itemId: item.id, pendingRecorded: release.pendingRecorded });
      if (!release.pendingRecorded) result.ok = false;
    }
  }
  return result;
}

/** De-duplicate pending entries by item+assignee+recordedAt. */
function dedupePending(entries: readonly PendingClaimReleaseEntry[]): PendingClaimReleaseEntry[] {
  const seen = new Set<string>();
  const out: PendingClaimReleaseEntry[] = [];
  for (const entry of entries) {
    const key = `${entry.itemId}\u0000${entry.assignee}\u0000${entry.recordedAt}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(entry);
  }
  return out;
}
