/**
 * packages/herdr/src/dispatcher-claim-lifecycle.ts — durable evidence and
 * failure-safe release for downtime dispatcher claims
 * (SA-0MXQ493DA006RB9E).
 *
 * A dispatcher claim must never exist without a trace, and must never be left
 * behind by an aborted dispatch:
 *
 *  - `recordClaimAttemptEvidence` writes a bounded JSONL record at
 *    `<cwd>/.worklog/dispatcher-claim-attempts.log` immediately after a CAS
 *    claim succeeds, so a claim with NO dispatch record at all is mechanically
 *    detectable by the sweep (`dispatcher-claim-sweep.ts`).
 *  - `releaseClaimWithPendingFallback` retries a failed claim rollback once and
 *    then appends a pending-release entry to
 *    `<cwd>/.worklog/dispatcher-claim-pending-release.log`; the automated
 *    sweep executes pending entries and drops the ones it resolves.
 *
 * The new evidence files are SEPARATE from `downtime-dispatches.log`: that log
 * keeps its 100-entry rolling bound (and its dispatched-marker semantics), and
 * the attempt/pending records carry their own bounded caps.
 */

import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { appendRollingJsonl, parseJsonlLines } from './downtime-log-storage.js';
import { dispatcherKindForClaim } from './assignee-identities.js';
import type { DowntimeClaimExpected, DowntimeSkillKind } from './downtime-worker.types.js';

/** Bounded per-root dispatch-attempt evidence log (inside `.worklog/`). */
export const CLAIM_ATTEMPT_LOG_FILE = 'dispatcher-claim-attempts.log';
/** Bounded per-root pending-release log (inside `.worklog/`). */
export const PENDING_CLAIM_RELEASE_FILE = 'dispatcher-claim-pending-release.log';
/** Retention caps for the two evidence logs. */
export const CLAIM_ATTEMPT_LOG_MAX_ENTRIES = 500;
export const PENDING_CLAIM_RELEASE_MAX_ENTRIES = 200;

/** One dispatch-attempt evidence event (written right after the CAS claim). */
export interface DowntimeClaimAttemptEvent {
  itemId: string;
  kind: DowntimeSkillKind;
  claimAssignee: string;
  attemptedAt: string;
  cwd: string;
  stage?: string;
}

/** Parsed attempt-evidence line (the event plus its entry-type discriminator). */
export interface DowntimeClaimAttemptEntry extends DowntimeClaimAttemptEvent {
  entryType: 'claim-attempt';
}

/** One pending claim-release entry waiting for the automated sweep. */
export interface PendingClaimReleaseEntry {
  itemId: string;
  assignee: string;
  kind?: DowntimeSkillKind;
  status?: string;
  stage?: string;
  reason: string;
  recordedAt: string;
}

/** Minimal dependency shape the release helper needs. */
export interface ClaimReleaseDeps {
  rollbackClaim(
    itemId: string,
    original: DowntimeClaimExpected,
    cwd: string,
  ): Promise<boolean>;
}

/** Request describing one aborted dispatch's claim release. */
export interface ClaimReleaseRequest {
  itemId: string;
  expected: DowntimeClaimExpected;
  cwd: string;
  kind?: DowntimeSkillKind;
  reason: string;
}

/** Outcome of a verified claim release attempt. */
export interface ClaimReleaseResult {
  released: boolean;
  pendingRecorded: boolean;
}

// ── Same-process in-flight claim attempts ─────────────────────────────
// The attempt record is written asynchronously right after the CAS claim; the
// sweep skips an item whose attempt write is still in flight in THIS process.
const claimAttemptsInFlight = new Set<string>();

export function markClaimAttemptInFlight(itemId: string): void {
  claimAttemptsInFlight.add(itemId);
}

export function clearClaimAttemptInFlight(itemId: string): void {
  claimAttemptsInFlight.delete(itemId);
}

export function isClaimAttemptInFlight(itemId: string): boolean {
  return claimAttemptsInFlight.has(itemId);
}

// ── Dispatch-attempt evidence ─────────────────────────────────────────

/**
 * Append one dispatch-attempt evidence record. Fail-closed: resolves `false`
 * when the record could not be written (the dispatch caller then aborts and
 * releases the claim rather than leaving an unrecorded claim).
 */
export async function recordClaimAttemptEvidence(
  event: DowntimeClaimAttemptEvent,
): Promise<boolean> {
  try {
    const entry: DowntimeClaimAttemptEntry = { ...event, entryType: 'claim-attempt' };
    await appendRollingJsonl(
      event.cwd,
      CLAIM_ATTEMPT_LOG_FILE,
      JSON.stringify(entry),
      { maxEntries: CLAIM_ATTEMPT_LOG_MAX_ENTRIES, maxRotatedFiles: 0 },
    );
    return true;
  } catch {
    return false;
  }
}

/** Read the attempt-evidence log (fail-safe: missing/unreadable → []). */
export async function readClaimAttemptEntries(
  cwd: string,
): Promise<DowntimeClaimAttemptEntry[]> {
  let raw: string;
  try {
    raw = await readFile(join(cwd, '.worklog', CLAIM_ATTEMPT_LOG_FILE), 'utf8');
  } catch {
    return [];
  }
  const entries: DowntimeClaimAttemptEntry[] = [];
  for (const line of parseJsonlLines(raw)) {
    if (line.entryType !== 'claim-attempt') continue;
    if (typeof line.itemId !== 'string' || line.itemId.length === 0) continue;
    if (typeof line.kind !== 'string' || line.kind.length === 0) continue;
    if (typeof line.attemptedAt !== 'string') continue;
    entries.push({
      entryType: 'claim-attempt',
      itemId: line.itemId,
      kind: line.kind as DowntimeSkillKind,
      claimAssignee: typeof line.claimAssignee === 'string' ? line.claimAssignee : '',
      attemptedAt: line.attemptedAt,
      cwd: typeof line.cwd === 'string' ? line.cwd : cwd,
      ...(typeof line.stage === 'string' ? { stage: line.stage } : {}),
    });
  }
  return entries;
}

// ── Pending-release log ───────────────────────────────────────────────

/** Append a pending-release entry (fail-closed: resolves `false` on error). */
export async function recordPendingClaimRelease(
  cwd: string,
  entry: PendingClaimReleaseEntry,
): Promise<boolean> {
  try {
    await appendRollingJsonl(
      cwd,
      PENDING_CLAIM_RELEASE_FILE,
      JSON.stringify(entry),
      { maxEntries: PENDING_CLAIM_RELEASE_MAX_ENTRIES, maxRotatedFiles: 0 },
    );
    return true;
  } catch {
    return false;
  }
}

/** Read pending-release entries (fail-safe: missing/unreadable → []). */
export async function readPendingClaimReleases(
  cwd: string,
): Promise<PendingClaimReleaseEntry[]> {
  let raw: string;
  try {
    raw = await readFile(join(cwd, '.worklog', PENDING_CLAIM_RELEASE_FILE), 'utf8');
  } catch {
    return [];
  }
  const entries: PendingClaimReleaseEntry[] = [];
  for (const line of parseJsonlLines(raw)) {
    if (typeof line.itemId !== 'string' || line.itemId.length === 0) continue;
    if (typeof line.assignee !== 'string' || line.assignee.length === 0) continue;
    entries.push({
      itemId: line.itemId,
      assignee: line.assignee,
      ...(typeof line.kind === 'string' ? { kind: line.kind as DowntimeSkillKind } : {}),
      ...(typeof line.status === 'string' ? { status: line.status } : {}),
      ...(typeof line.stage === 'string' ? { stage: line.stage } : {}),
      reason: typeof line.reason === 'string' ? line.reason : 'release-pending',
      recordedAt: typeof line.recordedAt === 'string' ? line.recordedAt : '',
    });
  }
  return entries;
}

/**
 * Atomically replace the pending-release log with the still-unresolved entries
 * (an empty list leaves an empty file). Fail-open: a rewrite failure never
 * throws into the sweep — the entries simply stay for the next pass.
 */
export async function rewritePendingClaimReleases(
  cwd: string,
  entries: readonly PendingClaimReleaseEntry[],
): Promise<void> {
  try {
    const dir = join(cwd, '.worklog');
    await mkdir(dir, { recursive: true });
    const target = join(dir, PENDING_CLAIM_RELEASE_FILE);
    const tmp = join(
      dir,
      `.${PENDING_CLAIM_RELEASE_FILE}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`,
    );
    const body = entries.map((e) => JSON.stringify(e)).join('\n') + (entries.length > 0 ? '\n' : '');
    await writeFile(tmp, body, 'utf8');
    await rename(tmp, target);
  } catch {
    // fail-open: a rewrite failure leaves the entries for the next pass
  }
}

// ── Verified release with pending fallback ────────────────────────────

/**
 * Release one aborted dispatch's claim: attempt the CAS rollback, retry ONCE
 * on failure, and if the claim still cannot be released record a durable
 * pending-release entry for the automated sweep. Never throws.
 */
export async function releaseClaimWithPendingFallback(
  deps: ClaimReleaseDeps,
  req: ClaimReleaseRequest,
): Promise<ClaimReleaseResult> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const ok = await deps.rollbackClaim(req.itemId, req.expected, req.cwd);
      if (ok) return { released: true, pendingRecorded: false };
    } catch {
      // retry once; a throwing stub is treated like a failed rollback
    }
  }
  const kind = req.kind ?? dispatcherKindForClaim(req.expected.assignee) ?? undefined;
  const recorded = await recordPendingClaimRelease(req.cwd, {
    itemId: req.itemId,
    assignee: req.expected.assignee ?? '',
    ...(kind !== undefined ? { kind } : {}),
    ...(req.expected.status !== undefined ? { status: req.expected.status } : {}),
    ...(req.expected.stage !== undefined ? { stage: req.expected.stage } : {}),
    reason: req.reason,
    recordedAt: new Date().toISOString(),
  });
  return { released: false, pendingRecorded: recorded };
}

// ── Dispatch-record detection (sweep predicate) ───────────────────────

/** Structural dispatch-log entry shape (avoids a runtime import cycle). */
export interface DispatchLogEntryLike {
  itemId?: string;
  kind?: string;
  stage?: string;
  outcome?: string;
  entryType?: string;
  claimAssignee?: string;
  attemptedAt?: string;
}

function stageMatches(entryStage: string | undefined, itemStage: string | undefined): boolean {
  if (typeof entryStage !== 'string' || entryStage.length === 0) return true;
  if (typeof itemStage !== 'string' || itemStage.length === 0) return true;
  return entryStage === itemStage;
}

/**
 * True when the item has a dispatch record for THIS dispatcher claim:
 * either a claim-attempt evidence entry (matching the claim assignee or the
 * claim's tier kind) or a success dispatch marker for the same tier kind (a
 * spawn-failed trace is NOT a live dispatch record).
 */
export function claimHasDispatchRecord(
  dispatchEntries: readonly DispatchLogEntryLike[],
  attemptEntries: readonly DowntimeClaimAttemptEntry[],
  item: { id: string; stage?: string },
  assignee: string,
): boolean {
  const kind = dispatcherKindForClaim(assignee);
  for (const entry of attemptEntries) {
    if (entry.itemId !== item.id) continue;
    if (!stageMatches(entry.stage, item.stage)) continue;
    if (entry.claimAssignee === assignee) return true;
    if (kind !== null && entry.kind === kind) return true;
  }
  for (const entry of dispatchEntries) {
    if (entry.itemId !== item.id) continue;
    if (entry.entryType !== undefined) continue; // typed lifecycle/evidence entry
    if (entry.outcome === 'spawn-failed') continue; // failed attempt, not a run
    if (!stageMatches(entry.stage, item.stage)) continue;
    if (kind === null || entry.kind === kind) return true;
  }
  return false;
}

/**
 * True when a pending-release entry was superseded by a NEWER claim-attempt
 * evidence record for the same item (a fresh dispatch took the item over
 * after the entry was recorded) — the sweep must not release the new claim.
 */
export function pendingReleaseSuperseded(
  attemptEntries: readonly DowntimeClaimAttemptEntry[],
  entry: PendingClaimReleaseEntry,
): boolean {
  const recordedAt = Date.parse(entry.recordedAt);
  if (Number.isNaN(recordedAt)) return false;
  return attemptEntries.some((attempt) => {
    if (attempt.itemId !== entry.itemId) return false;
    const attemptedAt = Date.parse(attempt.attemptedAt);
    return Number.isFinite(attemptedAt) && attemptedAt > recordedAt;
  });
}
